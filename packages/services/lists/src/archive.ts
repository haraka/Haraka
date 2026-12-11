import type { AccountId, Cancellable, MailboxId, Uid } from 'haraka/core'
import { decodeText, decodeWords, type JmapBodyPart, type MessageIndex, type MimePart } from '@haraka/message-index'
import {
  type AccountStore,
  type MailboxStatus,
  type MessageMeta,
  type MetaField,
  type SearchQuery,
  type StoreService,
  type ThreadNode,
  type UidSet,
  uidSet,
  uidsOf,
} from 'haraka-suite/store'

export interface ArchivedMessage {
  readonly uid: Uid
  /** Without angle brackets; null when the message has none (it then has no permalink). */
  readonly messageId: string | null
  readonly subject: string
  readonly from: { readonly name: string | null; readonly address: string | null }
  /** When the archive got it (INTERNALDATE): months and order go by it, as a sender's Date can be anything. */
  readonly date: number
}

export interface ArchiveThread {
  /** Null for a missing parent (RFC 5256 dummy) of several replies. */
  readonly message: ArchivedMessage | null
  readonly children: readonly ArchiveThread[]
}

export interface ArchivedText {
  readonly type: 'text' | 'html'
  readonly text: string
  readonly truncated: boolean
}

export interface ArchivedBody {
  /** In display order: the text/plain or text/html parts of RFC 8621 `textBody`. */
  readonly parts: readonly ArchivedText[]
  /** The text/html parts of RFC 8621 `htmlBody`; empty for a post without HTML. */
  readonly html: readonly ArchivedText[]
  readonly attachments: readonly { readonly name: string | null; readonly type: string; readonly size: number }[]
}

/** A part larger than this is shown cut: a huge HTML post would make every page view parse megabytes. */
export const MAX_PART_BYTES = 1024 * 1024

const META: readonly MetaField[] = ['internalDate', 'envelope', 'thread']
/** An author's `X-No-Archive: yes` hides a post that reached the mailbox anyway (stored before, or not by the list). */
const SHOWN: SearchQuery = { op: 'not', of: { key: 'header', name: 'x-no-archive', value: 'yes' } }
const shown = (...q: SearchQuery[]): SearchQuery => ({ op: 'and', of: [SHOWN, ...q] })

/** `YYYY-MM` in UTC. */
export const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7)

function inMonth(month: string): SearchQuery {
  const [y, m] = month.split('-').map(Number) as [number, number]
  const next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10)
  const day = (cmp: 'since' | 'before', d: string): SearchQuery => ({
    key: 'date',
    field: 'internalDate',
    cmp,
    day: d,
    tzOffsetMinutes: 0,
  })
  return { op: 'and', of: [day('since', `${month}-01`), day('before', next)] }
}

const person = (meta: MessageMeta): ArchivedMessage['from'] => {
  const a = meta.envelope?.from?.find((f) => f.host !== null)
  if (!a) return { name: null, address: null }
  return { name: a.name ? decodeWords(a.name) : null, address: `${a.mailbox}@${a.host}`.toLowerCase() }
}

const archived = (meta: MessageMeta): ArchivedMessage => ({
  uid: meta.uid,
  messageId: meta.thread?.messageId?.slice(1, -1) ?? null,
  subject: decodeWords(meta.envelope?.subject ?? ''),
  from: person(meta),
  date: meta.internalDate as number,
})

/** The MIME part a JMAP partId names (`1` is the root of a single-part message). */
function mimePart(root: MimePart, partId: string): MimePart | null {
  if (partId === '1' && root.children.length === 0) return root
  for (const c of root.children) {
    if (c.section === partId) return c
    const found = mimePart(c, partId)
    if (found) return found
  }
  return null
}

function jmapParts(root: JmapBodyPart, out = new Map<string, JmapBodyPart>()): Map<string, JmapBodyPart> {
  if (root.partId !== null) out.set(root.partId, root)
  for (const c of root.subParts ?? []) jmapParts(c, out)
  return out
}

async function bytesOf(stream: ReadableStream<Uint8Array>, max: number): Promise<{ bytes: Buffer; cut: boolean }> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of stream) {
    chunks.push(chunk)
    size += chunk.byteLength
    // leaving the loop cancels the stream
    if (size > max) return { bytes: Buffer.concat(chunks).subarray(0, max), cut: true }
  }
  return { bytes: Buffer.concat(chunks), cut: false }
}

/** A list's archive: the INBOX of the list's own account (`ListArchive`). */
export class ArchiveMailbox {
  readonly #store: AccountStore
  readonly #mailbox: MailboxId
  readonly status: MailboxStatus

  private constructor(store: AccountStore, mailbox: MailboxId, status: MailboxStatus) {
    this.#store = store
    this.#mailbox = mailbox
    this.status = status
  }

  /** Null when the account has no INBOX. */
  static async open(service: StoreService, account: AccountId, signal?: Cancellable): Promise<ArchiveMailbox | null> {
    const store = await service.open(account, signal)
    try {
      const inbox = (await store.mailboxes(signal)).find((m) => m.name.toUpperCase() === 'INBOX')
      if (inbox) return new ArchiveMailbox(store, inbox.id, await store.status(inbox.id, signal))
    } catch (err) {
      await store.close()
      throw err
    }
    await store.close()
    return null
  }

  close(): Promise<void> {
    return this.#store.close()
  }

