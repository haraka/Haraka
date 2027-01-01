import type { MailboxId, MessageId } from 'haraka/core'
import type { JmapBodyPart, MessageIndex } from '@haraka/message-index'
import { uidSet } from '#store'
import { type Args, optBool, optStrList, optUint } from '../args.ts'
import type { JmapAccount } from '../account.ts'
import type { MethodContext } from '../dispatch.ts'
import { MethodError } from '../errors.ts'
import { type AccountResolver, getArgs } from '../standard.ts'
import type { EmailRec } from '../view.ts'
import { bodyValue, bodyValueOctets, jmapParts, mimePart, partBytes } from './body.ts'
import { asAddresses, asDate, asMessageIds, asText, headerValue, parseHeaderProperty, utcDate } from './headers.ts'
import { SNOOZE_PROPERTY, snoozedProperty, snoozes } from './snooze.ts'

export const EMAIL_PROPERTIES = [
  'id',
  'blobId',
  'threadId',
  'mailboxIds',
  'keywords',
  'size',
  'receivedAt',
  'headers',
  'messageId',
  'inReplyTo',
  'references',
  'sender',
  'from',
  'to',
  'cc',
  'bcc',
  'replyTo',
  'subject',
  'sentAt',
  'hasAttachment',
  'preview',
  'bodyStructure',
  'bodyValues',
  'textBody',
  'htmlBody',
  'attachments',
]

export const DEFAULT_EMAIL_PROPERTIES = EMAIL_PROPERTIES.filter((p) => p !== 'headers' && p !== 'bodyStructure')

export const BODY_PROPERTIES = [
  'partId',
  'blobId',
  'size',
  'headers',
  'name',
  'type',
  'charset',
  'disposition',
  'cid',
  'language',
  'location',
  'subParts',
]
export const DEFAULT_BODY_PROPERTIES = [
  'partId',
  'blobId',
  'size',
  'name',
  'type',
  'charset',
  'disposition',
  'cid',
  'language',
  'location',
]

const METADATA_ONLY = new Set([
  'id',
  'blobId',
  'threadId',
  'mailboxIds',
  'keywords',
  'size',
  'receivedAt',
  SNOOZE_PROPERTY,
])

/** IMAP system flags ↔ JMAP keywords (RFC 8621 §4.1.1); other keywords are lower-cased. */
const SYSTEM: Readonly<Record<string, string>> = {
  '\\seen': '$seen',
  '\\flagged': '$flagged',
  '\\answered': '$answered',
  '\\draft': '$draft',
}
const TO_FLAG: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(SYSTEM).map(([f, k]) => [k, `\\${f[1]?.toUpperCase()}${f.slice(2)}`]),
)

export function keywordOf(flag: string): string | null {
  const lower = flag.toLowerCase()
  if (lower.startsWith('\\')) return SYSTEM[lower] ?? null
  return lower
}

export function flagOf(keyword: string): string {
  const lower = keyword.toLowerCase()
  return TO_FLAG[lower] ?? lower
}

