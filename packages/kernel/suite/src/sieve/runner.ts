import { createHash } from 'node:crypto'
import type { AccountId, Cancellable, Logger } from 'haraka/core'
import { loadCatalogs, type Locale } from 'haraka/i18n'
import type { SharedFolders, SieveAction, SieveInput, SieveRunner } from '#deliver'
import { type AccountStore, addressSpellings, isResyncBeacon, StoreError, type StoreService } from '#store'
import { type CompiledScript, compile, type CompileResult } from '@haraka/sieve'
import {
  DEFAULT_RUN_LIMITS,
  lookupNotifyMethod,
  notifyScheme,
  type RunLimits,
  run,
  type SieveEnvelope,
  type SieveResult,
  type SieveResultAction,
} from '@haraka/sieve'
import { REDIRECT_HEADER } from './forward.ts'
import { fieldValue, SieveMessage } from '@haraka/sieve'
import { readSieveMetadata } from './metadata.ts'
import { type NotifyMethodHandler, notifyMessage, notifyRefusal } from '@haraka/sieve'
import { METADATA_SCRIPT_STORE, type MetadataScriptStore, type ScriptStore } from './storage.ts'
import { sieveDefaults } from './defaults.i18n.ts'
import { createNotifyLimiter, type NotifyLimiter } from './notify-limit.ts'
import { metadataTrackingStore, type TrackingStore } from './tracking.ts'
import {
  type OutgoingMessage,
  type VacationAction,
  vacationRefusal,
  vacationReply,
  vacationTrackingId,
} from '@haraka/sieve'

type ReplyOptions = Parameters<typeof vacationReply>[3]

export interface PeriodLimits {
  readonly defaultSeconds: number
  readonly minSeconds: number
  readonly maxSeconds: number
}

export interface SieveRunnerOptions {
  readonly scripts: ScriptStore
  readonly store: StoreService
  /** This server's name: Message-IDs of responses, `environment "host"`. */
  readonly me: string
  /** Sends vacation responses and notifications (the outbound queue). Without one they are logged and dropped. */
  readonly send?: (message: OutgoingMessage, account: AccountId, signal?: Cancellable) => Promise<void>
  /** The account owner's addresses (RFC 5230 §4.5 "known to the implementation"); the first is the primary one. */
  readonly addresses?: (account: AccountId, signal?: Cancellable) => Promise<readonly string[]>
  readonly tracking?: TrackingStore
  /** Capabilities offered to scripts; default all. */
  readonly extensions?: Iterable<string>
  readonly limits?: Partial<RunLimits>
  /** Messages up to this many bytes are read into memory for a run; larger ones are read through `body()` as tests need them. Default 1 MiB. */
  readonly maxInMemory?: number
  /** RFC 5230 response period. Default 7 days, at least 1 hour, at most 90 days. */
  readonly vacation?: Partial<PeriodLimits>
  /** RFC 7352 tracking period. Default 7 days, at most 30 days. */
  readonly duplicate?: Partial<PeriodLimits>
  /** `mailboxexists` on other accounts' mailboxes (RFC 5490 §3.1): true where the script owner may post. */
  readonly shared?: SharedFolders
  /** RFC 6609 `:global` scripts by name. */
  readonly globalScript?: (name: string, signal?: Cancellable) => Promise<string | null>
  /** Apply an enabled JMAP VacationResponse (RFC 8621 §8) when the script sends none. Default true. */
  readonly jmapVacation?: boolean
  /** RFC 6134 §2.2: resolves external list recipient addresses for `redirect :list`. */
  readonly listValues?: (name: string, account: AccountId, signal?: Cancellable) => Promise<readonly string[] | null>
  /** RFC 5435: pluggable non-`mailto` notification handlers keyed by lowercase scheme. */
  readonly notifyMethods?: Readonly<Record<string, NotifyMethodHandler>>
  /** Bounds the notifications each account's scripts send; default `DEFAULT_NOTIFY_LIMITS`. */
  readonly notifyLimiter?: NotifyLimiter
  /** Spam likelihood 0–100 from the queue item's notes; null when untested. */
  readonly spam?: (findings: Readonly<Record<string, unknown>>) => number | null
  /** RFC 5235 virustest value 0–5 from the notes. */
  readonly virus?: (findings: Readonly<Record<string, unknown>>) => number
  /** The language of text written for an account's owner (`languageOfRef`'s `forAccount`); `en` without it. */
  readonly language?: (account: AccountId, signal?: Cancellable) => Promise<Locale>
  readonly now?: () => number
}

