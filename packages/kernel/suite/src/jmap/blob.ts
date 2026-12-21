import { createHash } from 'node:crypto'
import type { BlobId, Cancellable } from 'haraka/core'
import type { BlobWriteResult } from '#store'
import { type Args, isObject, optStrList, optUint, str } from './args.ts'
import type { JmapAccount } from './account.ts'
import type { MethodContext, MethodSpec } from './dispatch.ts'
import { invalidProperties, MethodError, SetError } from './errors.ts'
import { CAP } from './protocol.ts'
import { type AccountResolver, SetResult } from './standard.ts'
import type { EmailRec } from './view.ts'
import { jmapParts, mimePart, readAll, readRange } from './mail/body.ts'
import { indexes } from './mail/email.ts'

/** RFC 8620 §6.1: uploads are kept at least an hour; the store's GC grace must not be shorter. */
export const UPLOAD_TTL_MS = 24 * 3_600_000

export interface ResolvedBlob {
  readonly id: string
  readonly size: number
  readonly type: string
  open(signal?: Cancellable): Promise<ReadableStream<Uint8Array>>
  /** Octets `start` to `end` as a stream (a download's Range). */
  openRange(start: number, end: number, signal?: Cancellable): Promise<ReadableStream<Uint8Array>>
  /** Octets `start` to `end`, copied. */
  read(start: number, end: number, signal?: Cancellable): Promise<Uint8Array>
}

const emailsByBlob = (account: JmapAccount, blob: string): EmailRec[] =>
  [...(account.view.byBlob.get(blob as BlobId) ?? [])].map((id) => account.view.emails.get(id) as EmailRec)

/**
 * The blob a client named, if this account may read it. Store blob ids are content hashes shared by every account,
 * so access is by reference: an upload of this account, a message of this account, or `<message blob>:<partId>`.
 */
export async function resolveBlob(
  account: JmapAccount,
  blobId: string,
  ctx: Pick<MethodContext, 'signal'>,
): Promise<ResolvedBlob | null> {
  const now = account.now()
  const colon = blobId.indexOf(':')
  if (account.hasMail) {
    const mail = await resolveMailBlob(account, blobId, colon, now, ctx)
    if (mail || colon > 0) return mail
  }
  return resolveFileBlob(account, blobId, ctx)
}

/** An upload of this account, a message of it, or `<message blob>:<partId>`. */
async function resolveMailBlob(
  account: JmapAccount,
  blobId: string,
  colon: number,
  now: number,
  ctx: Pick<MethodContext, 'signal'>,
): Promise<ResolvedBlob | null> {
  const store = account.store
  if (colon > 0) {
    const rec = emailsByBlob(account, blobId.slice(0, colon))[0]
    if (!rec) return null
    const index = (await indexes(account, [rec], ctx as MethodContext)).get(rec.id)
    // an IMAP expunge between the view sync and this fetch
    if (!index) return null
    const partId = blobId.slice(colon + 1)
    const part = mimePart(index.root, partId)
    const jmap = jmapParts(index.jmap.bodyStructure).get(partId)
    if (!part || !jmap) return null
    const open = (signal?: Cancellable) =>
      store.openPart(
        { blob: index.blob, start: part.body.start, end: part.body.end, decode: true, encoding: part.transferEncoding },
        signal,
      )
    // decoded octets have no stored offsets: the part is read from its start
    const read = async (start: number, end: number, signal?: Cancellable) => readRange(await open(signal), start, end)
    return {
      id: blobId,
      size: jmap.size,
      type: jmap.type,
      open,
      openRange: async (start, end, signal) => bytesStream(await read(start, end, signal)),
      read,
    }
  }
  const upload = account.uploads.get(blobId)
  if (upload && upload.expires < now) account.uploads.delete(blobId)
  const size = upload && upload.expires >= now ? upload.size : emailsByBlob(account, blobId)[0]?.size
  if (size === undefined) return null
  const raw = (start: number, end: number, signal?: Cancellable) =>
    store.openPart({ blob: blobId as BlobId, start, end }, signal)
  return {
    id: blobId,
    size,
    type: upload?.type ?? 'message/rfc822',
    open: (signal) => raw(0, size, signal),
    openRange: raw,
    read: async (start, end, signal) => readAll(await raw(start, end, signal)),
  }
}

