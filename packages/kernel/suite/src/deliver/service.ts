import diagnostics_channel from 'node:diagnostics_channel'
import os from 'node:os'
import type { AccountId, Cancellable, Decision, HookKernel, Logger, PrincipalId, QueueId, Reply } from 'haraka/core'
import type { DirectoryBackend } from '#auth'
import type { MessageIndex } from '@haraka/message-index'
import type { LocalRecipientEnd, QueueItem } from 'haraka/queue'
import {
  type AccountStore,
  type BlobWriteResult,
  type ChangeOrigin,
  type ChangeType,
  type Flag,
  isResyncBeacon,
  type MailboxInfo,
  type SpecialUse,
  StoreError,
  type StoreService,
} from '#store'
import { junkReason } from './classify.ts'
import { isSnoozedTarget } from '../jmap/mail/snooze.ts'
import { maskedKeyword } from '../masked-keyword.ts'
import { eventMessageId, localSubscribed, publishLocal } from './events.ts'
import { deliveryLogContext } from 'haraka/queue'
import type {
  DeliverHooks,
  DeliverService,
  LocalDelivery,
  LocalRecipient,
  MailingLists,
  RecipientOutcome,
  ReportIntake,
  SieveAction,
  SieveInput,
  SieveRunner,
} from './index.ts'
import type { PendingMessage } from 'haraka/queue'
import { hold, indexOfChunks, indexOfStream, type MessageBytes, pendingBytes, streamOf } from './message.ts'
import { deferred, failedDsn, fromRefusal, rejected, reply, smtpRefusal } from './replies.ts'
import { DEFAULT_MAX_EXPANDED, directoryFailure, type ListRecipient, Resolver } from './resolve.ts'
import { mayReply, type UnverifiedPolicy } from 'haraka/queue'
import type { PostTarget, SharedFolders } from './shared.ts'

/** Alias forwards and Sieve redirects leave through the outbound queue; the server supplies the enqueue. */
export interface ForwardRequest {
  readonly item: QueueItem
  readonly to: readonly string[]
  readonly reason: 'alias' | 'redirect'
  /** The account whose Sieve script redirected; null for directory forwards. */
  readonly account: AccountId | null
  /** RFC 6009 §4: DSN NOTIFY value for redirect recipients. */
  readonly notify?: string
  /** RFC 6009 §4: DSN RET value (`FULL` or `HDRS`) for redirect envelope. */
  readonly ret?: 'FULL' | 'HDRS'
  /** A fresh reader of the whole message; a large one is read from its source (the queue file, a spool). */
  body(): ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>
}

export interface DeliverServiceOptions {
  readonly directory: DirectoryBackend
  readonly store: StoreService
  /** The process logger; each item's lines are bound to its queue_id and txn_id. */
  readonly log: Logger
  /** Runs the `DeliverHooks`; without one only the built-in steps run. */
  readonly kernel?: HookKernel<DeliverHooks>
  /** Without one every account gets `keep`. */
  readonly sieve?: SieveRunner
  /** Sieve `fileinto` into other accounts' mailboxes; without it such names are personal ones. */
  readonly shared?: SharedFolders
  /** Without one, forwards and redirects defer with 451 4.3.5 (system not configured). */
  readonly forward?: (req: ForwardRequest, signal?: Cancellable) => Promise<readonly QueueId[]>
  /** The built-in classify policy when no `deliver_classify` plugin decides: a reason files the copy in Junk. */
  readonly junk?: (item: QueueItem) => string | null
  /** Read on each delivery (the `lists` service may start after deliver); without it lists expand to members. */
  readonly lists?: () => MailingLists | undefined
  /** Read on each delivery (the directory's service may come after deliver); without it no mail is read as a report. */
  readonly reports?: () => ReportIntake | undefined
  /** RFC 5233 subaddress separator. Default `+`. */
  readonly detailSeparator?: string
  /** Alias/list/forward hops before a branch is a loop. Default 10. */
  readonly maxDepth?: number
  /** Addresses and principals one recipient may expand to (deliver.ini `[main] max_expansion`). Default 10000. */
  readonly maxExpansion?: number
  /** Name of the Junk mailbox created when an account has no `\Junk` mailbox. Default `Junk`. */
  readonly junkMailbox?: string
  /** `outbound.ini [dsn] unverified`: with `drop` (the default), vacation sends nothing to an unverified sender. */
  readonly unverified?: () => UnverifiedPolicy
  /**
   * deliver.ini `[main] max_in_memory`: messages up to this size are held in memory and stored through `appendRaw`;
   * larger ones are re-read from their source for each pass. Default 1 MiB.
   */
  readonly maxInMemory?: number
  /** Where a body deliver cannot re-read is copied first: connection.ini `spool_dir`, else the OS temp directory. */
  readonly spoolDir?: string
  readonly now?: () => number
}

/** `diagnostics_channel` names the delivery step publishes; `tools/log-ids` marks deliveries from them. */
const startChannel = diagnostics_channel.channel('haraka:delivery:start')
const endChannel = diagnostics_channel.channel('haraka:delivery:end')