const DAY = 86_400

export const JMAP_VACATION_ENTRY = '/private/vendor/haraka/jmap/vacationresponse/singleton'

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

/**
 * Spam likelihood from common scanner notes: rspamd (`score`/`required_score`, `is_spam`), SpamAssassin
 * (`score`/`reqd`, `flag`), or a plain `spam` note. A score at the threshold is 70%.
 */
export function defaultSpam(findings: Readonly<Record<string, unknown>>): number | null {
  const scored = (score: unknown, threshold: unknown, flagged: boolean) => {
    const s = Number(score)
    const t = Number(threshold)
    if (Number.isFinite(s) && Number.isFinite(t) && t > 0) return Math.max(0, Math.min(100, (s / t) * 70))
    return flagged ? 90 : 10
  }
  const r = findings.rspamd
  if (isObject(r)) return scored(r.score, r.required_score ?? r.required, r.is_spam === true)
  const sa = findings.spamassassin
  if (isObject(sa)) return scored(sa.score ?? sa.hits, sa.reqd ?? sa.required, sa.flag === 'Yes')
  if (typeof findings.spam === 'boolean') return findings.spam ? 90 : 10
  return null
}

/** RFC 5235 virustest: 5 when a scanner note reports a virus, 1 when clean, 0 when untested. */
export function defaultVirus(findings: Readonly<Record<string, unknown>>): number {
  const c = findings.clamd ?? findings.virus
  if (c === undefined) return 0
  if (isObject(c)) return c.virus || c.found ? 5 : 1
  return c ? 5 : 1
}

async function readAll(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(body).arrayBuffer())
}

const clampPeriod = (seconds: number | null, p: PeriodLimits) =>
  Math.min(p.maxSeconds, Math.max(p.minSeconds, seconds ?? p.defaultSeconds))

/**
 * The `SieveRunner` for `haraka-suite/deliver`: the account's active script from the script store, run against the
 * message, then the side effects the delivery step does not do itself (vacation, notify, duplicate tracking). The
 * returned actions are those the step executes: keep, fileinto, redirect, discard, reject.
 */