const bytesStream = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(c) {
      c.enqueue(bytes)
      c.close()
    },
  })

/** The blob of a file this user can read in the account (FILENODE.md §7.4 rule 2). */
async function resolveFileBlob(
  account: JmapAccount,
  blobId: string,
  ctx: Pick<MethodContext, 'signal'>,
): Promise<ResolvedBlob | null> {
  const view = await account.filesOrNull(ctx.signal)
  if (!view) return null
  // the store cuts at `limit` before it hides what the user may not read, so a blob many files share needs room
  const [node] = await view.nodesByBlob(blobId as BlobId, 100, ctx.signal)
  if (!node) return null
  const slice = async (start: number, end: number, signal?: Cancellable) =>
    (await view.read(node.id, { start, end }, signal)).stream
  return {
    id: blobId,
    size: node.size,
    type: node.mediaType ?? 'application/octet-stream',
    open: (signal) => slice(0, node.size, signal),
    openRange: slice,
    read: async (start, end, signal) => readAll(await slice(start, end, signal)),
  }
}

/** The octets as text when they are UTF-8; a leading BOM is content and kept. */
function utf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
}

export async function blobBytes(account: JmapAccount, blobId: string, ctx: Pick<MethodContext, 'signal'>) {
  const blob = await resolveBlob(account, blobId, ctx)
  return blob ? new Uint8Array(await readAll(await blob.open(ctx.signal))) : null
}

export class UploadTooLarge extends Error {}

/** Streams bytes into the store's blob writer and registers the upload with the account. */
export async function storeUpload(
  account: JmapAccount,
  body: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  type: string,
  maxSize: number,
  signal?: Cancellable,
): Promise<BlobWriteResult> {
  const now = account.now()
  const writer = await account.blobWriter(signal)
  let size = 0
  try {
    for await (const chunk of body) {
      size += chunk.length
      if (size > maxSize) throw new UploadTooLarge(`upload is over ${maxSize} bytes`)
      await writer.write(chunk)
    }
  } catch (err) {
    await writer.abort()
    throw err
  }
  const result = await writer.commit(signal)
  account.uploads.set(result.id, { size: result.size, type, expires: now + UPLOAD_TTL_MS })
  return result
}

const DATA_SOURCES = ['data:asText', 'data:asBase64', 'blobId']
const MAX_DATA_SOURCES = 1000

/** RFC 9404 §4.2 request properties; the digests are those the session's supportedDigestAlgorithms lists. */
const BLOB_PROPERTIES = ['data', 'data:asText', 'data:asBase64', 'size', 'digest:sha', 'digest:sha-256']

const tooLarge = () => new SetError('tooLarge', 'the upload is over maxSizeBlob')

const isUint = (v: unknown) => v === undefined || v === null || (Number.isSafeInteger(v) && (v as number) >= 0)

/**
 * The Blob/upload work of one request (every call in it), each part bounded by `maxSizeBlob`: the octets its
 * creates make, and the message parts it decodes. A part is decoded once per request, however many sources take
 * ranges of it.
 */
interface UploadBudget {
  readonly max: number
  created: number
  decoded: number
  readonly parts: Map<string, Uint8Array>
}

const UPLOAD_BUDGET = Symbol('Blob/upload budget')