/** A step ended this account's delivery with an outcome other than `stored`. */
class Refusal extends Error {
  readonly outcome: RecipientOutcome
  constructor(outcome: RecipientOutcome) {
    super('refused')
    this.outcome = outcome
  }
}

/** A report is filed in its own mailbox, marked read: no notification, no unread count. */
const filedAsRead = (mailbox: string): SieveAction => ({ action: 'fileinto', mailbox, flags: ['\\Seen'], create: true })

const TRASH: Place = { kind: 'named', name: 'Trash', create: true, specialUse: '\\Trash' }

/** Where a copy goes: Inbox, the Junk mailbox, or a named mailbox. */
type Place =
  | { readonly kind: 'inbox' }
  | { readonly kind: 'junk' }
  | { readonly kind: 'named'; readonly name: string; readonly create: boolean; readonly specialUse?: string }

type Verdict =
  | { readonly verdict: 'keep'; readonly place: Place }
  | { readonly verdict: 'refuse'; readonly outcome: RecipientOutcome }

const TEMPORARY_CODES = new Set(['STORE_UNAVAILABLE', 'STORE_IN_USE', 'BLOB_IO', 'SEARCH_UNAVAILABLE'])

/**
 * Store errors that are about the recipient bounce; every other failure defers, so a store bug retries until the
 * retry schedule ends instead of bouncing at once.
 */
function storeFailure(err: unknown): RecipientOutcome {
  if (err instanceof StoreError && !err.temporary && !TEMPORARY_CODES.has(err.code)) {
    if (err.code === 'STORE_OVER_QUOTA' || err.code === 'STORE_LIMIT') return rejected(552, '5.2.2', 'Mailbox full')
    if (err.code === 'STORE_TOO_BIG') return rejected(552, '5.3.4', 'Message too big for this mailbox')
    if (err.code === 'STORE_NO_PERMISSION') return rejected(550, '5.7.1', 'Delivery to this mailbox is not permitted')
  }
  return deferred(451, '4.3.0', 'Mail store unavailable, try again later')
}

/** A crash under on_error=tempfail comes back as a tempfail decision on any hook kind. */
function crashed(decision: Decision | undefined): void {
  if (decision?.action === 'tempfail') throw new Refusal(fromRefusal(decision))
}

const PRECEDENCE: readonly RecipientOutcome['outcome'][] = ['deferred', 'stored', 'forwarded', 'discarded', 'rejected']

/**
 * One queue recipient's outcome over everything it expanded to. Any deferral defers the whole recipient, so a retry
 * may store a second copy in accounts that already got one (at-least-once).
 */
function aggregate(list: readonly RecipientOutcome[], address: string): RecipientOutcome {
  for (const kind of PRECEDENCE) {
    const found = list.find((o) => o.outcome === kind)
    if (found) return found
  }
  return rejected(550, '5.4.6', `<${address}>: alias loop`)
}

async function readAll(body: ReadableStream<Uint8Array>, signal?: Cancellable): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = []
  for await (const chunk of body) {
    signal?.throwIfAborted()
    chunks.push(chunk)
  }
  return chunks
}

type Quota = NonNullable<LocalRecipient['principal']>['quota']

const NO_USAGE = { storage: 0, messages: 0 }

async function usageOf(s: AccountStore, signal?: Cancellable): Promise<{ storage: number; messages: number }> {
  const root = (await s.quota(signal))[0]
  return {
    storage: root?.resources.get('STORAGE')?.usage ?? 0,
    messages: root?.resources.get('MESSAGE')?.usage ?? 0,
  }
}

/** True when `size` more bytes, or one more message, would pass the quota. */
const exceeds = (quota: Quota, usage: { storage: number; messages: number }, size: number): boolean =>
  !!quota &&
  ((quota.storage !== null && usage.storage + size > quota.storage) ||
    (quota.messages !== null && usage.messages >= quota.messages))

const hasQuota = (quota: Quota) => !!quota && (quota.storage !== null || quota.messages !== null)

/** Addresses the RCPT-time check visits at most: it runs for each RCPT TO, before anything is accepted. */
const RCPT_CHECK_EXPANSION = 100

const MAILBOX_FULL = reply(552, '5.2.2', 'Mailbox full')
const STORED = reply(250, '2.0.0', 'Delivered to the mail store')
const FORWARDED = reply(250, '2.0.0', 'Forwarded')
const DISCARDED = reply(250, '2.0.0', 'Discarded')

/** The hooks whose context carries `LocalDelivery.index`. */
const INDEX_READERS = ['deliver_resolve', 'deliver_sieve', 'deliver_classify', 'deliver_encrypt', 'delivered_local']

