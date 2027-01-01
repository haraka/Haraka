import { createHash } from 'node:crypto'
import type { AccountId, BlobId, Cancellable, MailboxId, MessageId, Modseq, ThreadId, Uid } from 'haraka/core'
import type { IndexBuilder, MessageIndex, MessageIndexer, ThreadKeys } from '@haraka/message-index'
import type {
  AccountEvent,
  AccountStore,
  AppendInput,
  ChangeOrigin,
  SelectResult,
  StoreHooks,
  StoreService,
} from './account-store.ts'
import type { FilesService } from '#files'
import type { BlobStore, BlobWriter } from './blob.ts'
import type { ChangeType } from './changes.ts'
import { decodeStream } from './decode.ts'
import type { AccountDriver, MailStoreDriver, NewMessage, VerifyReport } from './driver.ts'
import { StoreError } from './errors.ts'
import { hasFlag } from './flags.ts'
import type { HeldMessage, LegalHold } from './hold.ts'
import type { Flag, MailboxInfo, MessageMeta, QuotaRoot, SearchQuery, SpecialUse, UidSet } from './model.ts'
import type { Notifier } from './notifier.ts'
import { matchesQuery, queryKeys, rowFields, sortRows, toRow } from './query.ts'
import type { SearchIndex } from './search.ts'
import { createSearchIndexer } from './search-indexer.ts'
import { searchWithIndex } from './search-planner.ts'
import { orderedSubject, references } from './thread.ts'
import { EMPTY_UID_SET, intersectSorted, pages, uidSet, uidsOf } from './uidset.ts'
import type { MessageRow } from './core/tables.ts'
import type { MimePart } from '@haraka/message-index'

/** A store observe hook with its arguments, as `StoreServiceOptions.onEvent` receives it. */
export type StoreEvent = {
  [K in keyof StoreHooks]: { readonly hook: K; readonly event: AccountEvent; readonly args: StoreHooks[K]['args'] }
}[keyof StoreHooks]

export interface StoreServiceOptions {
  readonly driver: MailStoreDriver
  readonly blobs: BlobStore
  readonly notifier: Notifier
  /** Only `builder` is used: indexes are built while APPEND and LMTP bytes stream in. */
  readonly indexer: Pick<MessageIndexer, 'builder'>
  /** Fired after commit; the kernel maps these to the store observe hooks. */
  readonly onEvent?: (event: StoreEvent) => void
  /**
   * Text search (08 §6.3): candidates from the index, verified, plus the messages above its watermark. The service
   * indexes after each commit, in the background. Without it, text keys are evaluated over every message.
   */
  readonly search?: SearchIndex
  /** False: the service does not index; another process runs `createSearchIndexer` over the same drivers. */
  readonly indexInBackground?: boolean
  /** A background indexing failure; the next commit retries from the watermark. */
  readonly onSearchError?: (account: AccountId, err: unknown) => void
  /** A beacon that failed to publish after its commit; the call that made the change still resolves. */
  readonly onPublishError?: (account: AccountId, err: unknown) => void
  readonly pageSize?: number
  readonly maxMessageSize?: number
  /**
   * The account's limits (the directory's quota, 07 §4.3), enforced on every write that adds messages, whoever makes
   * it: delivery, IMAP, JMAP, a sharee (charged to the owner). Null or a null field is unlimited.
   */
  readonly quota?: (account: AccountId, signal?: Cancellable) => Promise<QuotaLimits | null>
  readonly defaultMailboxes?: readonly { readonly name: string; readonly specialUse: readonly SpecialUse[] }[]
  /** GC keeps unreferenced blobs younger than this (appends and uploads in flight); `DEFAULT_GC_GRACE_MS`. */
  readonly gcGraceMs?: number
  /** File rows name blobs too: GC counts them as referenced and `verify` checks each account's tree. */
  readonly files?: Pick<FilesService, 'accounts' | 'blobs' | 'open'>
  /** Legal hold: removals from a held account keep a hidden copy first. Absent: nothing is asked. */
  readonly hold?: LegalHold
  readonly now?: () => number
}

/**
 * JMAP uploads live 24 hours (RFC 8620 §6.1) and are only referenced afterwards by a message or file row; twice that
 * leaves an upload that a client names in its last hour a full day to be referenced.
 */