export function createSieveRunner(opts: SieveRunnerOptions): Required<SieveRunner> & {
  /** Runs a source against one message: what `run` does, for tests and the admin "try a script" view. */
  evaluate(source: string, input: SieveInput, signal?: Cancellable): Promise<readonly SieveAction[]>
} {
  const tracking = opts.tracking ?? metadataTrackingStore(opts.store, { now: opts.now })
  const now = opts.now ?? Date.now
  const notifyAllowed = opts.notifyLimiter ?? createNotifyLimiter({}, now)
  const extensions = opts.extensions ? [...opts.extensions] : undefined
  const limits = { ...DEFAULT_RUN_LIMITS, ...opts.limits }
  const maxInMemory = opts.maxInMemory ?? 1 << 20
  const vacationPeriod = { defaultSeconds: 7 * DAY, minSeconds: 3600, maxSeconds: 90 * DAY, ...opts.vacation }
  const duplicatePeriod = { defaultSeconds: 7 * DAY, minSeconds: 1, maxSeconds: 30 * DAY, ...opts.duplicate }
  const spamOf = opts.spam ?? defaultSpam
  const virusOf = opts.virus ?? defaultVirus
  const cache = new Map<string, CompileResult>()
  const metaScripts = METADATA_SCRIPT_STORE in opts.scripts ? (opts.scripts as MetadataScriptStore) : null
  const MAX_META_CACHE = 10_000
  interface AccountMetaCache {
    readonly store: AccountStore
    unsub: () => void
    gen: number
    activeLoaded: boolean
    active: { readonly id: string; readonly source: string } | null
    /** The scripts' `state` when `active` was read. */
    state: string
    /** A metadata write came since: `active` holds while `state` does. */
    stale: boolean
    vacationLoaded: boolean
    vacation: Record<string, unknown> | null
  }
  const metaCache = new Map<AccountId, AccountMetaCache>()
  const dec = new TextDecoder()

  function evictMeta(account: AccountId): void {
    const entry = metaCache.get(account)
    if (!entry) return
    metaCache.delete(account)
    entry.unsub()
    void entry.store.close().catch(() => undefined)
  }

  async function metaEntry(account: AccountId, signal?: Cancellable): Promise<AccountMetaCache | null> {
    const existing = metaCache.get(account)
    if (existing) {
      metaCache.delete(account)
      metaCache.set(account, existing)
      return existing
    }
    let s: AccountStore
    try {
      s = await opts.store.open(account, signal)
    } catch (err) {
      if (err instanceof StoreError && err.code === 'STORE_NO_MAILBOX') return null
      throw err
    }
    // Race guard: another call may have cached the account while `open` awaited.
    const raced = metaCache.get(account)
    if (raced) {
      await s.close().catch(() => undefined)
      return raced
    }
    const entry: AccountMetaCache = {
      store: s,
      unsub: undefined as unknown as () => void,
      gen: 0,
      activeLoaded: false,
      active: null,
      state: '',
      stale: false,
      vacationLoaded: false,
      vacation: null,
    }
    entry.unsub = s.watch({ type: 'account' }, (beacon) => {
      if (isResyncBeacon(beacon) || beacon.types.includes('metadata')) {
        entry.gen++
        entry.stale = true
        entry.vacationLoaded = false
        entry.vacation = null
      }
    })
    metaCache.set(account, entry)
    if (metaCache.size > MAX_META_CACHE) evictMeta(metaCache.keys().next().value as AccountId)
    return entry
  }

  function compiled(source: string): CompiledScript {
    const key = createHash('sha256').update(source).digest('hex')
    let c = cache.get(key)
    if (!c) {
      c = compile(source, extensions ? { extensions } : {})
      if (cache.size >= 256) cache.delete(cache.keys().next().value as string)
      cache.set(key, c)
    }
    if (!c.ok) throw new Error(`script does not compile: ${c.error.message}`)
    return c.script
  }

  function evaluateVacation(value: Record<string, unknown> | null): VacationAction | null {
    if (value?.isEnabled !== true || value.destroyed) return null
    const t = now()
    if (typeof value.fromDate === 'string' && Date.parse(value.fromDate) > t) return null
    if (typeof value.toDate === 'string' && Date.parse(value.toDate) <= t) return null
    const text = typeof value.textBody === 'string' ? value.textBody : null
    const html = typeof value.htmlBody === 'string' ? value.htmlBody : null
    if (text === null && html === null) return null
    return {
      action: 'vacation',
      reason: html === null ? (text as string) : alternative(text, html),
      seconds: null,
      subject: typeof value.subject === 'string' ? value.subject : null,
      from: null,
      addresses: [],
      mime: html !== null,
      // a changed VacationResponse starts a new round of replies
      handle: `jmap:${String(value.updatedAt ?? '')}`,
    }
  }

  async function jmapVacation(account: AccountId, signal?: Cancellable): Promise<VacationAction | null> {
    if (opts.jmapVacation === false) return null
    const entry = await metaEntry(account, signal)
    if (!entry) return null
    if (!entry.vacationLoaded) {
      const gen = entry.gen
      let value: Record<string, unknown> | null = null
      try {
        const [e] = await entry.store.getMetadata(null, [JMAP_VACATION_ENTRY], { depth: 0 }, signal)
        if (e?.value) value = JSON.parse(dec.decode(e.value)) as Record<string, unknown>
      } catch (err) {
        if (err instanceof StoreError && err.code === 'STORE_NO_MAILBOX') {
          evictMeta(account)
          return null
        }
        throw err
      }
      if (entry.gen === gen) {
        entry.vacation = value
        entry.vacationLoaded = true
      }
      return evaluateVacation(value)
    }
    return evaluateVacation(entry.vacation)
  }

  async function activeScript(
    account: AccountId,
    signal?: Cancellable,
  ): Promise<{ readonly id: string; readonly source: string } | null> {
    if (!metaScripts) {
      const active = await opts.scripts.active(account, signal)
      return active ? { id: active.id, source: active.source } : null
    }
    const entry = await metaEntry(account, signal)
    if (entry?.activeLoaded) {
      if (!entry.stale) return entry.active
      // most metadata writes are tracking and vacation state: the scripts' state tells whether they changed
      const gen = entry.gen
      if ((await metaScripts.state(account, signal)) === entry.state) {
        entry.stale = entry.gen !== gen
        return entry.active
      }
    }
    const gen = entry?.gen ?? 0
    const { active, state } = await metaScripts.activeAndState(account, signal)
    const found = active ? { id: active.id, source: active.source } : null
    // `activeAndState` ensures the account exists; populate cache if not yet cached.
    const live = entry ?? (await metaEntry(account, signal))
    if (live && (!entry || live.gen === gen)) {
      live.active = found
      live.state = state
      live.activeLoaded = true
      live.stale = false
    }
    return found
  }

  async function mailboxes(account: AccountId, signal?: Cancellable) {
    try {
      const s = await opts.store.open(account, signal)
      try {
        return await s.mailboxes(signal)
      } finally {
        await s.close()
      }
    } catch (err) {
      if (err instanceof StoreError && err.code === 'STORE_NO_MAILBOX') return []
      throw err
    }
  }

  /** Runs the script without side effects: what it would do, and what the side effects need. */
  async function interpret(source: string | null, input: SieveInput, signal?: Cancellable) {
    const { account } = input
    const message =
      input.index.size <= maxInMemory
        ? new SieveMessage(await readAll(await input.body(signal)), input.index)
        : await SieveMessage.stream(() => input.body(signal), input.index)
    const to = input.envelope.to
    const envelope: SieveEnvelope = {
      from: input.envelope.from.address,
      to: to.address,
      ...(input.subaddress && { toSubaddress: splitRecipient(to.user ?? '', input.subaddress.detail) }),
    }
    const own = [...new Set([envelope.to, ...((await opts.addresses?.(account, signal)) ?? [])].filter(Boolean))]
    let result: SieveResult = { actions: [], error: null, duplicates: [], edited: null, steps: 0 }
    if (source !== null) {
      let boxes: Awaited<ReturnType<typeof mailboxes>> | undefined
      const known = async () => {
        boxes ??= await mailboxes(account, signal)
        return boxes
      }
      const sub = input.subaddress
      result = await run(compiled(source), {
        message,
        envelope,
        addressSpellings,
        ...(sub && { separators: (domain: string) => (domain === to.host ? sub.separators : undefined) }),
        now,
        limits,
        duplicate: (id) => tracking.seen(account, `dup:${id}`, signal),
        mailboxExists: async (name) => {
          const target =
            input.principal && opts.shared ? await opts.shared.target(input.principal, name, signal) : 'personal'
          if (target !== 'personal') {
            await target?.view.close()
            return target !== null
          }
          return (await known()).some((b) =>
            name.toUpperCase() === 'INBOX' ? b.name.toUpperCase() === 'INBOX' : b.name === name,
          )
        },
        specialUseExists: async (mailbox, uses) => {
          const list = await known()
          const scope = mailbox === null ? list : list.filter((b) => b.name === mailbox)
          return uses.every((u) => scope.some((b) => (b.specialUse as readonly string[]).includes(u)))
        },
        metadata: async (mailbox, annotation) => {
          if (mailbox !== null && input.principal && opts.shared) {
            const target = await opts.shared.target(input.principal, mailbox, signal)
            if (target !== 'personal') {
              if (!target) return null
              try {
                const list = await target.view.mailboxes(signal)
                const mb = list.find((b) => b.id === target.mailbox)
                return mb ? await readSieveMetadata(target.view, list, mb.name, annotation, signal) : null
              } finally {
                await target.view.close()
              }
            }
          }
          let s: Awaited<ReturnType<StoreService['open']>>
          try {
            s = await opts.store.open(account, signal)
          } catch (err) {
            if (err instanceof StoreError && err.code === 'STORE_NO_MAILBOX') return null
            throw err
          }
          try {
            return await readSieveMetadata(s, mailbox === null ? null : await known(), mailbox, annotation, signal)
          } finally {
            await s.close()
          }
        },
        ...(opts.listValues && { listValues: (name) => opts.listValues?.(name, account, signal) ?? null }),
        ...(opts.notifyMethods && { notifyMethods: opts.notifyMethods }),
        include: async (name, location) => {
          const text =
            location === 'personal'
              ? ((await opts.scripts.get(account, name, signal))?.source ?? null)
              : ((await opts.globalScript?.(name, signal)) ?? null)
          return text === null ? null : compiled(text)
        },
        spam: spamOf(input.findings),
        virus: virusOf(input.findings),
        environment: {
          domain: opts.me.split('.').slice(1).join('.') || opts.me,
          host: opts.me,
          location: 'MDA',
          name: 'Haraka',
          phase: 'during',
          version: '4',
        },
      })
      // RFC 5228 §2.10.6: deliver turns this into the implicit keep and logs it
      if (result.error) throw result.error
    }
    return { result, message, envelope, own }
  }

  async function execute(
    source: string | null,
    input: SieveInput,
    signal?: Cancellable,
  ): Promise<readonly SieveAction[]> {
    const { account, log } = input
    const { result, message, envelope, own } = await interpret(source, input, signal)
    const actions: SieveResultAction[] =
      source === null ? [{ action: 'keep', flags: [], implicit: true }] : [...result.actions]
    const rejected = actions.some((a) => a.action === 'reject' || a.action === 'ereject')
    if (!rejected && !actions.some((a) => a.action === 'vacation')) {
      const v = await jmapVacation(account, signal)
      if (v) actions.push(v)
    }

    const t = now()
    const marks = result.duplicates.map((d) => ({
      id: `dup:${d.id}`,
      expiresAt: t + clampPeriod(d.seconds, duplicatePeriod) * 1000,
      refresh: d.refresh,
    }))
    const base = { owner: own[0] ?? envelope.to, own, me: opts.me, now: t }
    let replyOptions: Promise<ReplyOptions> | undefined
    const reply = () => (replyOptions ??= defaultsFor(account, base, signal))
    for (const a of actions) {
      if (a.action === 'vacation') {
        if (input.autoReply === false) {
          log.info(`vacation: no response to ${envelope.from || '<>'} (sender not verified)`)
          continue
        }
        const refusal = vacationRefusal(message, envelope, [...own, ...a.addresses])
        if (refusal) {
          log.info(`vacation: no response to ${envelope.from || '<>'} (${refusal})`)
          continue
        }
        const id = vacationTrackingId(a, envelope.from)
        if (await tracking.seen(account, id, signal)) {
          log.info(`vacation: already answered ${envelope.from} in this period`)
          continue
        }
        if (await send(vacationReply(a, message, envelope, await reply()), account, log, signal))
          marks.push({ id, expiresAt: t + clampPeriod(a.seconds, vacationPeriod) * 1000, refresh: true })
      } else if (a.action === 'notify') {
        const refusal = notifyRefusal(message) ?? (notifyAllowed(account) ? null : 'rate limit')
        if (refusal) log.info(`notify ${a.method}: not sent (${refusal})`)
        else {
          const scheme = notifyScheme(a.method)
          const custom = scheme && scheme !== 'mailto' ? lookupNotifyMethod(opts.notifyMethods, scheme) : undefined
          if (custom) {
            try {
              await custom.send(a, message, envelope, { account, me: opts.me, now: t, log, signal })
              log.info(`notify sent via ${custom.scheme}`)
            } catch (err) {
              log.warn(`notify via ${custom.scheme} failed`, err as Error)
            }
          } else await send(notifyMessage(a, message, envelope, await reply()), account, log, signal)
        }
      }
    }
    if (marks.length) await tracking.record(account, marks, signal)
    const out = toDeliver(actions, message, account, log)
    // RFC 5293 §7: stores and redirects carry the edited header
    const edited = result.edited
    return edited ? [{ action: 'edit', size: edited.size, open: async () => edited.open() }, ...out] : out
  }

  /** The owner's language for the defaults a response or notification falls back to; loaded once per run. */
  async function defaultsFor(
    account: AccountId,
    base: Pick<ReplyOptions, 'owner' | 'own' | 'me' | 'now'>,
    signal?: Cancellable,
  ): Promise<ReplyOptions> {
    const language = (await opts.language?.(account, signal)) ?? 'en'
    await loadCatalogs(language, [sieveDefaults.name])
    const { t } = sieveDefaults.in(language)
    return { ...base, language, automatedReply: t('vacation.subject'), newMail: t('notify.subject') }
  }

  async function send(m: OutgoingMessage, account: AccountId, log: Logger, signal?: Cancellable): Promise<boolean> {
    if (!opts.send) {
      log.warn(`${m.kind} to ${m.to.join(', ')} dropped: no outbound transport`)
      return false
    }
    try {
      await opts.send(m, account, signal)
      log.info(`${m.kind} sent to ${m.to.join(', ')}`)
      return true
    } catch (err) {
      log.warn(`${m.kind} to ${m.to.join(', ')} failed`, err as Error)
      return false
    }
  }

  return {
    async script(account, signal) {
      const active = await activeScript(account, signal)
      if (active) return active
      // with no script, an enabled JMAP VacationResponse still needs a run
      return (await jmapVacation(account, signal)) ? { id: '', source: '' } : null
    },
    run(script, input, signal) {
      return execute(script.id === '' ? null : script.source, input, signal)
    },
    evaluate(source, input, signal) {
      return execute(source, input, signal)
    },
    async refusal(script, input, signal) {
      const { result } = await interpret(script.id === '' ? null : script.source, input, signal)
      const r = result.actions.find(
        (a): a is Extract<SieveResultAction, { action: 'reject' | 'ereject' }> =>
          a.action === 'reject' || a.action === 'ereject',
      )
      return r ? { action: r.action, reason: r.reason } : null
    },
    async close() {
      for (const account of [...metaCache.keys()]) evictMeta(account)
    },
  }
}