export function createDeliverService(opts: DeliverServiceOptions): Required<DeliverService> {
  const { directory, store, kernel, sieve } = opts
  const now = opts.now ?? Date.now
  const holdOptions = { maxInMemory: opts.maxInMemory ?? 1 << 20, spoolDir: opts.spoolDir ?? os.tmpdir() }
  const junkName = opts.junkMailbox ?? 'Junk'
  const isJunk = opts.junk ?? junkReason
  const resolveOptions = {
    directory,
    kernel,
    detailSeparator: opts.detailSeparator ?? '+',
    maxDepth: opts.maxDepth ?? 10,
    ...(opts.maxExpansion === undefined ? {} : { maxExpanded: opts.maxExpansion }),
  }

  async function forward(req: ForwardRequest, log: Logger, signal?: Cancellable): Promise<RecipientOutcome> {
    if (!opts.forward) {
      log.warn(`cannot forward to ${req.to.join(', ')}: no forward transport`)
      return deferred(451, '4.3.5', 'Forwarding is not configured')
    }
    try {
      const queueIds = await opts.forward(req, signal)
      log.info(`${req.reason} to ${req.to.join(', ')} queued as ${queueIds.join(', ')}`)
      return { outcome: 'forwarded', queueIds }
    } catch (err) {
      signal?.throwIfAborted()
      log.warn(`forward to ${req.to.join(', ')} failed`, err as Error)
      return deferred(451, '4.4.0', 'Forwarding failed, try again later')
    }
  }

  const MAILBOX_CHANGES = new Set<ChangeType>(['mailbox-create', 'mailbox-rename', 'mailbox-delete', 'mailbox-update'])
  const MAX_ACCOUNT_CACHE = 10_000
  interface CachedAccount {
    readonly store: AccountStore
    unsub: () => void
    gen: number
    mailboxes: readonly MailboxInfo[] | null
  }
  const accountCache = new Map<AccountId, CachedAccount>()

  function evictAccount(account: AccountId): void {
    const entry = accountCache.get(account)
    if (!entry) return
    accountCache.delete(account)
    entry.unsub()
    void entry.store.close().catch(() => undefined)
  }

  async function openAccount(account: AccountId, signal?: Cancellable): Promise<AccountStore> {
    try {
      return await store.open(account, signal)
    } catch (err) {
      if (!(err instanceof StoreError && err.code === 'STORE_NO_MAILBOX')) throw err
      await store.ensureAccount(account, signal)
      return store.open(account, signal)
    }
  }

  async function cachedAccount(account: AccountId, signal?: Cancellable): Promise<CachedAccount> {
    const existing = accountCache.get(account)
    if (existing) {
      accountCache.delete(account)
      accountCache.set(account, existing)
      return existing
    }
    const s = await openAccount(account, signal)
    return cacheOpenedAccount(account, s)
  }

  const hasHook = (name: string) =>
    !kernel
      ? false
      : typeof kernel.plans !== 'function' || kernel.plans().some((p) => p.hook === name && p.entries.length > 0)

  /** Opens an existing account into the cache without creating one on first refusal check. */
  async function existingCachedAccount(account: AccountId, signal?: Cancellable): Promise<CachedAccount | null> {
    const existing = accountCache.get(account)
    if (existing) {
      accountCache.delete(account)
      accountCache.set(account, existing)
      return existing
    }
    let s: AccountStore
    try {
      s = await store.open(account, signal)
    } catch (err) {
      if (err instanceof StoreError && err.code === 'STORE_NO_MAILBOX') return null
      throw err
    }
    return cacheOpenedAccount(account, s)
  }

  function cacheOpenedAccount(account: AccountId, s: AccountStore): CachedAccount {
    const raced = accountCache.get(account)
    if (raced) {
      void s.close().catch(() => undefined)
      return raced
    }
    const entry: CachedAccount = { store: s, unsub: undefined as unknown as () => void, gen: 0, mailboxes: null }
    entry.unsub = s.watch({ type: 'account' }, (beacon) => {
      if (isResyncBeacon(beacon) || beacon.types.some((t) => MAILBOX_CHANGES.has(t))) {
        entry.gen++
        entry.mailboxes = null
      }
    })
    accountCache.set(account, entry)
    if (accountCache.size > MAX_ACCOUNT_CACHE) evictAccount(accountCache.keys().next().value as AccountId)
    return entry
  }

  /** What Sieve's `:user` and `:detail` see of `rcpt`: the resolution's detail, and its domain's separators. */
  async function subaddressOf(
    rcpt: LocalRecipient,
    signal?: Cancellable,
  ): Promise<NonNullable<SieveInput['subaddress']>> {
    const host = rcpt.address.host
    const separators = host === null ? null : await directory.separators?.(host, signal)
    return { detail: rcpt.detail, separators: separators ?? '+' }
  }

  async function refusalOf(
    local: LocalRecipient,
    loadMessage: (() => Promise<PendingMessage>) | null,
    size: number,
    log: Logger,
    signal?: Cancellable,
  ): Promise<Reply | null> {
    const account = local.account as AccountId
    const principal = local.principal as NonNullable<LocalRecipient['principal']>
    if (hasQuota(principal.quota)) {
      let usage = NO_USAGE
      const entry = await existingCachedAccount(account, signal)
      if (entry !== null) {
        try {
          usage = await usageOf(entry.store, signal)
        } catch (err) {
          if (err instanceof StoreError && err.code === 'STORE_NO_MAILBOX') evictAccount(account)
          else throw err
        }
      }
      if (exceeds(principal.quota, usage, size)) return MAILBOX_FULL
    }
    if (loadMessage === null || !sieve?.refusal) return null
    const script = await sieve.script(account, signal)
    if (!script) return null
    const pending = await loadMessage()
    const bytes = pendingBytes(pending)
    try {
      const r = await sieve.refusal(
        script,
        {
          account,
          principal: principal.id,
          log,
          envelope: { from: pending.mailFrom, to: local.address },
          subaddress: await subaddressOf(local, signal),
          index: bytes.chunks === null ? await indexOfStream(bytes, now(), signal) : indexOfChunks(bytes.chunks, now()),
          body: () => bytes.open(),
          findings: pending.notes,
          autoReply: false,
        },
        signal,
      )
      return r && smtpRefusal(r.reason)
    } catch (err) {
      // RFC 5228 §2.10.6: a run-time error means implicit keep, so delivery will not refuse
      log.info(`sieve check failed, accepting: ${(err as Error).message}`)
      return null
    }
  }

  /** One delivery of `message`, held in memory or re-read from its source for each pass (`hold`). */
  async function deliverHeld(
    item: QueueItem,
    message: MessageBytes,
    log: Logger,
    startedAt: number,
    signal: Cancellable | undefined,
  ): Promise<ReadonlyMap<string, RecipientOutcome>> {
    const { size } = message
    let builtIndex: MessageIndex | undefined
    const getIndex = async (): Promise<MessageIndex> => {
      builtIndex ??=
        message.chunks === null ? await indexOfStream(message, now(), signal) : indexOfChunks(message.chunks, now())
      return builtIndex
    }
    // `LocalDelivery.index` is a plain getter: a message re-read from its source is indexed before a hook that may
    // read it runs; otherwise the only index built is the store's (the blob writer's), as for a small message
    if (message.chunks === null && INDEX_READERS.some(hasHook)) await getIndex()
    const origin: ChangeOrigin = { protocol: 'deliver', session: item.origin.session }
    const target = (rcpt: LocalRecipient): LocalDelivery => ({
      item,
      rcpt,
      get index() {
        // a streamed message's index exists already (above); an in-memory one is built on first use
        builtIndex ??= indexOfChunks(message.chunks ?? [], now())
        return builtIndex
      },
    })
    const lists = opts.lists?.()
    const resolver = new Resolver(lists ? { ...resolveOptions, lists } : resolveOptions, log, target, signal)

    const collected = new Map<string, RecipientOutcome[]>()
    const accounts = new Map<AccountId, { readonly local: LocalRecipient; readonly rcpts: string[] }>()
    const forwards = new Map<string, Set<string>>()
    const listed = new Map<string, { readonly x: ListRecipient; readonly rcpts: string[] }>()
    for (const rcpt of item.rcpts) {
      if (rcpt.status === 'delivered' || rcpt.status === 'bounced') continue
      const key = rcpt.address.address
      const list = collected.get(key) ?? []
      collected.set(key, list)
      try {
        const x = await resolver.expand(rcpt.address)
        list.push(...x.failures)
        for (const [account, local] of x.locals) {
          const group = accounts.get(account)
          if (group) group.rcpts.push(key)
          else accounts.set(account, { local, rcpts: [key] })
        }
        for (const to of x.forwards) forwards.set(to, (forwards.get(to) ?? new Set()).add(key))
        for (const l of x.lists.values()) {
          // one post per list and subaddress, however many recipients of the item name it
          const id = `${l.list.id}\0${l.detail ?? ''}`
          const entry = listed.get(id)
          if (entry) entry.rcpts.push(key)
          else listed.set(id, { x: l, rcpts: [key] })
        }
      } catch (err) {
        signal?.throwIfAborted()
        log.warn(`${key}: resolve failed`, err as Error)
        list.push(directoryFailure(key))
      }
    }

    if (forwards.size) {
      const outcome = await forward(
        { item, to: [...forwards.keys()], reason: 'alias', account: null, body: () => message.open() },
        log,
        signal,
      )
      for (const key of new Set([...forwards.values()].flatMap((s) => [...s]))) collected.get(key)?.push(outcome)
    }

    for (const { x, rcpts } of listed.values()) {
      let outcome: RecipientOutcome
      try {
        outcome = await (lists as MailingLists).receive({ item, ...x, size, log, body: () => message.open() }, signal)
      } catch (err) {
        signal?.throwIfAborted()
        log.warn(`${x.address.address}: mailing list failed`, err as Error)
        outcome = deferred(451, '4.3.0', 'Mailing list unavailable, try again later')
      }
      for (const key of rcpts) collected.get(key)?.push(outcome)
    }

    for (const { local, rcpts } of accounts.values()) {
      const outcome = await deliverAccount(target(local), log.child({ account: local.account as AccountId }), rcpts)
      for (const key of rcpts) collected.get(key)?.push(outcome)
    }

    const outcomes = new Map<string, RecipientOutcome>()
    for (const [key, list] of collected) {
      const o = aggregate(list, key)
      outcomes.set(key, o)
      log.info(`${key}: ${o.outcome}${'reply' in o ? ` ${o.reply.code} ${o.reply.lines.join(' ')}` : ''}`)
    }
    if (endChannel.hasSubscribers)
      endChannel.publish({
        queue: item.id,
        traceId: item.traceId,
        outcomes,
        durationMs: now() - startedAt,
        queuedMs: now() - item.queuedAt,
      })
    // a stored, forwarded or discarded copy is final on every path (queue, direct_local, LMTP-in), so its event goes
    // from here; what a failure means depends on the path, so the queue worker and LMTP-in publish those
    if (localSubscribed()) {
      const recipients = [...outcomes].flatMap(([address, o]): LocalRecipientEnd[] => {
        if (o.outcome === 'stored')
          return [{ address, reply: STORED, account: o.account as string, mailbox: o.mailbox.name }]
        if (o.outcome === 'forwarded') return [{ address, reply: FORWARDED, account: null, mailbox: null }]
        if (o.outcome === 'discarded') return [{ address, reply: DISCARDED, account: null, mailbox: null }]
        return []
      })
      if (recipients.length > 0)
        publishLocal({
          type: 'delivered',
          item,
          attempt: item.attempts + 1,
          messageId: await eventMessageId(() => message.open()),
          recipients,
        })
    }
    return outcomes

    async function deliverAccount(
      delivery: LocalDelivery,
      alog: Logger,
      envelope: readonly string[],
    ): Promise<RecipientOutcome> {
      let outcome: RecipientOutcome
      const { resolution } = delivery.rcpt
      const masked = resolution.type === 'principal' ? resolution.masked : undefined
      const tag: readonly Flag[] = masked ? [maskedKeyword(masked.id)] : []
      try {
        // Fastmail's disabled state: mail goes straight to Trash, so no filter or auto-reply sees it
        if (masked?.state === 'disabled') outcome = await execute(delivery, [{ action: 'keep' }], TRASH, tag, alog)
        else {
          const folder = await reportFolder(delivery, envelope)
          if (folder) outcome = await execute(delivery, [filedAsRead(folder)], { kind: 'inbox' }, tag, alog)
          else {
            const actions = await sieveActions(delivery, alog)
            const verdict = await classify(delivery)
            outcome =
              verdict.verdict === 'refuse'
                ? verdict.outcome
                : await execute(delivery, actions, verdict.place, tag, alog)
          }
        }
      } catch (err) {
        signal?.throwIfAborted()
        if (err instanceof Refusal) outcome = err.outcome
        else {
          alog.error(`delivery to ${delivery.rcpt.address.address} failed`, err as Error)
          outcome = storeFailure(err)
        }
      }
      if (masked && outcome.outcome === 'stored')
        await directory.masked?.received(masked.id, now(), signal).catch((err: Error) => {
          signal?.throwIfAborted()
          alog.warn(`masked address ${masked.id}: recording the message failed`, err)
        })
      kernel?.observe('delivered_local', delivery, outcome)
      return outcome
    }

    /**
     * The mailbox for a DMARC report sent to one of the recipient's addresses, null for any other mail. A report skips
     * the account's Sieve script (no vacation reply) but not classification: other than for the inbox it is
     * delivered as classified.
     */
    async function reportFolder(delivery: LocalDelivery, envelope: readonly string[]): Promise<string | null> {
      const intake = opts.reports?.()
      if (!intake) return null
      const addresses = [...envelope, delivery.rcpt.address.address]
      const wanted = await intake.wants({ addresses, size: message.size }, signal)
      if (!wanted) return null
      const verdict = await classify(delivery)
      if (verdict.verdict !== 'keep' || verdict.place.kind !== 'inbox') return null
      const read = async () => Buffer.concat(message.chunks ?? (await readAll(await message.open(), signal)))
      return (await intake.receive(wanted, read, signal)) ? wanted.mailbox : null
    }

    async function sieveActions(delivery: LocalDelivery, alog: Logger): Promise<readonly SieveAction[]> {
      let actions: readonly SieveAction[] = [{ action: 'keep' }]
      const account = delivery.rcpt.account as AccountId
      if (sieve) {
        try {
          const script = await sieve.script(account, signal)
          if (script) {
            actions = await sieve.run(
              script,
              {
                account,
                ...(delivery.rcpt.principal && { principal: delivery.rcpt.principal.id }),
                log: alog,
                envelope: { from: item.mailFrom, to: delivery.rcpt.address },
                subaddress: await subaddressOf(delivery.rcpt, signal),
                index: await getIndex(),
                body: () => message.open(),
                findings: item.notes,
                autoReply: mayReply(item, opts.unverified?.() ?? 'drop'),
              },
              signal,
            )
          }
        } catch (err) {
          signal?.throwIfAborted()
          // RFC 5228 §2.10.6: a run-time error means implicit keep
          alog.warn('sieve failed, implicit keep', err as Error)
        }
      }
      if (!kernel) return actions
      const t = await kernel.transform('deliver_sieve', delivery, actions)
      crashed(t.decision)
      return t.value
    }

    async function classify(delivery: LocalDelivery): Promise<Verdict> {
      const d = kernel ? (await kernel.decide('deliver_classify', delivery)).decision : undefined
      switch (d?.action) {
        case 'accept':
          return { verdict: 'keep', place: { kind: 'inbox' } }
        case 'quarantine':
          return {
            verdict: 'keep',
            place: d.mailbox === undefined ? { kind: 'junk' } : { kind: 'named', name: d.mailbox, create: true },
          }
        case 'reject':
        case 'tempfail':
          return { verdict: 'refuse', outcome: fromRefusal(d) }
        case 'discard':
          return { verdict: 'refuse', outcome: { outcome: 'discarded', reason: d.reason ?? 'classify' } }
      }
      return { verdict: 'keep', place: isJunk(item) === null ? { kind: 'inbox' } : { kind: 'junk' } }
    }

    async function execute(
      delivery: LocalDelivery,
      actions: readonly SieveAction[],
      keep: Place,
      tag: readonly Flag[],
      alog: Logger,
    ): Promise<RecipientOutcome> {
      const copies: { place: Place; flags: readonly Flag[] }[] = []
      const redirects: { address: string; notify?: string; ret?: 'FULL' | 'HDRS' }[] = []
      let discarded = false
      let bytes: MessageBytes = message
      for (const a of actions) {
        switch (a.action) {
          case 'keep':
            copies.push({ place: keep, flags: [...(a.flags ?? []), ...tag] })
            break
          case 'fileinto':
            copies.push({
              place: {
                kind: 'named',
                name: a.mailbox,
                create: a.create,
                ...(a.specialUse && { specialUse: a.specialUse }),
              },
              flags: [...(a.flags ?? []), ...tag],
            })
            break
          case 'redirect':
            redirects.push({
              address: a.address,
              ...(a.notify !== undefined && { notify: a.notify }),
              ...(a.ret !== undefined && { ret: a.ret }),
            })
            break
          case 'discard':
            discarded = true
            break
          case 'edit':
            bytes = await hold({ open: a.open }, a.size, holdOptions, signal)
            break
          case 'reject':
          case 'ereject': {
            const r = smtpRefusal(a.reason || 'Rejected by the recipient')
            return { outcome: 'rejected', reply: r, dsn: failedDsn(r) }
          }
        }
      }
      // the runner applies implicit keep; an empty list cancelled nothing
      if (actions.length === 0) copies.push({ place: keep, flags: tag })
      const results: RecipientOutcome[] = []
      if (redirects.length) {
        const groups = new Map<string, { notify?: string; ret?: 'FULL' | 'HDRS'; to: string[] }>()
        for (const r of redirects) {
          const key = `${r.notify ?? ''}|${r.ret ?? ''}`
          const g = groups.get(key)
          if (g) g.to.push(r.address)
          else groups.set(key, { ...(r.notify && { notify: r.notify }), ...(r.ret && { ret: r.ret }), to: [r.address] })
        }
        for (const g of groups.values()) {
          results.push(
            await forward(
              {
                item,
                to: g.to,
                reason: 'redirect',
                account: delivery.rcpt.account,
                ...(g.notify && { notify: g.notify }),
                ...(g.ret && { ret: g.ret }),
                body: () => bytes.open(),
              },
              alog,
              signal,
            ),
          )
        }
      }
      if (copies.length) results.unshift(...(await storeCopies(delivery, copies, keep, bytes, alog)))
      if (results.length) return aggregate(results, delivery.rcpt.address.address)
      return { outcome: 'discarded', reason: discarded ? 'sieve discard' : 'no action' }
    }

    async function storeCopies(
      delivery: LocalDelivery,
      copies: readonly { place: Place; flags: readonly Flag[] }[],
      keep: Place,
      bytes: MessageBytes,
      alog: Logger,
    ): Promise<RecipientOutcome[]> {
      const principal = delivery.rcpt.principal as NonNullable<LocalRecipient['principal']>
      const account = delivery.rcpt.account as AccountId
      const out: RecipientOutcome[] = []
      const own: { place: Place; flags: readonly Flag[] }[] = []
      for (const copy of copies) {
        const name = copy.place.kind === 'named' ? copy.place.name : null
        const target = name !== null && opts.shared ? await opts.shared.target(principal.id, name, signal) : 'personal'
        if (target === 'personal') {
          own.push(copy)
          continue
        }
        const filed = target && (await fileShared(delivery, target, name as string, copy.flags, bytes, alog))
        if (filed) out.push(filed)
        else {
          // RFC 5228 §4.1: a fileinto that cannot be done keeps the message
          alog.info(`fileinto ${name}: not permitted, kept`)
          own.push({ place: keep, flags: copy.flags })
        }
      }
      if (!own.length) return out
      const storeOwn = async (retried: boolean): Promise<RecipientOutcome[]> => {
        const entry = await cachedAccount(account, signal)
        const s = entry.store
        try {
          await checkQuota(s, principal.quota)
          // Fast single-RPC path for the common case (one small copy into this account, one RPC frame)
          const inRam = bytes.chunks
          if (own.length === 1 && s.appendRaw && inRam !== null) {
            const { place, flags } = own[0] as { place: Place; flags: readonly Flag[] }
            const mailbox = await mailboxFor(entry, place, alog)
            const raw = await rawBytes(delivery, principal.id, inRam)
            const r = await s.appendRaw(mailbox.id, [{ raw, flags, internalDate: now() }], origin, signal)
            alog.info(`stored in ${mailbox.name} uid ${r.uids[0]}`)
            return [...out, { outcome: 'stored', account, mailbox, uid: r.uids[0] as number }]
          }
          const blob = await writeBlob(s, delivery, principal.id, bytes)
          const done = new Set<string>()
          const stored: RecipientOutcome[] = [...out]
          for (const { place, flags } of own) {
            const mailbox = await mailboxFor(entry, place, alog)
            if (done.has(mailbox.id)) continue
            done.add(mailbox.id)
            const r = await s.append(mailbox.id, [{ blob, flags, internalDate: now() }], origin, signal)
            alog.info(`stored in ${mailbox.name} uid ${r.uids[0]}`)
            stored.push({ outcome: 'stored', account, mailbox, uid: r.uids[0] as number })
          }
          return stored
        } catch (err) {
          if (!retried && err instanceof StoreError && err.code === 'STORE_NO_MAILBOX') {
            evictAccount(account)
            return storeOwn(true)
          }
          throw err
        }
      }
      return storeOwn(false)
    }

    /**
     * One copy into another account's mailbox through the script owner's view, which posts only with `p`; quota is
     * the target owner's. Null when it cannot be stored there (full, refused, the store failing): the caller
     * keeps the message instead (RFC 5228 §2.10.6).
     */
    async function fileShared(
      delivery: LocalDelivery,
      target: PostTarget,
      name: string,
      flags: readonly Flag[],
      bytes: MessageBytes,
      alog: Logger,
    ): Promise<RecipientOutcome | null> {
      const { view, mailbox, owner } = target
      const account = owner.account as AccountId
      const system = await store.open(account, signal)
      try {
        const box = (await system.mailboxes(signal)).find((m) => m.id === mailbox)
        if (box && isSnoozedTarget(box.name, null, [box])) {
          alog.info(`fileinto ${name}: the snoozed mailbox takes no filed mail, kept`)
          return null
        }
        await checkQuota(system, owner.quota)
        const blob = await writeBlob(view, delivery, owner.id, bytes)
        const r = await view.append(mailbox, [{ blob, flags, internalDate: now() }], origin, signal)
        const info = (await system.mailboxes(signal)).find((m) => m.id === mailbox) as MailboxInfo
        alog.info(`stored in ${name} uid ${r.uids[0]}`)
        return { outcome: 'stored', account, mailbox: info, uid: r.uids[0] as number }
      } catch (err) {
        signal?.throwIfAborted()
        alog.warn(`fileinto ${name} failed`, err as Error)
        return null
      } finally {
        await Promise.all([view.close(), system.close()])
      }
    }

    async function checkQuota(s: AccountStore, quota: NonNullable<LocalRecipient['principal']>['quota']) {
      if (hasQuota(quota) && exceeds(quota, await usageOf(s, signal), size))
        throw new Refusal(rejected(552, '5.2.2', 'Mailbox full'))
    }

    /** The one-buffer form `appendRaw` takes: a message in memory (its chunks, or an `edit`). */
    async function rawBytes(
      delivery: LocalDelivery,
      principal: PrincipalId,
      chunks: readonly Uint8Array[],
    ): Promise<Uint8Array> {
      let parts = chunks
      if (hasHook('deliver_encrypt') && kernel) {
        const t = await kernel.transform('deliver_encrypt', delivery, streamOf(chunks), principal)
        crashed(t.decision)
        parts = await readAll(t.value, signal)
      }
      return parts.length === 1
        ? (parts[0] as Uint8Array)
        : Buffer.concat(parts.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)))
    }

    /** Streams the message through `deliver_encrypt` into a blob: no copy of it in memory. */
    async function writeBlob(
      s: AccountStore,
      delivery: LocalDelivery,
      principal: PrincipalId,
      message: MessageBytes,
    ): Promise<BlobWriteResult> {
      let bytes: ReadableStream<Uint8Array>
      if (kernel) {
        const t = await kernel.transform('deliver_encrypt', delivery, await message.open(), principal)
        crashed(t.decision)
        bytes = t.value
      } else bytes = await message.open()
      const writer = s.blobWriter(signal)
      try {
        for await (const chunk of bytes) await writer.write(chunk)
        return await writer.commit(signal)
      } catch (err) {
        await writer.abort()
        throw err
      }
    }

    async function listMailboxes(entry: CachedAccount): Promise<readonly MailboxInfo[]> {
      if (entry.mailboxes !== null) return entry.mailboxes
      const gen = entry.gen
      const boxes = await entry.store.mailboxes(signal)
      if (entry.gen === gen) entry.mailboxes = boxes
      return boxes
    }

    async function mailboxFor(entry: CachedAccount, place: Place, alog: Logger): Promise<MailboxInfo> {
      const s = entry.store
      const boxes = await listMailboxes(entry)
      const named = (name: string) =>
        boxes.find((b) => (name.toUpperCase() === 'INBOX' ? b.name.toUpperCase() === 'INBOX' : b.name === name))
      const inbox = () => {
        const found = named('INBOX')
        if (!found) throw new StoreError('STORE_NO_MAILBOX', 'account has no INBOX')
        return found
      }
      const create = async (name: string, specialUse: readonly SpecialUse[]) => {
        try {
          const created = await s.createMailbox(name, { specialUse }, origin, signal)
          entry.mailboxes = null
          alog.info(`created mailbox ${name}`)
          return created
        } catch (err) {
          if (!(err instanceof StoreError && err.code === 'STORE_EXISTS')) throw err
          entry.mailboxes = null
          const raced = (await listMailboxes(entry)).find((b) => b.name === name)
          if (!raced) throw err
          return raced
        }
      }
      switch (place.kind) {
        case 'inbox':
          return inbox()
        case 'junk':
          return boxes.find((b) => b.specialUse.includes('\\Junk')) ?? named(junkName) ?? create(junkName, ['\\Junk'])
        case 'named': {
          if (isSnoozedTarget(place.name, place.specialUse, boxes)) {
            alog.info(`fileinto ${place.name}: the snoozed mailbox takes no filed mail, kept in INBOX`)
            return inbox()
          }
          const special = place.specialUse && boxes.find((b) => b.specialUse.includes(place.specialUse as SpecialUse))
          if (special) return special
          const found = named(place.name)
          if (found?.selectable) return found
          if (place.create) return create(place.name, place.specialUse ? [place.specialUse as SpecialUse] : [])
          // RFC 5228 §4.1: filing into a missing mailbox is an error, and errors mean implicit keep
          alog.info(`fileinto ${place.name}: no such mailbox, kept in INBOX`)
          return inbox()
        }
      }
    }
  }

  return {
    async refusal({ rcpt, message, size: givenSize, log, signal }) {
      const lists = opts.lists?.()
      const limit = resolveOptions.maxExpanded ?? DEFAULT_MAX_EXPANDED
      const budget = Math.min(limit, RCPT_CHECK_EXPANSION)
      const x = await new Resolver(
        { ...resolveOptions, maxExpanded: budget, ...(lists && { lists }) },
        log,
        null,
        signal ?? new AbortController().signal,
      ).expand(rcpt)
      // short of delivery's own limit, a wide expansion is not a certain refusal
      if (x.exceeded && budget < limit) return null
      if (x.refused) return x.refused
      // a mailing list decides at delivery: it may hold or refuse a post, and a refusal then is a bounce to the sender
      if (x.forwards.size || x.lists.size) return null
      const refusals: Reply[] = []
      for (const o of x.failures) {
        // an unknown branch may still resolve through a deliver_resolve plugin at delivery time
        if (o.outcome !== 'rejected' || o.reply.enhanced === '5.1.1') return null
        refusals.push(o.reply)
      }
      let loaded: Promise<PendingMessage> | null = null
      const loadMessage: (() => Promise<PendingMessage>) | null =
        message === null
          ? null
          : typeof message === 'function'
            ? () => (loaded ??= message())
            : () => Promise.resolve(message)
      const size = givenSize ?? (typeof message === 'object' && message !== null ? pendingBytes(message).size : 1)
      for (const local of x.locals.values()) {
        const r = await refusalOf(local, loadMessage, size, log, signal)
        if (r === null) return null
        refusals.push(r)
      }
      // nothing reached and nothing failed: delivery calls that an alias loop (`aggregate`)
      if (x.locals.size === 0 && refusals.length === 0) return reply(550, '5.4.6', `<${rcpt.address}>: alias loop`)
      return refusals[0] ?? null
    },

    async close() {
      for (const account of [...accountCache.keys()]) evictAccount(account)
    },

    async deliver(item, body, signal) {
      const log = opts.log.child({ ...deliveryLogContext(item), origin: 'deliver' })
      const startedAt = now()
      if (startChannel.hasSubscribers)
        startChannel.publish({ queue: item.id, traceId: item.traceId, txn: item.origin.txn })
      const message = await hold(body, item.size, holdOptions, signal)
      try {
        return await deliverHeld(item, message, log, startedAt, signal)
      } finally {
        await message.close()
      }
    },
  }
}