export const DEFAULT_GC_GRACE_MS = 48 * 3_600_000

export interface QuotaLimits {
  readonly storage: number | null
  readonly messages: number | null
}

export const DEFAULT_MAILBOXES: readonly { readonly name: string; readonly specialUse: readonly SpecialUse[] }[] = [
  { name: 'INBOX', specialUse: [] },
  { name: 'Sent', specialUse: ['\\Sent'] },
  { name: 'Drafts', specialUse: ['\\Drafts'] },
  { name: 'Trash', specialUse: ['\\Trash'] },
  { name: 'Junk', specialUse: ['\\Junk'] },
  { name: 'Archive', specialUse: ['\\Archive'] },
]

/** RFC 4314 rights of the account owner. */
export const OWNER_RIGHTS = 'acdeiklprstwx'

/** What `resolvePart` and `sortRows` read of a row. */
const INDEXED = ['blob', 'index'] as const
const HELD_FIELDS = ['flags', 'internalDate', 'size', 'blob', 'ids'] as const
const ALL_UIDS: UidSet = { ranges: [[1, 0xffff_ffff]] }

/** Reads a whole stream; for rebuilding an index from a stored blob. */
async function* chunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return
    yield value
  }
}

function findPart(root: MimePart, section: string): MimePart | undefined {
  if (root.section === section) return root
  for (const child of [...root.children, ...(root.message ? [root.message] : [])]) {
    const found = findPart(child, section)
    if (found) return found
  }
  // RFC 9051 §6.4.5: a non-multipart message (or embedded message) has part 1 = its body
  if (root.children.length === 0 && section === (root.section ? `${root.section}.1` : '1')) return root
  return undefined
}

/** The byte range of an IMAP section spec (`1.2`, `HEADER`, `1.MIME`, `2.TEXT`, ''). */
export function sectionRange(index: MessageIndex, section: string): { start: number; end: number; encoding?: string } {
  if (section === '') return { start: 0, end: index.size }
  const match = /^(?:([\d.]*\d)\.)?(HEADER|TEXT|MIME)$/i.exec(section)
  const spec = match?.[2]?.toUpperCase()
  const path = match ? (match[1] ?? '') : section
  const part = path === '' ? index.root : findPart(index.root, path)
  if (!part || (!match && !/^\d+(\.\d+)*$/.test(section)))
    throw new StoreError('STORE_NO_MESSAGE', `no section ${section}`)
  if (spec === 'MIME') {
    if (path === '') throw new StoreError('STORE_CANNOT', 'MIME needs a part number')
    return part.header
  }
  const message = path === '' ? part : part.message
  if (spec === 'HEADER' || spec === 'TEXT') {
    if (!message) throw new StoreError('STORE_NO_MESSAGE', `section ${section} is not a message`)
    return spec === 'HEADER' ? message.header : message.body
  }
  return { ...part.body, encoding: part.transferEncoding }
}

/**
 * THREADID (RFC 8474) and JMAP threadId without a lookup: messages that name the same conversation root share a
 * thread. The root is the first References id, else In-Reply-To, else the message's own Message-ID; the account is
 * hashed in so ids do not correlate across accounts. Null (a new thread) for a message without any id. Known limit
 *: a reply whose References omit the root, or a parent stored after a child that names a different
 * root, starts a separate thread; a Message-ID index in the drivers is the later fix.
 */
export function threadIdFor(account: AccountId, thread: ThreadKeys): ThreadId | null {
  const root = thread.references[0] ?? thread.inReplyTo ?? thread.messageId
  if (root === null) return null
  return `T${createHash('sha256').update(`${account}\u0000${root}`).digest('base64url').slice(0, 16)}` as ThreadId
}

/**
 * Joins replies whose References omit the root (Outlook's In-Reply-To-only replies, trimmed list References) to the
 * thread of a parent this process stored recently: the newest referenced id found wins, else `threadIdFor`. Bounded,
 * oldest out; empty after a restart, when only the root rule applies.
 */
export class ThreadAssigner {
  readonly #seen = new Map<string, ThreadId>()
  readonly #limit: number

  constructor(limit = 50_000) {
    this.#limit = limit
  }