  async #search(query: SearchQuery, signal?: Cancellable): Promise<UidSet> {
    return this.#store.search(this.#mailbox, shown(query), signal)
  }

  async #meta(uids: UidSet, fields: readonly MetaField[], signal?: Cancellable): Promise<MessageMeta[]> {
    const out: MessageMeta[] = []
    if (uids.ranges.length === 0) return out
    for await (const page of this.#store.fetchMeta(this.#mailbox, uids, fields, {}, signal)) out.push(...page)
    return out
  }

  async #messages(uids: UidSet, signal?: Cancellable): Promise<ArchivedMessage[]> {
    return (await this.#meta(uids, META, signal)).map(archived)
  }

  /** Months with posts, newest first. */
  async months(signal?: Cancellable): Promise<{ readonly month: string; readonly count: number }[]> {
    const counts = new Map<string, number>()
    for (const m of await this.#meta(await this.#search({ key: 'all' }, signal), ['internalDate'], signal)) {
      const month = monthOf(m.internalDate as number)
      counts.set(month, (counts.get(month) ?? 0) + 1)
    }
    return [...counts].map(([month, count]) => ({ month, count })).sort((a, b) => (a.month < b.month ? 1 : -1))
  }

  async #tree(query: SearchQuery, signal?: Cancellable): Promise<ArchiveThread[]> {
    const tree = await this.#store.thread(this.#mailbox, 'REFERENCES', shown(query), signal)
    const uids: Uid[] = []
    const walk = (nodes: readonly ThreadNode[]) => {
      for (const n of nodes) {
        if (n.uid !== null) uids.push(n.uid)
        walk(n.children)
      }
    }
    walk(tree)
    const byUid = new Map((await this.#messages(uidSet(uids), signal)).map((m) => [m.uid, m]))
    const build = (n: ThreadNode): ArchiveThread => ({
      message: n.uid === null ? null : (byUid.get(n.uid) ?? null),
      children: n.children.map(build),
    })
    return tree.map(build)
  }

  /** The month's posts as RFC 5256 REFERENCES threads, oldest first. */
  threads(month: string, signal?: Cancellable): Promise<ArchiveThread[]> {
    return this.#tree(inMonth(month), signal)
  }

  /** The post with this Message-ID (the first, when several share it). */
  async find(messageId: string, signal?: Cancellable): Promise<ArchivedMessage | null> {
    const found = await this.#search({ key: 'header', name: 'message-id', value: `<${messageId}>` }, signal)
    return (await this.#messages(found, signal)).find((m) => m.messageId === messageId) ?? null
  }

  /** The whole conversation `message` is in, over every month. */
  async thread(message: ArchivedMessage, signal?: Cancellable): Promise<ArchiveThread[]> {
    const [meta] = await this.#meta(uidSet([message.uid]), ['ids'], signal)
    return this.#tree({ key: 'threadId', id: meta?.threadId as NonNullable<MessageMeta['threadId']> }, signal)
  }

  /** Posts matching `text` (the store's search index), newest first. */
  async search(text: string, limit: number, signal?: Cancellable): Promise<ArchivedMessage[]> {
    const found = await this.#search({ key: 'text', field: 'text', value: text }, signal)
    const newest = [...uidsOf(found)].slice(-limit)
    return (await this.#messages(uidSet(newest), signal)).sort((a, b) => b.date - a.date || b.uid - a.uid)
  }

  async body(uid: Uid, signal?: Cancellable): Promise<ArchivedBody> {
    const [meta] = await this.#meta(uidSet([uid]), ['index'], signal)
    const index = meta?.index as MessageIndex
    const jmap = jmapParts(index.jmap.bodyStructure)
    // an HTML-only post has its one part in both textBody and htmlBody
    const read = new Map<string, ArchivedText>()
    const text = async (id: string, part: JmapBodyPart) => {
      const found = read.get(id) ?? (await this.#text(index, id, part, signal))
      read.set(id, found)
      return found
    }
    const isText = (part: JmapBodyPart) => part.type === 'text/plain' || part.type === 'text/html'
    const parts: ArchivedText[] = []
    const html: ArchivedText[] = []
    const attachments: ArchivedBody['attachments'][number][] = []
    for (const id of index.jmap.textBody) {
      const part = jmap.get(id) as JmapBodyPart
      if (isText(part)) parts.push(await text(id, part))
      else attachments.push({ name: part.name, type: part.type, size: part.size })
    }
    for (const id of index.jmap.htmlBody) {
      const part = jmap.get(id) as JmapBodyPart
      if (part.type === 'text/html') html.push(await text(id, part))
    }
    for (const id of index.jmap.attachments) {
      const part = jmap.get(id) as JmapBodyPart
      attachments.push({ name: part.name, type: part.type, size: part.size })
    }
    return { parts, html, attachments }
  }

  async #text(index: MessageIndex, id: string, part: JmapBodyPart, signal?: Cancellable): Promise<ArchivedText> {
    const mime = mimePart(index.root, id) as MimePart
    const stream = await this.#store.openPart(
      {
        blob: index.blob,
        start: mime.body.start,
        end: mime.body.end,
        decode: true,
        encoding: mime.transferEncoding,
      },
      signal,
    )
    const { bytes, cut } = await bytesOf(stream, MAX_PART_BYTES)
    return {
      type: part.type === 'text/html' ? 'html' : 'text',
      text: decodeText(bytes, part.charset ?? undefined),
      truncated: cut,
    }
  }

  /** The month's posts as stored, oldest first, for the mbox download. */
  async *raw(month: string, signal?: Cancellable): AsyncGenerator<{ readonly date: number; readonly bytes: Buffer }> {
    const metas = await this.#meta(await this.#search(inMonth(month), signal), ['blob', 'size', 'internalDate'], signal)
    for (const m of metas) {
      const stream = await this.#store.openPart(
        { blob: m.blob as NonNullable<MessageMeta['blob']>, start: 0, end: m.size as number },
        signal,
      )
      yield { date: m.internalDate as number, bytes: (await bytesOf(stream, Number.POSITIVE_INFINITY)).bytes }
    }
  }
}