/** RFC 8621 §4.1.1 keyword syntax: 1-255 chars of `%x21-7E` except `( ) { ] % * " \`. */
export const isKeyword = (k: string) => /^[\x21-\x7e]{1,255}$/.test(k) && !/[(){\]%*"\\]/.test(k)

/** RFC 8621 §5.3 lets a server cap the keywords of one email. */
export const MAX_KEYWORDS = 64

export function keywordsObject(account: JmapAccount, rec: EmailRec): Record<string, true> {
  const out: Record<string, true> = {}
  for (const f of account.view.keywordsOf(rec)) {
    const k = keywordOf(f)
    if (k) out[k] = true
  }
  return out
}

export function mailboxIdsObject(rec: EmailRec): Record<string, true> {
  return Object.fromEntries(rec.copies.map((c) => [c.mailbox, true]))
}

/** Fetches the message index of each email (one copy each), batched per mailbox. */
export async function indexes(
  account: JmapAccount,
  recs: readonly EmailRec[],
  ctx: MethodContext,
): Promise<Map<MessageId, MessageIndex>> {
  const out = new Map<MessageId, MessageIndex>()
  const byMailbox = new Map<MailboxId, Map<number, MessageId>>()
  for (const rec of recs) {
    const copy = rec.copies[0]
    if (!copy) continue
    const m = byMailbox.get(copy.mailbox) ?? new Map()
    m.set(copy.uid, rec.id)
    byMailbox.set(copy.mailbox, m)
  }
  for (const [mailbox, uids] of byMailbox)
    for await (const page of account.store.fetchMeta(mailbox, uidSet(uids.keys()), ['index'], {}, ctx.signal))
      for (const meta of page) if (meta.index) out.set(uids.get(meta.uid) as MessageId, meta.index)
  return out
}

export interface BodyOptions {
  readonly bodyProperties: readonly string[]
  readonly structureProperties: readonly string[]
  readonly fetchTextBodyValues: boolean
  readonly fetchHTMLBodyValues: boolean
  readonly fetchAllBodyValues: boolean
  readonly maxBodyValueBytes: number | null
}

export function bodyOptions(args: Args): BodyOptions {
  const bodyProperties = optStrList(args, 'bodyProperties') ?? DEFAULT_BODY_PROPERTIES
  for (const p of bodyProperties)
    if (!BODY_PROPERTIES.includes(p) && !p.startsWith('header:'))
      throw new MethodError('invalidArguments', `unknown body property ${p}`)
    else if (p.startsWith('header:')) parseHeaderProperty(p)
  if (args.maxBodyValueBytes === null)
    throw new MethodError('invalidArguments', 'maxBodyValueBytes must be an UnsignedInt')
  const max = optUint(args, 'maxBodyValueBytes')
  return {
    bodyProperties,
    // without bodyProperties, bodyStructure still needs its tree: subParts is added there
    structureProperties: args.bodyProperties === undefined ? [...bodyProperties, MULTIPART_ONLY] : bodyProperties,
    fetchTextBodyValues: optBool(args, 'fetchTextBodyValues', false),
    fetchHTMLBodyValues: optBool(args, 'fetchHTMLBodyValues', false),
    fetchAllBodyValues: optBool(args, 'fetchAllBodyValues', false),
    // RFC 8621 §4.2: 0 means no truncation
    maxBodyValueBytes: max || null,
  }
}

/** `MULTIPART_ONLY` in `props`: `subParts` only on multipart parts (the default bodyStructure). */
export const MULTIPART_ONLY = 'subParts?'

export function bodyPart(part: JmapBodyPart, props: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const p of props) {
    if (p.startsWith('header:')) out[p] = headerValue(part.headers, parseHeaderProperty(p))
    else if (p === 'subParts') out.subParts = part.subParts ? part.subParts.map((s) => bodyPart(s, props)) : null
    else if (p === MULTIPART_ONLY) {
      if (part.subParts) out.subParts = part.subParts.map((s) => bodyPart(s, props))
    } else out[p] = part[p as keyof JmapBodyPart]
  }
  return out
}

const lastValue = (part: JmapBodyPart, name: string) => {
  const lower = name.toLowerCase()
  return part.headers.findLast((h) => h.name.toLowerCase() === lower)?.value ?? null
}