  assign(account: AccountId, thread: ThreadKeys): ThreadId | null {
    const refs = [thread.inReplyTo, ...thread.references.toReversed()].filter((r): r is string => r !== null)
    const known = refs.map((r) => this.#seen.get(`${account}\u0000${r}`)).find((t) => t !== undefined)
    const id = known ?? threadIdFor(account, thread)
    if (id !== null && thread.messageId !== null) {
      const k = `${account}\u0000${thread.messageId}`
      this.#seen.delete(k)
      this.#seen.set(k, id)
      if (this.#seen.size > this.#limit) this.#seen.delete(this.#seen.keys().next().value as string)
    }
    return id
  }
}

interface Pending {
  readonly builder: IndexBuilder
  readonly at: number
}

/** Index builders of committed blobs waiting for their append: at most this many, oldest out, */
const PENDING_LIMIT = 1024
/** and none older than this; a later append rebuilds the index from the stored bytes. */
const PENDING_TTL_MS = 60_000

/** The blobs a dry-run GC would consider: unreferenced ones, whatever their age (the grace period is the store's). */
async function unreferenced(blobs: BlobStore, referenced: ReadonlySet<BlobId>, signal?: Cancellable) {
  let removed = 0
  let bytes = 0
  for await (const page of blobs.list(signal))
    for (const id of page) {
      if (referenced.has(id)) continue
      removed++
      bytes += Number(await blobs.size(id, signal))
    }
  return { removed, bytes }
}

/** What a file account's `verify` reports, as store problems: `<code>: <detail>` becomes `files-<code>`. */
async function filesProblems(
  files: Pick<FilesService, 'accounts' | 'open'>,
  account: AccountId | null,
  signal?: Cancellable,
): Promise<VerifyReport['problems'][number][]> {
  const out: VerifyReport['problems'][number][] = []
  for await (const page of files.accounts(signal))
    for (const id of page) {
      if (account && id !== account) continue
      for (const line of await (await files.open(id, signal)).verify(signal)) {
        const [code, ...detail] = line.split(': ')
        out.push({ code: `files-${code}`, detail: `${id} ${detail.join(': ')}` })
      }
    }
  return out
}

export function createStoreService(opts: StoreServiceOptions): StoreService {
  const { driver, blobs, notifier, indexer } = opts
  const pageSize = opts.pageSize ?? 500
  const now = opts.now ?? Date.now
  const pending = new Map<BlobId, Pending>()
  const searchIndex = opts.search
  const searchIndexer =
    searchIndex && opts.indexInBackground !== false
      ? createSearchIndexer({
          driver,
          index: searchIndex,
          ...(opts.onSearchError ? { onError: opts.onSearchError } : {}),
        })
      : undefined
  const threads = new ThreadAssigner()

  const blobsFor = (account: AccountId): BlobStore => blobs.forAccount?.(account) ?? blobs

  async function indexFor(account: AccountId, input: AppendInput, signal?: Cancellable): Promise<MessageIndex> {
    const meta = { blob: input.blob.id, internalDate: input.internalDate }
    const held = pending.get(input.blob.id)
    if (held) {
      pending.delete(input.blob.id)
      return held.builder.end(meta)
    }
    // the blob came from another process or before a restart: rebuild from the stored bytes
    const builder = indexer.builder()
    for await (const chunk of chunks(await blobsFor(account).get(input.blob.id, undefined, signal))) builder.push(chunk)
    return builder.end(meta)
  }

  async function newMessage(account: AccountId, input: AppendInput, signal?: Cancellable): Promise<NewMessage> {
    if (opts.maxMessageSize !== undefined && input.blob.size > opts.maxMessageSize)
      throw new StoreError('STORE_TOO_BIG', `message of ${input.blob.size} bytes is over the limit`)
    const accountBlobs = blobsFor(account)
    if (!(await accountBlobs.has(input.blob.id, signal))) {
      if (accountBlobs === blobs || !(await blobs.has(input.blob.id, signal)))
        throw new StoreError('BLOB_NOT_FOUND', `blob ${input.blob.id} is not stored`)
      // Cross-shard copy (sharing COPY/MOVE, JMAP Email/copy, streamed IMAP APPEND to a shared mailbox).
      const writer = accountBlobs.writer(signal)
      try {
        for await (const chunk of chunks(await blobs.get(input.blob.id, undefined, signal))) await writer.write(chunk)
        await writer.commit(signal)
      } catch (err) {
        await writer.abort()
        throw err
      }
    }
    const index = await indexFor(account, input, signal)
    return {
      blob: input.blob.id,
      index,
      flags: input.flags,
      internalDate: input.internalDate,
      threadId: threads.assign(account, index.thread),
    }
  }

  function accountStore(account: AccountId, d: AccountDriver): AccountStore {
    const publish = async (mailbox: MailboxId | null, modseq: Modseq, types: readonly ChangeType[]) => {
      try {
        await notifier.publish({ account, mailbox, modseq, types })
      } catch (err) {
        // the change is committed: telling the caller it failed would invite a retry, and subscribers catch up from
        // the change log at their next beacon or resync
        opts.onPublishError?.(account, err)
      }
      searchIndexer?.kick(account)
    }
    const emit = (e: StoreEvent) => opts.onEvent?.(e)
    const event = (origin: ChangeOrigin, modseq: Modseq): AccountEvent => ({ account, origin, modseq })
    const info = async (id: MailboxId, signal?: Cancellable) => {
      const found = (await d.mailboxes(signal)).find((m) => m.id === id)
      if (!found) throw new StoreError('STORE_NO_MAILBOX', `mailbox ${id} does not exist`)
      return found
    }
    /**
     * The mailbox an observe hook names, read before the commit: a read after it could fail (an aborted signal, the
     * mailbox deleted meanwhile) and report a committed change as failed.
     */
    const eventInfo = async (mailbox: MailboxId, signal?: Cancellable) => (opts.onEvent ? info(mailbox, signal) : null)
    const rows = async (mailbox: MailboxId, uids: UidSet, signal?: Cancellable) => {
      const out: MessageRow[] = []
      for await (const page of d.meta(mailbox, uids, INDEXED, signal)) out.push(...page.map(toRow))
      return out
    }
    const all = async (mailbox: MailboxId, signal?: Cancellable) => uidSet(await d.uids(mailbox, signal))

    const held = async (signal?: Cancellable) => opts.hold !== undefined && (await opts.hold.held(account, signal))
    /** On hold: hands `uids` of `mailbox` (with `deletedOnly`, the \Deleted ones) to the hold; returns the UIDs kept. */
    const keep = async (mailbox: MailboxId, uids: UidSet, deletedOnly: boolean, signal?: Cancellable) => {
      const hold = opts.hold as LegalHold
      const mb = await info(mailbox, signal)
      const kept: Uid[] = []
      for await (const page of d.meta(mailbox, uids, HELD_FIELDS, signal)) {
        const doomed = deletedOnly ? page.filter((m) => hasFlag(m.flags as Flag[], '\\Deleted')) : page
        if (!doomed.length) continue
        const messages = doomed.map(
          (m): HeldMessage => ({
            mailbox: { id: mb.id, name: mb.name, specialUse: mb.specialUse },
            uidValidity: mb.uidValidity,
            uid: m.uid,
            emailId: m.emailId as MessageId,
            blob: m.blob as BlobId,
            size: m.size as number,
            internalDate: m.internalDate as number,
            flags: m.flags as Flag[],
            open: (s) => blobsFor(account).get(m.blob as BlobId, undefined, s),
          }),
        )
        await hold.keepMessages(account, messages, signal)
        kept.push(...doomed.map((m) => m.uid))
      }
      return kept
    }

    const sizes = async (mailbox: MailboxId, uids: UidSet, signal?: Cancellable) => {
      const out: number[] = []
      for await (const page of d.meta(mailbox, uids, ['size'], signal)) for (const m of page) out.push(m.size as number)
      return out
    }
    /** RFC 9208 §4.2: a write that would take usage over a limit fails as a whole. */
    const checkQuota = async (messages: number, bytes: number, signal?: Cancellable) => {
      const limits = await opts.quota?.(account, signal)
      if (!limits || (messages <= 0 && bytes <= 0)) return
      const usage = ((await d.quota(signal))[0] as QuotaRoot).resources
      const over = (limit: number | null, resource: 'STORAGE' | 'MESSAGE', growth: number) =>
        limit !== null && growth > 0 && (usage.get(resource) as { usage: number }).usage + growth > limit
      if (over(limits.storage, 'STORAGE', bytes) || over(limits.messages, 'MESSAGE', messages))
        throw new StoreError('STORE_OVER_QUOTA', `account ${account} is over its quota`)
    }

    const scan = async (mailbox: MailboxId, query: SearchQuery, signal?: Cancellable): Promise<UidSet> => {
      const keys = queryKeys(query)
      if ([...keys].every((k) => driver.capabilities.queryKeys.includes(k)))
        return (await d.query(mailbox, query, signal)) as UidSet
      const t = now()
      const found: Uid[] = []
      for await (const page of d.meta(mailbox, await all(mailbox, signal), rowFields(query), signal))
        for (const m of page) if (matchesQuery(query, toRow(m), t)) found.push(m.uid)
      return uidSet(found)
    }

    const search = async (mailbox: MailboxId, query: SearchQuery, signal?: Cancellable): Promise<UidSet> => {
      const found = searchIndex && (await searchWithIndex(searchIndex, d, [mailbox], mailbox, query, now(), signal))
      return found ? (found.get(mailbox) as UidSet) : scan(mailbox, query, signal)
    }

    const store: AccountStore = {
      account,
      mailboxes: (signal) => d.mailboxes(signal),
      status: (mailbox, signal) => d.status(mailbox, signal),
      async select(mailbox, { qresync }, signal): Promise<SelectResult> {
        const status = await d.status(mailbox, signal)
        const uids = await d.uids(mailbox, signal)
        if (!qresync || qresync.uidValidity !== status.uidValidity) return { info: status, uids }
        const vanished = await d.vanished(mailbox, qresync.modseq, qresync.knownUids, signal)
        const changed = store.fetchMeta(
          mailbox,
          { ranges: [[1, 0xffff_ffff]] },
          ['flags', 'modseq'],
          { changedSince: qresync.modseq },
          signal,
        )
        return { info: status, uids, vanished, changed }
      },
      async *fetchMeta(mailbox, uids, fields, { changedSince }, signal) {
        if (changedSince === undefined) {
          yield* d.meta(mailbox, uids, fields, signal)
          return
        }
        for await (const changed of d.changedUids(mailbox, changedSince, signal)) {
          const wanted = intersectSorted(uids, changed)
          if (wanted.length) yield* d.meta(mailbox, uidSet(wanted), fields, signal)
        }
      },
      async openPart(range, signal) {
        const stream = await blobsFor(account).get(range.blob, { start: range.start, end: range.end }, signal)
        return range.decode ? decodeStream(range.encoding ?? '7bit', stream) : stream
      },
      async resolvePart(ref, signal) {
        const status = await d.status(ref.mailbox, signal)
        if (status.uidValidity !== ref.uidValidity)
          throw new StoreError('STORE_UIDVALIDITY', `mailbox ${ref.mailbox} UIDVALIDITY changed`)
        const [meta] = await rows(ref.mailbox, uidSet([ref.uid]), signal)
        if (!meta?.index) throw new StoreError('STORE_NO_MESSAGE', `message ${ref.uid} does not exist`)
        const r = sectionRange(meta.index, ref.section)
        const start = ref.partial ? Math.min(r.end, r.start + ref.partial.offset) : r.start
        const end = ref.partial ? Math.min(r.end, start + ref.partial.length) : r.end
        return { blob: meta.blob, start, end, ...(r.encoding ? { encoding: r.encoding } : {}) }
      },
      search,
      async searchAccount(mailboxes, query, signal) {
        const ids = mailboxes ?? (await d.mailboxes(signal)).map((m) => m.id)
        const scope = ids.length === 1 ? (ids[0] as MailboxId) : null
        const found = searchIndex && (await searchWithIndex(searchIndex, d, ids, scope, query, now(), signal))
        const out: { mailbox: MailboxId; uids: UidSet }[] = []
        for (const mailbox of ids)
          out.push({ mailbox, uids: found ? (found.get(mailbox) as UidSet) : await scan(mailbox, query, signal) })
        return out
      },
      async sort(mailbox, keys, query, signal) {
        const within = await search(mailbox, query, signal)
        if (driver.capabilities.sortInDriver) return d.sort(mailbox, keys, within, signal)
        return Uint32Array.from(sortRows(await rows(mailbox, within, signal), keys))
      },
      async thread(mailbox, algorithm, query, signal) {
        const within = await search(mailbox, query, signal)
        const input: { uid: Uid; thread: NonNullable<MessageMeta['thread']> }[] = []
        for await (const page of d.meta(mailbox, within, ['thread'], signal))
          for (const m of page) input.push({ uid: m.uid, thread: m.thread as NonNullable<MessageMeta['thread']> })
        return algorithm === 'ORDEREDSUBJECT' ? orderedSubject(input) : references(input)
      },
      blobWriter(signal): BlobWriter {
        const writer = blobsFor(account).writer(signal)
        const builder = indexer.builder()
        return {
          async write(chunk) {
            await writer.write(chunk)
            builder.push(chunk)
          },
          async commit(s) {
            const result = await writer.commit(s)
            const at = now()
            pending.delete(result.id)
            pending.set(result.id, { builder, at })
            for (const [id, p] of pending) {
              if (pending.size <= PENDING_LIMIT && at - p.at <= PENDING_TTL_MS) break
              pending.delete(id)
            }
            return result
          },
          abort: () => writer.abort(),
        }
      },
      async append(mailbox, messages, origin, signal) {
        await checkQuota(
          messages.length,
          messages.reduce((n, m) => n + m.blob.size, 0),
          signal,
        )
        const delivered = origin.protocol === 'deliver'
        const prepared: NewMessage[] = []
        for (const m of messages) prepared.push({ ...(await newMessage(account, m, signal)), delivered })
        const mb = await eventInfo(mailbox, signal)
        const result = await d.append(mailbox, prepared, signal)
        await publish(mailbox, result.modseq, ['append'])
        if (mb) emit({ hook: 'message_appended', event: event(origin, result.modseq), args: [mb, result.uids] })
        return result
      },
      ...(d.appendRaw
        ? {
            async appendRaw(
              mailbox: MailboxId,
              messages: readonly {
                readonly raw: Uint8Array
                readonly flags: readonly Flag[]
                readonly internalDate: number
              }[],
              origin: ChangeOrigin,
              signal?: Cancellable,
            ) {
              let totalBytes = 0
              for (const m of messages) {
                if (opts.maxMessageSize !== undefined && m.raw.byteLength > opts.maxMessageSize)
                  throw new StoreError('STORE_TOO_BIG', `message of ${m.raw.byteLength} bytes is over the limit`)
                totalBytes += m.raw.byteLength
              }
              await checkQuota(messages.length, totalBytes, signal)
              const delivered = origin.protocol === 'deliver'
              const mb = await eventInfo(mailbox, signal)
              const result = await (d.appendRaw as NonNullable<AccountDriver['appendRaw']>)(
                mailbox,
                messages.map((m) => ({ ...m, delivered })),
                signal,
              )
              await publish(mailbox, result.modseq, ['append'])
              if (mb) emit({ hook: 'message_appended', event: event(origin, result.modseq), args: [mb, result.uids] })
              return result
            },
          }
        : {}),
      async replace(mailbox, old, message, origin, signal) {
        const [was] = await sizes(mailbox, uidSet([old]), signal)
        await checkQuota(was === undefined ? 1 : 0, message.blob.size - (was ?? 0), signal)
        if (await held(signal)) await keep(mailbox, uidSet([old]), false, signal)
        const prepared = { ...(await newMessage(account, message, signal)), delivered: origin.protocol === 'deliver' }
        const mb = await eventInfo(mailbox, signal)
        const result = await d.replace(mailbox, old, prepared, signal)
        await publish(mailbox, result.modseq, ['append', 'expunge'])
        if (mb) {
          emit({ hook: 'message_expunged', event: event(origin, result.modseq), args: [mb, uidSet([old])] })
          emit({ hook: 'message_appended', event: event(origin, result.modseq), args: [mb, [result.uid]] })
        }
        return result
      },
      async store(mailbox, uids, change, unchangedSince, origin, signal) {
        const members = intersectSorted(uids, await d.uids(mailbox, signal))
        const modified: Uid[] = []
        const failed: Uid[] = []
        const mb = await eventInfo(mailbox, signal)
        for (const page of pages(members, pageSize)) {
          const r = await d.setFlags(mailbox, uidSet(page), change, unchangedSince, signal)
          failed.push(...uidsOf(r.failed))
          if (r.modseq === null) continue
          modified.push(...uidsOf(r.modified))
          await publish(mailbox, r.modseq, ['flags'])
          if (mb) emit({ hook: 'flags_changed', event: event(origin, r.modseq), args: [mb, r.modified, change] })
        }
        return { modified: uidSet(modified), failed: uidSet(failed) }
      },
      async copy(from, uids, to, move, origin, signal) {
        if (!move) {
          const copied = await sizes(from, uids, signal)
          await checkQuota(
            copied.length,
            copied.reduce((n, s) => n + s, 0),
            signal,
          )
        }
        const src = await eventInfo(from, signal)
        const dst = await eventInfo(to, signal)
        const result = await d.copy(from, uids, to, move, signal)
        if (!result.mapping.length) return result
        if (move) await publish(from, result.modseq, ['expunge'])
        await publish(to, result.modseq, ['append'])
        if (src && dst) {
          const ev = event(origin, result.modseq)
          if (move) emit({ hook: 'message_moved', event: ev, args: [src, dst, result.mapping] })
          else emit({ hook: 'message_appended', event: ev, args: [dst, result.mapping.map(([, u]) => u)] })
        }
        return result
      },
      async expunge(mailbox, uids, origin, signal) {
        let target = uids
        if (await held(signal)) {
          // only what was kept goes: a message flagged \Deleted after the copy waits for the next EXPUNGE
          target = uidSet(await keep(mailbox, uids ?? ALL_UIDS, true, signal))
          if (!target.ranges.length) return { expunged: EMPTY_UID_SET, modseq: null }
        }
        const mb = await eventInfo(mailbox, signal)
        const result = await d.expunge(mailbox, target, signal)
        if (result.modseq === null) return result
        await publish(mailbox, result.modseq, ['expunge'])
        if (mb) emit({ hook: 'message_expunged', event: event(origin, result.modseq), args: [mb, result.expunged] })
        return result
      },
      async createMailbox(name, o, origin, signal) {
        const mb = await d.createMailbox(name, o, signal)
        await mailboxChanged(mb, 'created', 'mailbox-create', origin)
        return mb
      },
      async renameMailbox(mailbox, name, origin, signal) {
        const mb = await d.renameMailbox(mailbox, name, signal)
        await mailboxChanged(mb, 'renamed', 'mailbox-rename', origin)
        return mb
      },
      async deleteMailbox(mailbox, origin, signal) {
        const mb = await info(mailbox, signal)
        if (await held(signal)) await keep(mailbox, ALL_UIDS, false, signal)
        await d.deleteMailbox(mailbox, signal)
        await mailboxChanged({ ...mb, modseq: await d.highestModseq(signal) }, 'deleted', 'mailbox-delete', origin)
      },
      async updateMailbox(mailbox, patch, origin, signal) {
        const before = await info(mailbox, signal)
        const mb = await d.updateMailbox(mailbox, patch, signal)
        if (mb.modseq !== before.modseq) await mailboxChanged(mb, 'updated', 'mailbox-update', origin)
        return mb
      },
      async subscribe(name, subscribed, signal) {
        await d.setSubscribed(name, subscribed, signal)
        await publish(null, await d.highestModseq(signal), ['mailbox-update'])
      },
      subscriptions: (signal) => d.subscriptions(signal),
      getAcl: (mailbox, signal) => d.getAcl(mailbox, signal),
      async setAcl(mailbox, entry, signal) {
        await publish(mailbox, await d.setAcl(mailbox, entry, signal), ['acl'])
      },
      async myRights(mailbox, signal) {
        await info(mailbox, signal)
        return OWNER_RIGHTS
      },
      getMetadata: (mailbox, names, o, signal) => d.getMetadata(mailbox, names, o, signal),
      async setMetadata(mailbox, entries, signal) {
        const modseq = await d.setMetadata(mailbox, entries, signal)
        await publish(mailbox, modseq, ['metadata'])
        return modseq
      },
      quota: (signal) => d.quota(signal),
      changesSince: (modseq, limit, signal) => d.changesSince(modseq, limit, signal),
      watch: (set, listener, signal) => notifier.subscribe(account, set, listener, signal),
      async emailIds(mailbox, uids, signal) {
        const out = new Map<Uid, MessageId>()
        for await (const page of d.meta(mailbox, uids, ['ids'], signal))
          for (const m of page) out.set(m.uid, m.emailId as MessageId)
        return out
      },
      claimRecent: (mailbox, through, signal) => d.claimRecent(mailbox, through, signal),
      close: () => d.close(),
    }

    async function mailboxChanged(
      mb: MailboxInfo,
      change: 'created' | 'renamed' | 'deleted' | 'updated',
      type: ChangeType,
      origin: ChangeOrigin,
    ) {
      await publish(mb.id, mb.modseq, [type])
      emit({ hook: 'mailbox_changed', event: event(origin, mb.modseq), args: [mb, change] })
    }
    return store
  }

  return {
    async open(account, signal, o) {
      const store = accountStore(account, await driver.open(account, signal, o))
      // after a restart the index may be behind commits nobody kicked it for
      searchIndexer?.kick(account)
      return store
    },
    async ensureAccount(account, signal) {
      await driver
        .createAccount(account, { mailboxes: opts.defaultMailboxes ?? DEFAULT_MAILBOXES }, signal)
        .catch((err) => {
          if (!(err instanceof StoreError && err.code === 'STORE_EXISTS')) throw err
        })
    },
    async deleteAccount(account, signal) {
      if (await opts.hold?.held(account, signal))
        throw new StoreError('STORE_CANNOT', `account ${account} is on legal hold`)
      await driver.deleteAccount(account, signal)
      await searchIndex?.reset(account, signal)
    },
    async verify(account, signal) {
      const problems: VerifyReport['problems'][number][] = []
      const ids: AccountId[] = []
      if (account) ids.push(account)
      else for await (const page of driver.accounts(signal)) ids.push(...page)
      for (const id of ids) {
        const d = await driver.open(id, signal)
        try {
          problems.push(...(await d.verify(signal)).problems)
          const accountBlobs = blobsFor(id)
          for await (const page of d.blobs(signal))
            for (const blob of page)
              if (!(await accountBlobs.has(blob, signal)))
                problems.push({ code: 'blob-missing', detail: `${id} references ${blob}` })
        } finally {
          await d.close()
        }
      }
      if (opts.files) for (const p of await filesProblems(opts.files, account, signal)) problems.push(p)
      return { ok: problems.length === 0, problems }
    },
    async gc(signal, o) {
      // Every referenced id is held at once, about 100 bytes each: tens of millions of blobs need gigabytes. A bounded
      // sort-merge over per-account sorted pages is the fix when an install gets there.
      const referenced = new Set<BlobId>()
      const mark = async (wanted?: ReadonlySet<BlobId>) => {
        const add = (page: readonly BlobId[]) => {
          for (const b of page) if (!wanted || wanted.has(b)) referenced.add(b)
        }
        for await (const page of driver.accounts(signal)) {
          for (const id of page) {
            const d = await driver.open(id, signal)
            try {
              for await (const blobsPage of d.blobs(signal)) add(blobsPage)
            } finally {
              await d.close()
            }
          }
        }
        if (opts.files)
          for await (const page of opts.files.accounts(signal))
            for (const id of page) for await (const blobsPage of opts.files.blobs(id, signal)) add(blobsPage)
      }
      await mark()
      // The accounts are read one after another. A message or file that moves between accounts while that goes on (a
      // row in an account already read, the old row removed before its account is read) leaves an old blob named by
      // no read, and copying by reference does not renew a blob's age. A blob no read named is therefore read for
      // again, after the first pass ended: a second move would have to fall into this pass's window too.
      const unnamed = new Set<BlobId>()
      for await (const page of blobs.list(signal)) for (const id of page) if (!referenced.has(id)) unnamed.add(id)
      if (unnamed.size > 0) await mark(unnamed)
      if (o?.dryRun) return unreferenced(blobs, referenced, signal)
      return blobs.sweep((id) => referenced.has(id), { graceMs: opts.gcGraceMs ?? DEFAULT_GC_GRACE_MS }, signal)
    },
    async close() {
      pending.clear()
      await searchIndexer?.close()
    },
  }
}