/** RFC 9404 §4.1 DataSourceObject: exactly one source; invalid base64 or UTF-8 is refused, not guessed at. */
async function sourceBytes(
  account: JmapAccount,
  item: unknown,
  budget: UploadBudget,
  ctx: MethodContext,
): Promise<Uint8Array> {
  if (!isObject(item)) throw invalidProperties(['data'], 'bad data source')
  const given = DATA_SOURCES.filter((k) => item[k] !== undefined && item[k] !== null)
  if (given.length !== 1)
    throw invalidProperties(['data'], 'a data source needs one of data:asText, data:asBase64, blobId')
  const text = item['data:asText']
  const base64 = item['data:asBase64']
  if (given[0] === 'data:asText') {
    if (typeof text !== 'string' || !text.isWellFormed()) throw invalidProperties(['data'], 'data:asText must be UTF-8')
    return Buffer.from(text)
  }
  if (given[0] === 'data:asBase64') {
    if (typeof base64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 === 1)
      throw invalidProperties(['data'], 'data:asBase64 is not base64')
    return Buffer.from(base64, 'base64')
  }
  const { blobId, offset, length } = item
  if (typeof blobId !== 'string' || !isUint(offset) || !isUint(length))
    throw invalidProperties(['data'], 'bad blobId source')
  const id = ctx.resolveId(blobId)
  const blob = await resolveBlob(account, id, ctx)
  if (!blob) throw new SetError('blobNotFound', `blob ${id} not found`, { notFound: [id] })
  const start = (offset as number | null) ?? 0
  const end = length === undefined || length === null ? blob.size : start + (length as number)
  if (start > blob.size || end > blob.size) throw invalidProperties(['data'], 'range outside the blob')
  if (budget.created + end - start > budget.max) throw tooLarge()
  // `<message blob>:<partId>`: decoded octets have no stored offsets, so the whole part is decoded and kept
  if (!id.includes(':')) return blob.read(start, end, ctx.signal)
  let part = budget.parts.get(id)
  if (!part) {
    budget.decoded += blob.size
    if (budget.decoded > budget.max) throw tooLarge()
    part = await blob.read(0, blob.size, ctx.signal)
    budget.parts.set(id, part)
  }
  return Buffer.from(part.subarray(start, end))
}

/** The data types `Blob/lookup` accepts: each needs its own capability in `using`. */
const lookupTypes = (ctx: MethodContext, filesOn: boolean): string[] => [
  ...(ctx.using.has(CAP.mail) ? ['Email', 'Thread', 'Mailbox'] : []),
  ...(filesOn && ctx.using.has(CAP.filenode) ? ['FileNode'] : []),
]

