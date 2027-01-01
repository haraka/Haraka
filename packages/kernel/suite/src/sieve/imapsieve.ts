import { createHash } from 'node:crypto'
import type { AccountId, BlobId, Cancellable, Logger, MailboxId, Uid } from 'haraka/core'
import {
  type AccountStore,
  addressSpellings,
  type ChangeOrigin,
  type Flag,
  type MailboxInfo,
  StoreError,
  type StoreService,
  uidSet,
} from '#store'
import { type CompiledScript, compile, type CompileResult, IMAPSIEVE_EXTENSIONS } from '@haraka/sieve'
import { REDIRECT_HEADER } from './forward.ts'
import { DEFAULT_RUN_LIMITS, lookupNotifyMethod, notifyScheme, type RunLimits, run } from '@haraka/sieve'
import { fieldValue, SieveMessage } from '@haraka/sieve'
import { isSnoozedTarget } from '../jmap/mail/snooze.ts'
import { readSieveMetadata } from './metadata.ts'
import { type NotifyMethodHandler, notifyMessage, notifyRefusal } from '@haraka/sieve'
import type { ScriptStore } from './storage.ts'
import { createNotifyLimiter, type NotifyLimiter } from './notify-limit.ts'
import { metadataTrackingStore, type TrackingStore } from './tracking.ts'
import type { OutgoingMessage } from '@haraka/sieve'

/** RFC 6785 §3.2: IMAP METADATA entries naming the script to run on IMAP events. */
export const IMAPSIEVE_PRIVATE_ENTRY = '/private/imapsieve/script'
export const IMAPSIEVE_SHARED_ENTRY = '/shared/imapsieve/script'

export type ImapSieveCause = 'APPEND' | 'COPY' | 'FLAG'

export interface ImapSieveEvent {
  readonly account: AccountId
  readonly user: string
  readonly email: string | null
  readonly mailbox: MailboxInfo
  readonly uids: readonly Uid[]
  readonly cause: ImapSieveCause
  readonly changedFlags?: readonly string[]
  /** Per-UID changed flags when a multi-message STORE changes different flags per message (RFC 6785 §4.1). */
  readonly changedFlagsByUid?: ReadonlyMap<Uid, readonly string[]>
  /** False when the IMAP actor is a sharee operating on another account's mailbox. */
  readonly isOwner?: boolean
  /** Actor-scoped store view (`MailView`); required when `!isOwner` so scripts never exceed the actor's ACLs. */
  readonly store?: AccountStore
}

/** Per-message effects in the triggering mailbox, for accurate APPENDUID/COPYUID responses (RFC 6785 §4.1). */
export interface ImapSieveOutcome {
  /** Triggering UID → new UID when `editheader`/`replace`/`enclose` replaced the message in place. */
  readonly replaced: ReadonlyMap<Uid, Uid>
  /** Triggering UIDs removed from the triggering mailbox (`discard` or `fileinto` without `keep`). */
  readonly expunged: ReadonlySet<Uid>
}

export interface ImapSieveRunner {
  handle(event: ImapSieveEvent, signal?: Cancellable): Promise<ImapSieveOutcome>
}

export interface ImapSieveLimits extends RunLimits {
  /** Largest message read into memory for an imapsieve run; larger messages are skipped with a warning. */
  readonly maxMessageBytes: number
  /** Most UIDs processed for one IMAP event (e.g. `STORE 1:*`); excess UIDs are skipped with a warning. */
  readonly maxMessagesPerEvent: number
}

export const DEFAULT_IMAPSIEVE_LIMITS: ImapSieveLimits = {
  ...DEFAULT_RUN_LIMITS,
  maxMessageBytes: 10 * 1024 * 1024,
  maxMessagesPerEvent: 100,
}