/** RFC 5230 §4 `:mime` body for a JMAP VacationResponse with HTML. */
function alternative(text: string | null, html: string): string {
  const boundary = `=_${createHash('sha256').update(html).digest('hex').slice(0, 24)}`
  const part = (type: string, body: string) =>
    `--${boundary}\r\nContent-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(
      body,
    )
      .toString('base64')
      .replace(/.{76}/g, '$&\r\n')}\r\n`
  return `Content-Type: multipart/alternative; boundary="${boundary}"\r\n\r\n${text === null ? '' : part('text/plain', text)}${part('text/html', html)}--${boundary}--\r\n`
}

/**
 * Interpreter actions → the delivery step's. A redirect of a message this account already redirected (it carries
 * the account in `REDIRECT_HEADER`) is a loop: it is dropped and the message kept (RFC 5228 §10).
 */
function toDeliver(
  actions: readonly SieveResultAction[],
  message: SieveMessage,
  account: AccountId,
  log: Logger,
): SieveAction[] {
  const marker = REDIRECT_HEADER.toLowerCase()
  const looped = message.headers.some((h) => h.name.toLowerCase() === marker && fieldValue(h) === account)
  const out: SieveAction[] = []
  for (const a of actions) {
    switch (a.action) {
      case 'keep':
        out.push({ action: 'keep', flags: a.flags })
        break
      case 'fileinto':
        out.push({
          action: 'fileinto',
          mailbox: a.mailbox,
          flags: a.flags,
          create: a.create,
          ...(a.specialUse !== null && { specialUse: a.specialUse }),
        })
        break
      case 'redirect':
        if (looped) {
          log.warn(`redirect to ${a.address} dropped: this account redirected the message before`)
          if (!a.copy) out.push({ action: 'keep' })
        } else
          out.push({
            action: 'redirect',
            address: a.address,
            copy: a.copy,
            ...(a.notify !== undefined && { notify: a.notify }),
            ...(a.ret !== undefined && { ret: a.ret }),
          })
        break
      case 'discard':
        out.push({ action: 'discard' })
        break
      case 'reject':
      case 'ereject':
        out.push({ action: a.action, reason: a.reason })
        break
    }
  }
  return out
}

/** `local` as RFC 5233 user and detail, `detail` being the end of `local` address resolution cut off. */
function splitRecipient(
  local: string,
  detail: string | null,
): { readonly user: string; readonly detail: string | null } {
  if (detail === null) return { user: local, detail: null }
  return { user: local.slice(0, local.length - detail.length - 1), detail: local.slice(local.length - detail.length) }
}