/** RFC 9404 Blob/upload, Blob/get, Blob/lookup. */
export function blobMethods(
  resolve: AccountResolver,
  limits: { readonly maxSizeBlob: number },
  filesOn = false,
): [string, MethodSpec][] {
  const synced = async (ctx: MethodContext, args: Args) => {
    const account = await resolve(ctx, str(args, 'accountId'))
    if (account.hasMail) await account.view.sync(ctx.signal)
    return account
  }

  async function upload(args: Args, ctx: MethodContext) {
    const account = await synced(ctx, args)
    const create = args.create
    if (!isObject(create)) throw new MethodError('invalidArguments', 'create must be an object')
    const result = new SetResult()
    const budget = ctx.perRequest<UploadBudget>(UPLOAD_BUDGET, () => ({
      max: limits.maxSizeBlob,
      created: 0,
      decoded: 0,
      parts: new Map(),
    }))
    for (const [cid, obj] of Object.entries(create)) {
      await result.each('create', cid, ctx, async () => {
        if (!isObject(obj) || !Array.isArray(obj.data)) throw invalidProperties(['data'], 'data must be a list')
        if (obj.data.length > MAX_DATA_SOURCES)
          throw invalidProperties(['data'], `at most ${MAX_DATA_SOURCES} data sources`)
        const chunks: Uint8Array[] = []
        for (const item of obj.data) {
          const chunk = await sourceBytes(account, item, budget, ctx)
          budget.created += chunk.length
          if (budget.created > budget.max) throw tooLarge()
          chunks.push(chunk)
        }
        const type = typeof obj.type === 'string' ? obj.type : 'application/octet-stream'
        const made = await storeUpload(account, chunks, type, limits.maxSizeBlob, ctx.signal)
        ctx.createdIds.set(cid, made.id)
        result.created[cid] = { id: made.id, type, size: made.size }
      })
    }
    const out = result.toJSON(account.id, '', '')
    return { accountId: account.id, created: out.created, notCreated: out.notCreated }
  }

  async function get(args: Args, ctx: MethodContext) {
    const account = await synced(ctx, args)
    const ids = optStrList(args, 'ids')
    if (!ids) throw new MethodError('invalidArguments', 'ids must be given')
    if (ids.length > ctx.limits.maxObjectsInGet) throw new MethodError('requestTooLarge')
    const properties = optStrList(args, 'properties') ?? ['data', 'size']
    for (const p of properties)
      if (!BLOB_PROPERTIES.includes(p)) throw new MethodError('invalidArguments', `unknown property ${p}`)
    const offset = optUint(args, 'offset') ?? 0
    const length = optUint(args, 'length')
    const wantsData = properties.some((p) => p.startsWith('data'))
    const wantsOctets = properties.some((p) => p !== 'size')
    const list: Record<string, unknown>[] = []
    const notFound: string[] = []
    // RFC 8620 §5.1: a repeated id is answered once
    for (const raw of new Set(ids)) {
      const id = ctx.resolveId(raw)
      const blob = await resolveBlob(account, id, ctx)
      if (!blob) {
        notFound.push(raw)
        continue
      }
      const o: Record<string, unknown> = { id }
      const start = Math.min(offset, blob.size)
      const end = length === null ? blob.size : Math.min(offset + length, blob.size)
      if (wantsData) ctx.spend(end - start)
      const slice = wantsOctets ? await blob.read(start, end, ctx.signal) : new Uint8Array(0)
      const truncated = offset + (length ?? 0) > blob.size || offset > blob.size
      for (const p of properties) {
        if (p === 'size') o.size = blob.size
        else if (p === 'data:asText' || p === 'data') {
          const text = utf8(slice)
          // RFC 9404 §4.2: `data` answers as data:asText when the octets are UTF-8, else as data:asBase64
          if (text !== null) o['data:asText'] = text
          else {
            o.isEncodingProblem = true
            if (p === 'data') o['data:asBase64'] = Buffer.from(slice).toString('base64')
            else o[p] = null
          }
        } else if (p === 'data:asBase64') o[p] = Buffer.from(slice).toString('base64')
        else
          o[p] = createHash(p === 'digest:sha' ? 'sha1' : 'sha256')
            .update(slice)
            .digest('base64')
      }
      if (truncated) o.isTruncated = true
      list.push(o)
    }
    return { accountId: account.id, list, notFound }
  }

  async function lookup(args: Args, ctx: MethodContext) {
    const account = await synced(ctx, args)
    // a repeated type name or blob id is answered once
    const typeNames = [...new Set(optStrList(args, 'typeNames') ?? [])]
    for (const t of typeNames)
      if (!lookupTypes(ctx, filesOn).includes(t)) throw new MethodError('unknownDataType', `cannot look up ${t}`)
    const ids = [...new Set(optStrList(args, 'ids') ?? [])]
    const list: Record<string, unknown>[] = []
    const notFound: string[] = []
    const view = typeNames.includes('FileNode') ? await account.filesOrNull(ctx.signal) : null
    for (const raw of ids) {
      const id = ctx.resolveId(raw)
      if (!(await resolveBlob(account, id, ctx))) {
        notFound.push(raw)
        continue
      }
      const base = id.includes(':') ? id.slice(0, id.indexOf(':')) : id
      const recs = account.hasMail ? emailsByBlob(account, base) : []
      const matchedIds: Record<string, string[]> = {}
      for (const t of typeNames)
        matchedIds[t] =
          t === 'Email'
            ? recs.map((r) => r.id)
            : t === 'Thread'
              ? [...new Set(recs.map((r) => r.threadId))]
              : t === 'Mailbox'
                ? [...new Set(recs.flatMap((r) => r.copies.map((c) => c.mailbox)))]
                : // a file's blob is its own; a directory has none
                  (view && !id.includes(':') ? await view.nodesByBlob(id as BlobId, 500, ctx.signal) : []).map(
                    (n) => n.id,
                  )
      list.push({ id, matchedIds })
    }
    return { accountId: account.id, list, notFound }
  }

  return [
    ['Blob/upload', { capability: CAP.blob, handler: upload }],
    ['Blob/get', { capability: CAP.blob, handler: get }],
    ['Blob/lookup', { capability: CAP.blob, handler: lookup }],
  ]
}