export interface ImapSieveOptions {
  readonly scripts: ScriptStore
  readonly store: StoreService
  readonly me: string
  readonly log: Logger
  /** Sends notify and redirect messages via the outbound queue. */
  readonly send?: (message: OutgoingMessage, account: AccountId, signal?: Cancellable) => Promise<void>
  readonly addresses?: (account: AccountId, signal?: Cancellable) => Promise<readonly string[]>
  readonly tracking?: TrackingStore
  readonly globalScript?: (name: string, signal?: Cancellable) => Promise<string | null>
  /** RFC 6134 §2.2: resolves external list recipient addresses for `redirect :list`. */
  readonly listValues?: (name: string, account: AccountId, signal?: Cancellable) => Promise<readonly string[] | null>
  /** RFC 5435: pluggable non-`mailto` notification handlers keyed by lowercase scheme. */
  readonly notifyMethods?: Readonly<Record<string, NotifyMethodHandler>>
  /** Bounds the notifications each account's scripts send; default `DEFAULT_NOTIFY_LIMITS`. */
  readonly notifyLimiter?: NotifyLimiter
  /** Capabilities offered to imapsieve scripts; defaults to `IMAPSIEVE_EXTENSIONS` (RFC 6785 §3.5). */
  readonly extensions?: Iterable<string>
  readonly limits?: Partial<ImapSieveLimits>
  readonly now?: () => number
}

const DAY = 86_400
/** Loop-prevention origin (RFC 6785 §4.2): imapsieve only triggers on `protocol === 'imap'`, never its own writes. */
const SIEVE_ORIGIN: ChangeOrigin = { protocol: 'admin', session: null }

const dec = new TextDecoder()
const enc = new TextEncoder()

async function readAll(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(body).arrayBuffer())
}

function sameFlags(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(a.map((f) => f.toLowerCase()))
  return b.every((f) => set.has(f.toLowerCase()))
}

async function writeBlob(store: AccountStore, bytes: Uint8Array, signal?: Cancellable) {
  const writer = store.blobWriter(signal)
  try {
    await writer.write(bytes)
    return await writer.commit(signal)
  } catch (err) {
    await writer.abort().catch(() => undefined)
    throw err
  }
}

/**
 * Resolves the script named by RFC 6785 §3.2 METADATA precedence:
 * mailbox `/shared/imapsieve/script` → mailbox `/private/imapsieve/script`
 * → server `/shared/imapsieve/script` → server `/private/imapsieve/script`.
 */
async function resolveScriptName(
  store: AccountStore,
  mailboxId: MailboxId,
  includePrivate: boolean,
  signal?: Cancellable,
): Promise<{ readonly name: string; readonly shared: boolean } | null> {
  const names = includePrivate ? [IMAPSIEVE_SHARED_ENTRY, IMAPSIEVE_PRIVATE_ENTRY] : [IMAPSIEVE_SHARED_ENTRY]
  const pick = (entries: readonly { readonly name: string; readonly value: Uint8Array | null }[]) => {
    for (const key of names) {
      const hit = entries.find((e) => e.name.toLowerCase() === key && e.value && e.value.length > 0)
      if (hit?.value) return { name: dec.decode(hit.value).trim(), shared: key === IMAPSIEVE_SHARED_ENTRY }
    }
    return null
  }
  const mbHit = pick(await store.getMetadata(mailboxId, names, { depth: 0 }, signal))
  if (mbHit?.name) return mbHit
  const srvHit = pick(await store.getMetadata(null, names, { depth: 0 }, signal))
  return srvHit?.name ? srvHit : null
}

/**
 * RFC 6785 IMAP Sieve runner: evaluates scripts attached via `/private/imapsieve/script` or `/shared/imapsieve/script`
 * METADATA entries on `APPEND`, `COPY` (incl. `MOVE`), and `FLAG` events.
 */