/** Every property of RFC 8621 §4.1 that comes from the message index, plus body values when asked. */
export async function parsedProperties(
  index: MessageIndex,
  properties: ReadonlySet<string>,
  body: BodyOptions,
  read: (partId: string, limit: number | null) => Promise<Uint8Array | null>,
  spend: (octets: number) => void,
): Promise<Record<string, unknown>> {
  const root = index.jmap.bodyStructure
  const out: Record<string, unknown> = {}
  const addresses = (name: string) => {
    const v = lastValue(root, name)
    return v === null ? null : asAddresses(v)
  }
  const ids = (name: string) => {
    const v = lastValue(root, name)
    return v === null ? null : asMessageIds(v)
  }
  for (const p of properties) {
    if (p.startsWith('header:')) out[p] = headerValue(root.headers, parseHeaderProperty(p))
    else
      switch (p) {
        case 'headers':
          out.headers = root.headers
          break
        case 'messageId':
          out.messageId = ids('message-id')
          break
        case 'inReplyTo':
          out.inReplyTo = ids('in-reply-to')
          break
        case 'references':
          out.references = ids('references')
          break
        case 'sender':
        case 'from':
        case 'to':
        case 'cc':
        case 'bcc':
          out[p] = addresses(p)
          break
        case 'replyTo':
          out.replyTo = addresses('reply-to')
          break
        case 'subject': {
          const v = lastValue(root, 'subject')
          out.subject = v === null ? null : asText(v)
          break
        }
        case 'sentAt': {
          const v = lastValue(root, 'date')
          out.sentAt = v === null ? null : asDate(v)
          break
        }
        case 'hasAttachment':
          out.hasAttachment = index.hasAttachment
          break
        case 'preview':
          out.preview = index.preview ?? ''
          break
        case 'bodyStructure':
          out.bodyStructure = bodyPart(root, body.structureProperties)
          break
      }
  }
  const parts = jmapParts(root)
  const list = (ids: readonly string[]) => ids.map((id) => bodyPart(parts.get(id) as JmapBodyPart, body.bodyProperties))
  if (properties.has('textBody')) out.textBody = list(index.jmap.textBody)
  if (properties.has('htmlBody')) out.htmlBody = list(index.jmap.htmlBody)
  if (properties.has('attachments')) out.attachments = list(index.jmap.attachments)
  if (properties.has('bodyValues')) {
    const wanted = new Set<string>()
    if (body.fetchTextBodyValues || body.fetchAllBodyValues) for (const id of index.jmap.textBody) wanted.add(id)
    if (body.fetchHTMLBodyValues || body.fetchAllBodyValues) for (const id of index.jmap.htmlBody) wanted.add(id)
    if (body.fetchAllBodyValues) for (const [id] of parts) wanted.add(id)
    const values: Record<string, unknown> = {}
    const keep = body.maxBodyValueBytes === null ? null : bodyValueOctets(body.maxBodyValueBytes)
    for (const id of wanted) {
      const part = parts.get(id) as JmapBodyPart
      if (!part.type.startsWith('text/')) continue
      spend(keep === null ? part.size : Math.min(part.size, keep))
      // one octet past what is kept tells whether the part goes on
      const bytes = await read(id, keep === null ? null : keep + 1)
      if (!bytes) continue
      const complete = keep === null || bytes.length <= keep
      values[id] = bodyValue(complete ? bytes : bytes.subarray(0, keep), part.charset, body.maxBodyValueBytes, complete)
    }
    out.bodyValues = values
  }
  return out
}

export function emailMethods(resolve: AccountResolver) {
  const synced: AccountResolver = async (ctx, id) => {
    const account = await resolve(ctx, id)
    await account.view.sync(ctx.signal)
    return account
  }

  async function get(args: Args, ctx: MethodContext) {
    const { account, ids, properties } = await getArgs(args, ctx, synced, {
      allowAll: false,
      properties: [...EMAIL_PROPERTIES, SNOOZE_PROPERTY],
    })
    const props = new Set(properties ?? DEFAULT_EMAIL_PROPERTIES)
    props.add('id')
    for (const p of props) if (p.startsWith('header:')) parseHeaderProperty(p)
    const body = bodyOptions(args)
    const found: EmailRec[] = []
    const notFound: string[] = []
    for (const id of ids ?? []) {
      const rec = account.view.emails.get(id as MessageId)
      if (rec) found.push(rec)
      else notFound.push(id)
    }
    const records = props.has(SNOOZE_PROPERTY) && account.isOwn ? await snoozes(account, ctx.signal) : new Map()
    const needIndex = [...props].some((p) => !METADATA_ONLY.has(p))
    const idx = needIndex ? await indexes(account, found, ctx) : new Map<MessageId, MessageIndex>()
    const list: Record<string, unknown>[] = []
    for (const rec of found) {
      const o: Record<string, unknown> = {}
      for (const p of props)
        switch (p) {
          case 'id':
            o.id = rec.id
            break
          case 'blobId':
            o.blobId = rec.blobId
            break
          case 'threadId':
            o.threadId = rec.threadId
            break
          case 'mailboxIds':
            o.mailboxIds = mailboxIdsObject(rec)
            break
          case 'keywords':
            o.keywords = keywordsObject(account, rec)
            break
          case 'size':
            o.size = rec.size
            break
          case 'receivedAt':
            o.receivedAt = utcDate(Math.floor(rec.receivedAt / 1000) * 1000)
            break
          case SNOOZE_PROPERTY:
            o.snoozed = snoozedProperty(account, rec, records)
            break
        }
      const index = idx.get(rec.id)
      if (index) {
        const read = async (partId: string, limit: number | null) => {
          const part = mimePart(index.root, partId)
          return part ? partBytes(account.store, index, part, ctx.signal, limit) : null
        }
        Object.assign(o, await parsedProperties(index, props, body, read, ctx.spend))
      } else if (needIndex) {
        notFound.push(rec.id)
        continue
      }
      list.push(o)
    }
    return { accountId: account.id, state: String(account.view.states.Email), list, notFound }
  }

  return { get }
}