export function createImapSieveRunner(opts: ImapSieveOptions): ImapSieveRunner {
  const tracking = opts.tracking ?? metadataTrackingStore(opts.store, { now: opts.now })
  const now = opts.now ?? Date.now
  const notifyAllowed = opts.notifyLimiter ?? createNotifyLimiter({}, now)
  const extensions = [...(opts.extensions ?? IMAPSIEVE_EXTENSIONS)]
  const limits: ImapSieveLimits = { ...DEFAULT_IMAPSIEVE_LIMITS, ...opts.limits }
  const cache = new Map<string, CompileResult>()

  function compiled(source: string): CompiledScript {
    const key = createHash('sha256').update(source).digest('hex')
    let c = cache.get(key)
    if (!c) {
      c = compile(source, { extensions })
      if (cache.size >= 256) cache.delete(cache.keys().next().value as string)
      cache.set(key, c)
    }
    if (!c.ok) throw new Error(`imapsieve script does not compile: ${c.error.message}`)
    return c.script
  }

  async function resolveTargetMailbox(
    store: AccountStore,
    list: readonly MailboxInfo[],
    name: string,
    specialUse: string | null,
    create: boolean,
    signal?: Cancellable,
  ): Promise<MailboxInfo | null> {
    if (specialUse) {
      const byUse = list.find((b) => (b.specialUse as readonly string[]).includes(specialUse))
      if (byUse) return byUse
    }
    const existing = list.find((b) =>
      name.toUpperCase() === 'INBOX' ? b.name.toUpperCase() === 'INBOX' : b.name === name,
    )
    if (existing) return existing
    if (!create) return null
    try {
      return await store.createMailbox(name, {}, SIEVE_ORIGIN, signal)
    } catch (err) {
      if (err instanceof StoreError && err.code === 'STORE_EXISTS') {
        const refreshed = await store.mailboxes(signal)
        return refreshed.find((b) => b.name === name) ?? null
      }
      throw err
    }
  }

  return {
    async handle(event, signal) {
      const replaced = new Map<Uid, Uid>()
      const expunged = new Set<Uid>()
      const outcome: ImapSieveOutcome = { replaced, expunged }
      if (!event.uids.length) return outcome
      const isOwner = event.isOwner ?? true
      if (!isOwner && !event.store) {
        opts.log.warn(
          `imapsieve: refusing non-owner ${event.cause} on ${event.account}/${event.mailbox.name} without scoped store`,
        )
        return outcome
      }
      // Read /shared/imapsieve/script (and /private/imapsieve/script for the owner only) from the owner's metadata.
      const opened = !isOwner || !event.store ? await opts.store.open(event.account, signal) : null
      const metaStore = opened ?? (event.store as AccountStore)
      let picked: { readonly name: string; readonly shared: boolean } | null
      try {
        picked = await resolveScriptName(metaStore, event.mailbox.id, isOwner, signal)
      } finally {
        if (!isOwner && opened) await opened.close()
      }
      if (!picked) {
        if (isOwner && opened) await opened.close()
        return outcome
      }
      const store = isOwner ? metaStore : (event.store as AccountStore)
      try {
        // /shared/imapsieve/script resolves strictly from admin globalScript (never falls back to personal scripts)
        const source = picked.shared
          ? ((await opts.globalScript?.(picked.name, signal)) ?? null)
          : ((await opts.scripts.get(event.account, picked.name, signal))?.source ?? null)
        if (source === null) {
          opts.log.warn(`imapsieve: script "${picked.name}" not found for ${event.account}`)
          return outcome
        }
        let script: CompiledScript
        try {
          script = compiled(source)
        } catch (err) {
          opts.log.warn(`imapsieve: ${(err as Error).message}`)
          return outcome
        }

        let boxes = await store.mailboxes(signal)
        const own = isOwner
          ? [
              ...new Set(
                [event.email ?? '', ...((await opts.addresses?.(event.account, signal)) ?? [])].filter(Boolean),
              ),
            ]
          : []
        const owner = own[0] ?? event.email ?? event.user

        let uids = event.uids
        if (uids.length > limits.maxMessagesPerEvent) {
          opts.log.warn(
            `imapsieve: truncating ${event.cause} on ${event.account}/${event.mailbox.name} from ${uids.length} to ${limits.maxMessagesPerEvent} messages`,
          )
          uids = uids.slice(0, limits.maxMessagesPerEvent)
        }

        for await (const page of store.fetchMeta(
          event.mailbox.id,
          uidSet(uids),
          ['blob', 'size', 'flags', 'internalDate', 'index'],
          {},
          signal,
        )) {
          for (const meta of page) {
            if (!meta.blob || meta.size === undefined) continue
            if (meta.size > limits.maxMessageBytes) {
              opts.log.warn(
                `imapsieve: skipping ${event.account}/${event.mailbox.name} uid=${meta.uid} (${meta.size} bytes > ${limits.maxMessageBytes})`,
              )
              continue
            }
            const bytes = await readAll(
              await store.openPart({ blob: meta.blob as BlobId, start: 0, end: meta.size }, signal),
            )
            const message = new SieveMessage(bytes, meta.index)
            const currentFlags = (meta.flags ?? []) as readonly string[]
            const result = await run(script, {
              message,
              envelope: { from: '', to: owner },
              initialFlags: currentFlags,
              addressSpellings,
              now,
              limits,
              duplicate: (id) => tracking.seen(event.account, `dup:${id}`, signal),
              mailboxExists: (name) =>
                boxes.some((b) =>
                  name.toUpperCase() === 'INBOX' ? b.name.toUpperCase() === 'INBOX' : b.name === name,
                ),
              specialUseExists: (mailbox, uses) => {
                const scope = mailbox === null ? boxes : boxes.filter((b) => b.name === mailbox)
                return uses.every((u) => scope.some((b) => (b.specialUse as readonly string[]).includes(u)))
              },
              metadata: (mailbox, annotation) => readSieveMetadata(store, boxes, mailbox, annotation, signal),
              ...(opts.listValues && { listValues: (name) => opts.listValues?.(name, event.account, signal) ?? null }),
              ...(opts.notifyMethods && { notifyMethods: opts.notifyMethods }),
              include: async (name, location) => {
                const text =
                  location === 'personal'
                    ? isOwner
                      ? ((await opts.scripts.get(event.account, name, signal))?.source ?? null)
                      : null
                    : ((await opts.globalScript?.(name, signal)) ?? null)
                return text === null ? null : compiled(text)
              },
              environment: {
                domain: opts.me.split('.').slice(1).join('.') || opts.me,
                host: opts.me,
                location: 'MS',
                name: 'Haraka',
                phase: 'post',
                version: '4',
                'imap.user': event.user,
                'imap.mailbox': event.mailbox.name,
                'imap.cause': event.cause,
                'imap.changedflags': (event.changedFlagsByUid?.get(meta.uid) ?? event.changedFlags ?? []).join(' '),
                ...(event.email ? { 'imap.email': event.email } : {}),
              },
            })

            if (result.error) {
              opts.log.warn(`imapsieve: runtime error in "${picked.name}": ${result.error.message}`)
              continue
            }

            const t = now()
            if (result.duplicates.length) {
              await tracking.record(
                event.account,
                result.duplicates.map((d) => ({
                  id: `dup:${d.id}`,
                  expiresAt: t + Math.min(30 * DAY, Math.max(1, d.seconds ?? 7 * DAY)) * 1000,
                  refresh: d.refresh,
                })),
                signal,
              )
            }

            let keepFlags: readonly string[] | null = null
            const keptAction = result.actions.find((a) => a.action === 'keep')
            if (keptAction) keepFlags = keptAction.flags

            const editedBytes = result.edited && (await readAll(result.edited.open()))
            const internalDate = meta.internalDate ?? t

            for (const a of result.actions) {
              if (a.action === 'fileinto') {
                if (isSnoozedTarget(a.mailbox, a.specialUse, boxes)) {
                  opts.log.warn(`imapsieve: fileinto "${a.mailbox}": the snoozed mailbox takes no filed mail`)
                  keepFlags ??= a.flags
                  continue
                }
                const target = await resolveTargetMailbox(store, boxes, a.mailbox, a.specialUse, a.create, signal)
                if (!target) {
                  opts.log.warn(`imapsieve: fileinto mailbox "${a.mailbox}" does not exist`)
                  keepFlags ??= a.flags
                  continue
                }
                if (!boxes.some((b) => b.id === target.id)) boxes = [...boxes, target]
                if (target.id === event.mailbox.id) {
                  keepFlags = a.flags
                  continue
                }
                if (editedBytes) {
                  const blob = await writeBlob(store, editedBytes, signal)
                  await store.append(
                    target.id,
                    [{ blob, flags: a.flags as Flag[], internalDate }],
                    SIEVE_ORIGIN,
                    signal,
                  )
                } else {
                  const copied = await store.copy(
                    event.mailbox.id,
                    uidSet([meta.uid]),
                    target.id,
                    false,
                    SIEVE_ORIGIN,
                    signal,
                  )
                  const newUid = copied.mapping[0]?.[1]
                  if (newUid !== undefined && !sameFlags(currentFlags, a.flags))
                    await store.store(
                      target.id,
                      uidSet([newUid]),
                      { op: 'replace', flags: a.flags as Flag[] },
                      null,
                      SIEVE_ORIGIN,
                      signal,
                    )
                }
              } else if (a.action === 'redirect') {
                if (!isOwner) {
                  opts.log.warn(`imapsieve: redirect to ${a.address} refused on non-owner trigger`)
                  if (!a.copy) keepFlags ??= currentFlags
                } else {
                  const marker = REDIRECT_HEADER.toLowerCase()
                  const looped = message.headers.some(
                    (h) => h.name.toLowerCase() === marker && fieldValue(h) === event.account,
                  )
                  if (looped) {
                    opts.log.warn(`imapsieve: redirect to ${a.address} dropped (loop)`)
                    if (!a.copy) keepFlags ??= currentFlags
                  } else if (opts.send) {
                    const payload = editedBytes ?? bytes
                    const prefix = enc.encode(`${REDIRECT_HEADER}: ${event.account}\r\n`)
                    const out = new Uint8Array(prefix.length + payload.length)
                    out.set(prefix)
                    out.set(payload, prefix.length)
                    await opts.send(
                      { kind: 'redirect', from: owner, to: [a.address], bytes: out },
                      event.account,
                      signal,
                    )
                  }
                }
              } else if (a.action === 'notify') {
                if (!isOwner) {
                  opts.log.warn('imapsieve: notify refused on non-owner trigger')
                } else if (notifyRefusal(message)) {
                  // RFC 5436 §2.7: no notification about an automatic message
                } else if (!notifyAllowed(event.account)) {
                  opts.log.info(`imapsieve: notify ${a.method} not sent (rate limit)`)
                } else {
                  const scheme = notifyScheme(a.method)
                  const custom =
                    scheme && scheme !== 'mailto' ? lookupNotifyMethod(opts.notifyMethods, scheme) : undefined
                  if (custom) {
                    try {
                      await custom.send(
                        a,
                        message,
                        { from: '', to: owner },
                        { account: event.account, me: opts.me, now: t, log: opts.log, signal },
                      )
                    } catch (err) {
                      opts.log.warn(`imapsieve: notify via ${custom.scheme} failed`, err as Error)
                    }
                  } else if (opts.send) {
                    const m = notifyMessage(a, message, { from: '', to: owner }, { owner, own, me: opts.me, now: t })
                    await opts.send(m, event.account, signal)
                  }
                }
              }
            }

            try {
              if (keepFlags === null) {
                await store.store(
                  event.mailbox.id,
                  uidSet([meta.uid]),
                  { op: 'add', flags: ['\\Deleted'] },
                  null,
                  SIEVE_ORIGIN,
                  signal,
                )
                await store.expunge(event.mailbox.id, uidSet([meta.uid]), SIEVE_ORIGIN, signal)
                expunged.add(meta.uid)
              } else if (editedBytes) {
                const blob = await writeBlob(store, editedBytes, signal)
                const rep = await store.replace(
                  event.mailbox.id,
                  meta.uid,
                  { blob, flags: keepFlags as Flag[], internalDate },
                  SIEVE_ORIGIN,
                  signal,
                )
                replaced.set(meta.uid, rep.uid)
              } else if (!sameFlags(currentFlags, keepFlags)) {
                await store.store(
                  event.mailbox.id,
                  uidSet([meta.uid]),
                  { op: 'replace', flags: keepFlags as Flag[] },
                  null,
                  SIEVE_ORIGIN,
                  signal,
                )
              }
            } catch (err) {
              if (err instanceof StoreError && err.code === 'STORE_NO_PERMISSION') {
                opts.log.warn(
                  `imapsieve: action denied on ${event.account}/${event.mailbox.name} uid=${meta.uid}: ${err.message}`,
                )
                continue
              }
              throw err
            }
          }
        }
        return outcome
      } finally {
        if (isOwner && opened) await opened.close()
      }
    },
  }
}
