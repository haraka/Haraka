import { createHash } from 'node:crypto'
import diagnostics_channel from 'node:diagnostics_channel'
import fs from 'node:fs'
import net from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import type { AccountId, BlobId, Cancellable, MailboxId, PrincipalId, ThreadId } from 'haraka/core'
import { type MessageIndex, messageIndexer } from '@haraka/message-index'
import type { FilesError } from '#files'
import type { EngineApplyResult, FilesAccountDriver, FilesDriver } from '#store'
import {
  type AccountDriver,
  type AccountOpenOptions,
  type BlobStore,
  type BlobWriter,
  type BlobWriteResult,
  bytesStream,
  type DriverCapabilities,
  type Flag,
  filesError,
  type GroupwareAccountDriver,
  type GroupwareDriver,
  groupwareError,
  type MailStoreDriver,
  type NewMessage,
  type RawAppendInput,
  StoreError,
  ThreadAssigner,
} from '#store'
import { decode, encode, fromWire, toWire, type WireError } from './codec.ts'

/** AccountDriver methods that return an AsyncIterable of pages; the rest return one value. */
const STREAMS = new Set(['meta', 'changedUids', 'blobs'])
const CALLS = [
  'mailboxes',
  'status',
  'uids',
  'vanished',
  'append',
  'setFlags',
  'copy',
  'expunge',
  'replace',
  'query',
  'sort',
  'createMailbox',
  'renameMailbox',
  'deleteMailbox',
  'updateMailbox',
  'setSubscribed',
  'subscriptions',
  'getAcl',
  'setAcl',
  'getMetadata',
  'setMetadata',
  'quota',
  'changesSince',
  'highestModseq',
  'trimTombstones',
  'claimRecent',
  'verify',
] as const

/** GroupwareAccountDriver methods, sent as `gw.<method>`. */
const GW_STREAMS = new Set(['get', 'query'])
const GW_CALLS = [
  'collections',
  'collection',
  'collectionByName',
  'createCollection',
  'updateCollection',
  'deleteCollection',
  'put',
  'getById',
  'delete',
  'move',
  'changesSince',
  'token',
  'trimTombstones',
  'verify',
  'sharingRows',
  'putSharing',
] as const

/** FilesAccountDriver methods, sent as `files.<method>`. Rows and ids only: file bytes go through the blob store. */
const FILES_STREAMS = new Set(['blobs'])
const FILES_CALLS = [
  'root',
  'trashRoot',
  'get',
  'child',
  'list',
  'resolve',
  'ancestors',
  'nodesByBlob',
  'query',
  'usage',
  'token',
  'changesSince',
  'apply',
  'checkPut',
  'put',
  'lock',
  'refreshLock',
  'unlock',
  'locksOn',
  'locksRootedAt',
  'trimTombstones',
  'verify',
  'aclChain',
  'aclFor',
  'subscriptions',
  'setSubscription',
  'purge',
  'expiredTrash',
] as const
const FILES_ALLOWED = new Set<string>([...FILES_CALLS, ...FILES_STREAMS])
const FILES = 'files.'

/** `apply`'s `forced` errors and the errors in its results are `FilesError` objects: they travel as `WireError`s. */
function forcedToWire(p: readonly unknown[]): readonly unknown[] {
  const forced = p[3]
  if (!(forced instanceof Map)) return p
  return [...p.slice(0, 3), new Map([...forced].map(([i, e]) => [i, toWire(e)]))]
}

function forcedFromWire(forced: unknown): ReadonlyMap<number, FilesError> | undefined {
  if (!(forced instanceof Map)) return undefined
  return new Map([...forced].map(([i, e]) => [i as number, fromWire(e as WireError) as FilesError]))
}

const resultToWire = (r: EngineApplyResult) => ({
  ...r,
  results: r.results.map((x) => (x.ok ? x : { ok: false, error: toWire(x.error) })),
})

const resultFromWire = (r: EngineApplyResult) => ({
  ...r,
  results: r.results.map((x) => (x.ok ? x : { ok: false, error: fromWire(x.error as unknown as WireError) })),
})

const ACCOUNT_ALLOWED = new Set<string>([...CALLS, ...STREAMS])
const GW_ALLOWED = new Set<string>([...GW_CALLS, ...GW_STREAMS])
const DRIVER_ALLOWED = new Set<string>(['createAccount', 'deleteAccount', 'migrate', 'syncFile', 'checkpointFile'])
const GW = 'gw.'
const BLOB = 'blob.'
/** Blobs up to this size travel in one `blob.put` frame; larger ones stream chunk by chunk. */
const STREAM_THRESHOLD = 512 * 1024
/** Ids per page of the sharded `list`. */
const LIST_PAGE = 1000
/** Upper bound on a single RPC frame (header + binary); guards against a corrupted or hostile length prefix. */
export const MAX_FRAME_BYTES = 128 * 1024 * 1024
/** Room for the request header next to a message of `max_message_size` in one `appendRaw` frame. */
const FRAME_HEADROOM = 1024 * 1024

interface Request {
  readonly id: number
  /** `null` for driver-level methods. */
  readonly a: AccountId | null
  readonly m: string
  readonly p: readonly unknown[]
}

type Reply =
  | { readonly id: number; readonly ok: unknown }
  | { readonly id: number; readonly page: unknown }
  | { readonly id: number; readonly end: true }
  | { readonly id: number; readonly err: WireError }

interface ReplyFrame {
  readonly reply: Reply
  readonly bin: Buffer | null
}

/**
 * Length-prefixed binary frame: `[u32be jsonLen][u32be binLen][json UTF-8][raw binary]`. Carries raw message and
 * blob octets without base64 expansion or JSON string escaping.
 */
function encodeFrame(header: string, bin?: Uint8Array | null): Buffer {
  const jsonLen = Buffer.byteLength(header, 'utf8')
  const binLen = bin?.byteLength ?? 0
  const frame = Buffer.allocUnsafe(8 + jsonLen + binLen)
  frame.writeUInt32BE(jsonLen, 0)
  frame.writeUInt32BE(binLen, 4)
  frame.write(header, 8, jsonLen, 'utf8')
  if (binLen > 0) frame.set(bin as Uint8Array, 8 + jsonLen)
  return frame
}

/**
 * A frame whose JSON parses but whose tags do not answers its own id with an error: the stream is still framed, so the
 * connection and every other call on it stay up. JSON that does not parse throws: the caller drops the connection.
 */
function decodeFrame<T extends { readonly id: number }>(
  header: string,
): T | { readonly id: number; readonly err: WireError } {
  try {
    return decode(header) as T
  } catch (err) {
    return { id: (JSON.parse(header) as { id: number }).id, err: toWire(err) }
  }
}

/** Splits a socket byte stream into `(headerJson, optionalBinary)` frames. */
export class FrameReader {
  readonly #maxBytes: number
  #chunks: Buffer[] = []
  #length = 0
  /** Bytes the next frame needs: chunks are joined only then, or a large frame costs one copy per chunk. */
  #need = 8

  constructor(maxBytes = MAX_FRAME_BYTES) {
    this.#maxBytes = maxBytes
  }

  push(chunk: Buffer, onFrame: (header: string, bin: Buffer | null) => void): void {
    this.#chunks.push(chunk)
    this.#length += chunk.length
    if (this.#length < this.#need) return
    const buf = this.#chunks.length === 1 ? (this.#chunks[0] as Buffer) : Buffer.concat(this.#chunks, this.#length)
    let offset = 0
    const len = buf.length
    while (len - offset >= 8) {
      const jsonLen = buf.readUInt32BE(offset)
      const binLen = buf.readUInt32BE(offset + 4)
      if (jsonLen + binLen > this.#maxBytes) {
        this.#chunks = []
        this.#length = 0
        throw new StoreError('STORE_UNAVAILABLE', `RPC frame too large (${jsonLen + binLen} bytes)`)
      }
      const total = 8 + jsonLen + binLen
      if (len - offset < total) {
        this.#need = total
        break
      }
      const headerStart = offset + 8
      const binStart = headerStart + jsonLen
      const header = buf.toString('utf8', headerStart, binStart)
      const bin =
        binLen > 0
          ? offset === 0 && total === len
            ? buf.subarray(binStart, offset + total)
            : Buffer.from(buf.subarray(binStart, offset + total))
          : null
      offset += total
      this.#need = 8
      onFrame(header, bin)
    }
    if (offset === len) {
      this.#chunks = []
      this.#length = 0
    } else {
      const rest = offset === 0 ? buf : buf.subarray(offset)
      this.#chunks = [rest]
      this.#length = rest.length
    }
  }
}

/**
 * An account opened for a sharee travels as one key, `account NUL principal NUL seen`, so each scope has its own
 * driver in the store process. Account names never hold NUL.
 */
export const scopeKey = (account: AccountId, o: AccountOpenOptions | undefined): AccountId =>
  (o?.perUser ? `${account}\u0000${o.perUser}\u0000${o.seen ?? 'per-user'}` : account) as AccountId

export function scopeOf(key: AccountId): { readonly account: AccountId; readonly opts?: AccountOpenOptions } {
  const [account, perUser, seen] = key.split('\u0000') as [AccountId, PrincipalId | undefined, 'per-user' | 'shared']
  return perUser ? { account, opts: { perUser, seen } } : { account }
}

/** Shard of an account among `count` store processes (08 §6.2: by account hash). */
export function shardOf(account: AccountId, count: number): number {
  return createHash('sha256').update(account).digest().readUInt32BE(0) % count
}

export interface ServeDriverOptions {
  /** Exclusive blob-pack shard owned by this store process (when store.ini selects `blob = pack`). */
  readonly blobs?: BlobStore
  /** store.ini `max_message_size`: one `appendRaw` frame carries a whole message, so the frame cap follows it. */
  readonly maxMessageSize?: number
}

interface WireRawMeta {
  readonly flags: readonly Flag[]
  readonly internalDate: number
  readonly len: number
  readonly index?: MessageIndex
  readonly threadId?: ThreadId | null
  readonly delivered?: boolean
}

/**
 * Serves a MailStoreDriver (and optional shard BlobStore) on a unix socket: one connection per protocol process,
 * requests multiplexed by id. Paged reads and blob streams are pulled chunk by chunk (`$next`), so a slow reader
 * never makes the store process buffer a mailbox or large attachment.
 */
export function serveDriver(
  driver: MailStoreDriver & { readonly groupware?: GroupwareDriver; readonly files?: FilesDriver },
  socketPath: string,
  opts: ServeDriverOptions = {},
): Promise<net.Server> {
  const accounts = new Map<AccountId, AccountDriver>()
  const gwAccounts = new Map<AccountId, GroupwareAccountDriver>()
  const filesAccounts = new Map<AccountId, FilesAccountDriver>()
  const threads = new ThreadAssigner()
  const groupware = async (id: AccountId, defaults: Parameters<GroupwareDriver['open']>[1] = null) => {
    let d = gwAccounts.get(id)
    if (!d || defaults) {
      d = await (driver.groupware as GroupwareDriver).open(id, defaults)
      gwAccounts.set(id, d)
    }
    return d
  }
  const files = async (id: AccountId, seed = false) => {
    let d = filesAccounts.get(id)
    if (!d || seed) {
      d = await (driver.files as FilesDriver).open(id, seed)
      filesAccounts.set(id, d)
    }
    return d
  }
  const account = async (key: AccountId) => {
    let d = accounts.get(key)
    if (!d) {
      const { account: id, opts: openOpts } = scopeOf(key)
      d = await driver.open(id, undefined, openOpts)
      accounts.set(key, d)
    }
    return d
  }
  const server = net.createServer((socket) => {
    const streams = new Map<number, AsyncIterator<unknown>>()
    const binStreams = new Map<number, AsyncIterator<Uint8Array>>()
    const writers = new Map<number, BlobWriter>()
    /** Victims of a sweep in progress, by its id: they arrive a page per `blob.drop`. */
    const drops = new Map<number, Set<BlobId>>()
    const write = frameWriter(socket)
    const send = (r: Reply, bin?: Uint8Array | null) => write(encodeFrame(encode(r), bin))
    const pull = async (id: number) => {
      const it = streams.get(id) as AsyncIterator<unknown>
      try {
        const step = await it.next()
        if (step.done) {
          streams.delete(id)
          send({ id, end: true })
        } else send({ id, page: step.value })
      } catch (err) {
        streams.delete(id)
        send({ id, err: toWire(err) })
      }
    }
    const pullBin = async (id: number) => {
      const it = binStreams.get(id) as AsyncIterator<Uint8Array>
      try {
        const step = await it.next()
        if (step.done) {
          binStreams.delete(id)
          send({ id, end: true })
        } else send({ id, page: true }, step.value)
      } catch (err) {
        binStreams.delete(id)
        send({ id, err: toWire(err) })
      }
    }
    const handleBlob = async (req: Request, bin: Buffer | null) => {
      const b = opts.blobs
      if (!b) throw new StoreError('BLOB_IO', 'store process has no blob shard')
      const m = req.m.slice(BLOB.length)
      switch (m) {
        case 'put': {
          const w = b.writer()
          try {
            if (bin?.byteLength) await w.write(bin)
            return send({ id: req.id, ok: await w.commit() })
          } catch (err) {
            await w.abort().catch(() => undefined)
            throw err
          }
        }
        case 'begin':
          writers.set(req.id, b.writer())
          return send({ id: req.id, ok: null })
        case 'chunk': {
          const w = writers.get(req.p[0] as number)
          if (!w) throw new StoreError('BLOB_IO', 'blob writer is not open')
          if (bin?.byteLength) await w.write(bin)
          return send({ id: req.id, ok: null })
        }
        case 'commit': {
          const wid = req.p[0] as number
          const w = writers.get(wid)
          writers.delete(wid)
          if (!w) throw new StoreError('BLOB_IO', 'blob writer is not open')
          return send({ id: req.id, ok: await w.commit() })
        }
        case 'abort': {
          const wid = req.p[0] as number
          const w = writers.get(wid)
          writers.delete(wid)
          drops.delete(wid)
          await w?.abort()
          return send({ id: req.id, ok: null })
        }
        case 'get': {
          const [id, range] = req.p as [BlobId, { readonly start: number; readonly end: number } | undefined]
          const s = await b.get(id, range)
          binStreams.set(req.id, s[Symbol.asyncIterator]())
          return pullBin(req.id)
        }
        case 'has':
          return send({ id: req.id, ok: await b.has(req.p[0] as BlobId) })
        case 'size':
          return send({ id: req.id, ok: await b.size(req.p[0] as BlobId) })
        case 'delete':
          await b.delete(req.p[0] as BlobId)
          return send({ id: req.id, ok: null })
        case 'list':
          streams.set(req.id, b.list()[Symbol.asyncIterator]())
          return pull(req.id)
        case 'drop': {
          const [sweep, victims] = req.p as [number, readonly BlobId[]]
          const drop = drops.get(sweep) ?? new Set<BlobId>()
          for (const id of victims) drop.add(id)
          drops.set(sweep, drop)
          return send({ id: req.id, ok: null })
        }
        case 'sweep': {
          const [sweep, graceMs] = req.p as [number, number]
          const drop = drops.get(sweep) ?? new Set<BlobId>()
          drops.delete(sweep)
          return send({ id: req.id, ok: await b.sweep((id) => !drop.has(id), { graceMs }) })
        }
        default:
          throw new StoreError('STORE_UNAVAILABLE', `unknown RPC method ${req.m}`)
      }
    }
    const handle = async (req: Request, bin: Buffer | null) => {
      if (req.m === '$next') return binStreams.has(req.id) ? pullBin(req.id) : pull(req.id)
      if (req.m === '$return') {
        const bit = binStreams.get(req.id)
        binStreams.delete(req.id)
        if (bit) await bit.return?.()
        else await streams.get(req.id)?.return?.()
        streams.delete(req.id)
        // the client's $return waits for this, unless a $next already in flight answers it
        return send({ id: req.id, end: true })
      }
      try {
        if (req.a === null && req.m.startsWith(BLOB)) return await handleBlob(req, bin)
        if (req.a === null && req.m.startsWith(GW)) {
          const g = driver.groupware as GroupwareDriver
          if (req.m === 'gw.accounts') {
            streams.set(req.id, g.accounts()[Symbol.asyncIterator]())
            return pull(req.id)
          }
          const acct = req.p[0] as AccountId
          if (req.m === 'gw.open') {
            await groupware(acct, req.p[1] as Parameters<GroupwareDriver['open']>[1])
            return send({ id: req.id, ok: null })
          }
          if (req.m !== 'gw.deleteAccount') throw new StoreError('STORE_UNAVAILABLE', `unknown RPC method ${req.m}`)
          gwAccounts.delete(acct)
          await g.deleteAccount(acct)
          return send({ id: req.id, ok: null })
        }
        if (req.a !== null && req.m.startsWith(GW)) {
          const m = req.m.slice(GW.length)
          if (!GW_ALLOWED.has(m)) throw new StoreError('STORE_UNAVAILABLE', `unknown RPC method ${req.m}`)
          const d = (await groupware(req.a)) as unknown as Record<string, (...a: unknown[]) => unknown>
          const fn = d[m] as (...a: unknown[]) => unknown
          if (GW_STREAMS.has(m)) {
            streams.set(req.id, (fn(...req.p) as AsyncIterable<unknown>)[Symbol.asyncIterator]())
            return pull(req.id)
          }
          return send({ id: req.id, ok: await fn(...req.p) })
        }
        if (req.a === null && req.m.startsWith(FILES)) {
          const f = driver.files as FilesDriver
          if (req.m === 'files.accounts') {
            streams.set(req.id, f.accounts()[Symbol.asyncIterator]())
            return pull(req.id)
          }
          const acct = req.p[0] as AccountId
          if (req.m === 'files.open') {
            await files(acct, req.p[1] === true)
            return send({ id: req.id, ok: null })
          }
          if (req.m !== 'files.deleteAccount') throw new StoreError('STORE_UNAVAILABLE', `unknown RPC method ${req.m}`)
          filesAccounts.delete(acct)
          await f.deleteAccount(acct)
          return send({ id: req.id, ok: null })
        }
        if (req.a !== null && req.m.startsWith(FILES)) {
          const m = req.m.slice(FILES.length)
          if (!FILES_ALLOWED.has(m)) throw new StoreError('STORE_UNAVAILABLE', `unknown RPC method ${req.m}`)
          const d = (await files(req.a)) as unknown as Record<string, (...a: unknown[]) => unknown>
          const fn = d[m] as (...a: unknown[]) => unknown
          if (FILES_STREAMS.has(m)) {
            streams.set(req.id, (fn(...req.p) as AsyncIterable<unknown>)[Symbol.asyncIterator]())
            return pull(req.id)
          }
          if (m === 'apply') {
            const [ops, applyOpts, limits, forced] = req.p
            const applied = (await fn(ops, applyOpts, limits, forcedFromWire(forced))) as EngineApplyResult
            return send({ id: req.id, ok: resultToWire(applied) })
          }
          return send({ id: req.id, ok: await fn(...req.p) })
        }
        if (req.a === null) {
          if (req.m === 'accounts') {
            streams.set(req.id, driver.accounts()[Symbol.asyncIterator]())
            return pull(req.id)
          }
          if (req.m === 'open') {
            await account(req.p[0] as AccountId)
            return send({ id: req.id, ok: null })
          }
          if (!DRIVER_ALLOWED.has(req.m)) throw new StoreError('STORE_UNAVAILABLE', `unknown RPC method ${req.m}`)
          const fn = (driver as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[req.m]
          if (req.m === 'deleteAccount') {
            for (const key of accounts.keys()) if (scopeOf(key).account === req.p[0]) accounts.delete(key)
            gwAccounts.delete(req.p[0] as AccountId)
            filesAccounts.delete(req.p[0] as AccountId)
          }
          return send({
            id: req.id,
            ok: await (fn as (...a: unknown[]) => Promise<unknown>).apply(driver, req.p as unknown[]),
          })
        }
        if (req.m === 'appendRaw') {
          const b = opts.blobs
          if (!b) throw new StoreError('BLOB_IO', 'store process has no blob shard')
          const [mailbox, metas] = req.p as [MailboxId, readonly WireRawMeta[]]
          const acctId = scopeOf(req.a).account
          const prepared: NewMessage[] = []
          let off = 0
          for (const m of metas) {
            const raw = bin ? bin.subarray(off, off + m.len) : Buffer.alloc(0)
            off += m.len
            const w = b.writer()
            let blob: BlobWriteResult
            let index: MessageIndex
            try {
              if (raw.byteLength) await w.write(raw)
              const pendingCommit = w.commit()
              const builder = m.index ? null : messageIndexer.builder()
              if (builder) builder.push(raw)
              blob = await pendingCommit
              index = builder ? builder.end({ blob: blob.id, internalDate: m.internalDate }) : (m.index as MessageIndex)
            } catch (err) {
              await w.abort().catch(() => undefined)
              throw err
            }
            const threadId = m.threadId !== undefined ? m.threadId : threads.assign(acctId, index.thread)
            prepared.push({
              blob: blob.id,
              index,
              flags: m.flags,
              internalDate: m.internalDate,
              threadId,
              delivered: m.delivered,
            })
          }
          const d = await account(req.a)
          return send({ id: req.id, ok: await d.append(mailbox, prepared) })
        }
        if (!ACCOUNT_ALLOWED.has(req.m)) throw new StoreError('STORE_UNAVAILABLE', `unknown RPC method ${req.m}`)
        const d = (await account(req.a)) as unknown as Record<string, (...a: unknown[]) => unknown>
        const fn = d[req.m] as (...a: unknown[]) => unknown
        if (STREAMS.has(req.m)) {
          streams.set(req.id, (fn(...req.p) as AsyncIterable<unknown>)[Symbol.asyncIterator]())
          return pull(req.id)
        }
        send({ id: req.id, ok: await fn(...req.p) })
      } catch (err) {
        send({ id: req.id, err: toWire(err) })
      }
    }
    const frames = new FrameReader(Math.max(MAX_FRAME_BYTES, (opts.maxMessageSize ?? 0) + FRAME_HEADROOM))
    socket.on('data', (chunk: Buffer) => {
      try {
        frames.push(chunk, (header, bin) => {
          const req = decodeFrame<Request>(header)
          if ('err' in req) send(req)
          else void handle(req, bin)
        })
      } catch {
        socket.destroy()
      }
    })
    socket.on('error', () => socket.destroy())
    socket.on('close', () => {
      for (const it of streams.values()) void it.return?.()
      streams.clear()
      for (const it of binStreams.values()) void it.return?.()
      binStreams.clear()
      for (const w of writers.values()) void w.abort().catch(() => undefined)
      writers.clear()
      drops.clear()
    })
  })
  fs.rmSync(socketPath, { force: true })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => {
      fs.chmodSync(socketPath, 0o600)
      resolve(server)
    })
  })
}

/**
 * Lines written to `socket` during one loop turn go out as one write, in order: a worker sends many small requests at
 * once, and one write per request was a syscall each.
 */
export function lineWriter(socket: Pick<net.Socket, 'write'>): (line: string) => void {
  let queued: string[] = []
  return (line) => {
    if (queued.push(line) > 1) return
    setImmediate(() => {
      const out = queued.join('')
      queued = []
      socket.write(out)
    })
  }
}

/** Coalesces binary RPC frames written during one loop turn into one `socket.write`, in order. */
export function frameWriter(socket: Pick<net.Socket, 'write'>): (frame: Buffer) => void {
  let queued: Buffer[] = []
  return (frame) => {
    if (queued.push(frame) > 1) return
    setImmediate(() => {
      const out = queued.length === 1 ? (queued[0] as Buffer) : Buffer.concat(queued)
      queued = []
      socket.write(out)
    })
  }
}

const unavailable = (why: string) => new StoreError('STORE_UNAVAILABLE', why, { temporary: true })

interface Pending {
  readonly resolve: (r: ReplyFrame) => void
  readonly reject: (err: StoreError) => void
}

/** `node:diagnostics_channel` names and messages of the store RPC (core `DiagnosticChannels` style). */
export interface StoreRpcChannels {
  /**
   * One request answered by a store process (every page of a paged read is one): `ok`, `error` when the store
   * process answered with an error, or `unavailable` when the process went away before it answered.
   */
  'haraka:store:rpc': {
    readonly method: string
    readonly durationMs: number
    readonly result: 'ok' | 'error' | 'unavailable'
    readonly error?: string
  }
}

const rpcChannel = diagnostics_channel.channel('haraka:store:rpc')

const rpcDone = (
  method: string,
  started: number,
  result: StoreRpcChannels['haraka:store:rpc']['result'],
  error?: string,
) => {
  if (rpcChannel.hasSubscribers)
    rpcChannel.publish({ method, durationMs: performance.now() - started, result, ...(error && { error }) })
}

/** One multiplexed connection to one store process; reconnects on the next call after the process restarted. */
class Connection {
  readonly path: string
  readonly connectTimeoutMs: number
  #socket: net.Socket | null = null
  #write: ((frame: Buffer) => void) | null = null
  #connecting: Promise<net.Socket> | null = null
  #next = 0
  readonly #pending = new Map<number, Pending>()

  constructor(path: string, connectTimeoutMs: number) {
    this.path = path
    this.connectTimeoutMs = connectTimeoutMs
  }

  async #connect(): Promise<net.Socket> {
    const deadline = Date.now() + this.connectTimeoutMs
    for (;;) {
      try {
        return await new Promise<net.Socket>((resolve, reject) => {
          const s = net.connect(this.path, () => resolve(s))
          s.once('error', reject)
        })
      } catch (err) {
        if (Date.now() >= deadline) throw unavailable(`store process at ${this.path}: ${(err as Error).message}`)
        await sleep(25)
      }
    }
  }

  async #ready(): Promise<net.Socket> {
    if (this.#socket) return this.#socket
    this.#connecting ??= this.#connect().then((s) => {
      const frames = new FrameReader()
      s.on('data', (chunk: Buffer) => {
        try {
          frames.push(chunk, (header, bin) => {
            const reply = decodeFrame<Reply>(header)
            const p = this.#pending.get(reply.id)
            this.#pending.delete(reply.id)
            p?.resolve({ reply, bin })
          })
        } catch {
          // an oversized frame leaves the stream unframed: 'close' fails the calls in flight
          s.destroy()
        }
      })
      s.on('error', () => s.destroy())
      s.on('close', () => {
        this.#socket = null
        this.#write = null
        for (const p of this.#pending.values()) p.reject(unavailable(`store process at ${this.path} went away`))
        this.#pending.clear()
      })
      this.#socket = s
      this.#write = frameWriter(s)
      return s
    })
    try {
      return await this.#connecting
    } finally {
      this.#connecting = null
    }
  }

  /** Sends a request (with optional binary payload) and waits for its first reply frame. */
  async request(
    a: AccountId | null,
    m: string,
    p: readonly unknown[],
    id = ++this.#next,
    bin?: Uint8Array | null,
  ): Promise<ReplyFrame> {
    const started = rpcChannel.hasSubscribers ? performance.now() : 0
    try {
      await this.#ready()
    } catch (err) {
      // a store process that does not come back within the connect timeout
      if (started) rpcDone(m, started, 'unavailable', (err as StoreError).code)
      throw err
    }
    const write = this.#write as (frame: Buffer) => void
    return new Promise<ReplyFrame>((resolve, reject) => {
      this.#pending.set(id, {
        resolve: (r) => {
          if (started)
            rpcDone(m, started, 'err' in r.reply ? 'error' : 'ok', 'err' in r.reply ? r.reply.err.code : undefined)
          resolve(r)
        },
        reject: (err) => {
          if (started) rpcDone(m, started, 'unavailable', err.code)
          reject(err)
        },
      })
      write(encodeFrame(encode({ id, a, m, p } satisfies Request), bin))
    })
  }

  newId(): number {
    return ++this.#next
  }

  close(): void {
    this.#socket?.destroy()
  }
}

function result(r: Reply): unknown {
  if ('err' in r) throw fromWire(r.err)
  return 'ok' in r ? r.ok : undefined
}

async function* stream(conn: Connection, a: AccountId | null, m: string, p: readonly unknown[], signal?: Cancellable) {
  const id = conn.newId()
  let r = (await conn.request(a, m, p, id)).reply
  let done = false
  try {
    for (;;) {
      if ('err' in r) throw fromWire(r.err)
      if ('end' in r) {
        done = true
        return
      }
      yield (r as { page: unknown }).page as never
      signal?.throwIfAborted()
      r = (await conn.request(a, '$next', [], id)).reply
    }
  } finally {
    if (!done) void conn.request(a, '$return', [], id).catch(() => undefined)
  }
}

async function* failing<T>(pages: AsyncIterable<T>, fail: (err: unknown) => unknown): AsyncGenerator<T> {
  try {
    yield* pages
  } catch (err) {
    throw fail(err)
  }
}

const gwStream = <T>(pages: AsyncIterable<T>) => failing(pages, groupwareError)
const filesStream = <T>(pages: AsyncIterable<T>) => failing(pages, filesError)

/** Pulls raw binary chunks from a store-process blob stream; rejects before returning if the blob is missing. */
async function blobGetStream(
  conn: Connection,
  id: BlobId,
  range: { readonly start: number; readonly end: number } | undefined,
  signal?: Cancellable,
): Promise<ReadableStream<Uint8Array>> {
  signal?.throwIfAborted()
  const reqId = conn.newId()
  const first = await conn.request(null, 'blob.get', range ? [id, range] : [id], reqId)
  if ('err' in first.reply) throw fromWire(first.reply.err)
  if ('end' in first.reply) return bytesStream(new Uint8Array(0))
  let nextChunk: Uint8Array | null = first.bin ?? new Uint8Array(0)
  let done = false
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (nextChunk !== null) {
        const c = nextChunk
        nextChunk = null
        controller.enqueue(c)
        return
      }
      if (signal?.aborted) {
        done = true
        void conn.request(null, '$return', [], reqId).catch(() => undefined)
        controller.error(signal.reason)
        return
      }
      const step = await conn.request(null, '$next', [], reqId)
      if ('err' in step.reply) {
        done = true
        controller.error(fromWire(step.reply.err))
        return
      }
      if ('end' in step.reply) {
        done = true
        controller.close()
        return
      }
      controller.enqueue(step.bin ?? new Uint8Array(0))
    },
    async cancel() {
      if (!done) {
        done = true
        await conn.request(null, '$return', [], reqId).catch(() => undefined)
      }
    },
  })
}

export interface StoreClientOptions {
  /** One socket per store process, index = shard. */
  readonly sockets: readonly string[]
  readonly capabilities: DriverCapabilities
  readonly name?: string
  /** How long a call waits for a restarting store process. */
  readonly connectTimeoutMs?: number
  /** True when each store process owns a `blob-pack` shard (`client.blobs`). */
  readonly blobs?: boolean
}

export interface StoreClient extends MailStoreDriver {
  /** `SqliteDriver.syncFile` in a store process (chosen by the file's hash): a blob-pack `sync`. */
  syncFile(file: string): Promise<void>
  /** `SqliteDriver.checkpointFile` in a store process (chosen by the file's hash): a blob-pack `checkpoint`. */
  checkpointFile(file: string): Promise<void>
  /** `SqliteDriver.groupware` in the store process owning each account. */
  readonly groupware: GroupwareDriver
  /** `SqliteDriver.files` in the store process owning each account. */
  readonly files: FilesDriver
  /** Sharded `BlobStore` routed to the store process owning each account (present when `blobs: true`). */
  readonly blobs?: BlobStore
}

/**
 * The protocol-process side: a MailStoreDriver whose every call goes to the store process owning the account. A
 * store process crash fails the calls in flight with STORE_UNAVAILABLE (temporary); the next call reconnects.
 */
export function createStoreClient(opts: StoreClientOptions): StoreClient {
  const conns = opts.sockets.map((p) => new Connection(p, opts.connectTimeoutMs ?? 5000))
  const connFor = (account: AccountId) =>
    (conns.length === 1 ? conns[0] : conns[shardOf(account, conns.length)]) as Connection
  const call = async (
    conn: Connection,
    a: AccountId | null,
    m: string,
    p: readonly unknown[],
    signal?: Cancellable,
    bin?: Uint8Array | null,
  ) => {
    signal?.throwIfAborted()
    return result((await conn.request(a, m, p, undefined, bin)).reply) as never
  }
  /** Signals stay on this side: an AbortSignal cannot cross the socket. */
  const args = (p: readonly unknown[]) =>
    p.length && (p.at(-1) === undefined || p.at(-1) instanceof AbortSignal) ? p.slice(0, -1) : p
  const signalOf = (p: readonly unknown[]) => (p.at(-1) instanceof AbortSignal ? (p.at(-1) as AbortSignal) : undefined)

  const accountDriver = (account: AccountId, key: AccountId): AccountDriver => {
    const conn = connFor(account)
    const d: Record<string, unknown> = { account, close: async () => {} }
    for (const m of CALLS) d[m] = (...p: unknown[]) => call(conn, key, m, args(p), signalOf(p))
    for (const m of STREAMS) d[m] = (...p: unknown[]) => stream(conn, key, m, args(p), signalOf(p))
    if (opts.blobs) {
      d.appendRaw = (mailbox: MailboxId, messages: readonly RawAppendInput[], signal?: Cancellable) => {
        const metas: WireRawMeta[] = messages.map((m) => ({
          flags: m.flags,
          internalDate: m.internalDate,
          len: m.raw.byteLength,
          ...(m.index ? { index: m.index } : {}),
          ...(m.threadId !== undefined ? { threadId: m.threadId } : {}),
          ...(m.delivered ? { delivered: true } : {}),
        }))
        const bin =
          messages.length === 1
            ? (messages[0] as RawAppendInput).raw
            : Buffer.concat(messages.map((m) => Buffer.from(m.raw.buffer, m.raw.byteOffset, m.raw.byteLength)))
        return call(conn, key, 'appendRaw', [mailbox, metas], signal, bin)
      }
    }
    return d as unknown as AccountDriver
  }

  const gwFailure = (err: unknown) => {
    throw groupwareError(err)
  }
  const gwAccountDriver = (account: AccountId): GroupwareAccountDriver => {
    const conn = connFor(account)
    const d: Record<string, unknown> = { account }
    for (const m of GW_CALLS)
      d[m] = (...p: unknown[]) => call(conn, account, `${GW}${m}`, args(p), signalOf(p)).catch(gwFailure)
    for (const m of GW_STREAMS)
      d[m] = (...p: unknown[]) => gwStream(stream(conn, account, `${GW}${m}`, args(p), signalOf(p)))
    return d as unknown as GroupwareAccountDriver
  }
  const groupware: GroupwareDriver = {
    name: opts.name ?? 'sqlite',
    async open(account, defaults, signal) {
      await call(connFor(account), null, 'gw.open', [account, defaults], signal).catch(gwFailure)
      return gwAccountDriver(account)
    },
    deleteAccount: (account, signal) =>
      call(connFor(account), null, 'gw.deleteAccount', [account], signal).catch(gwFailure),
    async *accounts(signal) {
      for (const conn of conns) yield* gwStream(stream(conn, null, 'gw.accounts', [], signal))
    },
  }

  const filesFailure = (err: unknown) => {
    throw filesError(err)
  }
  const filesAccountDriver = (account: AccountId): FilesAccountDriver => {
    const conn = connFor(account)
    const d: Record<string, unknown> = { account }
    for (const m of FILES_CALLS)
      d[m] = async (...p: unknown[]) => {
        const reply = await call(
          conn,
          account,
          `${FILES}${m}`,
          m === 'apply' ? forcedToWire(args(p)) : args(p),
          signalOf(p),
        ).catch(filesFailure)
        return m === 'apply' ? resultFromWire(reply as EngineApplyResult) : reply
      }
    for (const m of FILES_STREAMS)
      d[m] = (...p: unknown[]) => filesStream(stream(conn, account, `${FILES}${m}`, args(p), signalOf(p)))
    return d as unknown as FilesAccountDriver
  }
  const files: FilesDriver = {
    name: opts.name ?? 'sqlite',
    async open(account, seed, signal) {
      await call(connFor(account), null, 'files.open', [account, seed], signal).catch(filesFailure)
      return filesAccountDriver(account)
    },
    deleteAccount: (account, signal) =>
      call(connFor(account), null, 'files.deleteAccount', [account], signal).catch(filesFailure),
    async *accounts(signal) {
      for (const conn of conns) yield* filesStream(stream(conn, null, 'files.accounts', [], signal))
    },
  }

  const shardBlobStore = (conn: Connection): BlobStore => ({
    name: 'pack',
    writer(signal?: Cancellable): BlobWriter {
      /** Writes wait for the store process in frames of about `STREAM_THRESHOLD`, whatever size they come in. */
      let buffered: Buffer[] = []
      let bufferedBytes = 0
      let size = 0
      let writerId: number | null = null
      let state: 'open' | 'done' = 'open'
      const open = () => {
        if (state !== 'open') throw new StoreError('BLOB_IO', 'blob writer already finished')
      }
      const abort = async () => {
        state = 'done'
        buffered = []
        if (writerId !== null) {
          const id = writerId
          writerId = null
          await call(conn, null, 'blob.abort', [id]).catch(() => undefined)
        }
      }
      /** One frame of what is buffered, starting the stream first when the blob is past the threshold. */
      const send = async (s: Cancellable | undefined) => {
        if (bufferedBytes === 0) return
        const payload = buffered.length === 1 ? (buffered[0] as Buffer) : Buffer.concat(buffered, bufferedBytes)
        buffered = []
        bufferedBytes = 0
        if (writerId === null) {
          const id = conn.newId()
          result((await conn.request(null, 'blob.begin', [], id)).reply)
          writerId = id
        }
        await call(conn, null, 'blob.chunk', [writerId], s, payload)
      }
      return {
        async write(chunk) {
          open()
          signal?.throwIfAborted()
          buffered.push(Buffer.from(chunk))
          bufferedBytes += chunk.byteLength
          size += chunk.byteLength
          if (size > STREAM_THRESHOLD && bufferedBytes >= STREAM_THRESHOLD) await send(signal)
        },
        async commit(commitSignal?: Cancellable): Promise<BlobWriteResult> {
          open()
          try {
            signal?.throwIfAborted()
            commitSignal?.throwIfAborted()
          } catch (reason) {
            await abort()
            throw reason
          }
          state = 'done'
          if (writerId !== null || size > STREAM_THRESHOLD) await send(commitSignal)
          if (writerId !== null) {
            const id = writerId
            writerId = null
            return call(conn, null, 'blob.commit', [id], commitSignal)
          }
          const payload = buffered.length === 1 ? (buffered[0] as Buffer) : Buffer.concat(buffered, size)
          buffered = []
          return call(conn, null, 'blob.put', [], commitSignal, payload)
        },
        abort,
      }
    },

    get: (id, range, signal) => blobGetStream(conn, id, range, signal),
    has: (id, signal) => call(conn, null, 'blob.has', [id], signal),
    size: (id, signal) => call(conn, null, 'blob.size', [id], signal),
    delete: async (id, signal) => {
      await call(conn, null, 'blob.delete', [id], signal)
    },
    list: (signal) => stream(conn, null, 'blob.list', [], signal) as AsyncIterable<readonly BlobId[]>,
    async sweep(referenced, { graceMs }, signal) {
      const sweep = conn.newId()
      try {
        for await (const page of stream(conn, null, 'blob.list', [], signal) as AsyncIterable<readonly BlobId[]>) {
          const victims = page.filter((id) => !referenced(id))
          if (victims.length) await call(conn, null, 'blob.drop', [sweep, victims], signal)
        }
      } catch (err) {
        await call(conn, null, 'blob.abort', [sweep]).catch(() => undefined)
        throw err
      }
      return call(conn, null, 'blob.sweep', [sweep, graceMs], signal)
    },
    close: async () => {},
  })

  const shardBlobs = opts.blobs ? conns.map(shardBlobStore) : null
  const blobs: BlobStore | undefined = shardBlobs
    ? {
        name: 'pack',
        forAccount: (account) => shardBlobs[shardOf(account, shardBlobs.length)] as BlobStore,
        writer: (signal) => (shardBlobs[0] as BlobStore).writer(signal),
        async get(id, range, signal) {
          const held = await Promise.all(shardBlobs.map((s) => s.has(id, signal)))
          const s = shardBlobs[held.indexOf(true)]
          if (!s) throw new StoreError('BLOB_NOT_FOUND', `blob ${id} not found`)
          return s.get(id, range, signal)
        },
        async has(id, signal) {
          return (await Promise.all(shardBlobs.map((s) => s.has(id, signal)))).some(Boolean)
        },
        async size(id, signal) {
          return (await Promise.all(shardBlobs.map((s) => s.size(id, signal)))).find((n) => n !== null) ?? null
        },
        async delete(id, signal) {
          await Promise.all(shardBlobs.map((s) => s.delete(id, signal)))
        },
        // each shard lists in id order, so a merge drops an id two shards hold without remembering what went by
        async *list(signal) {
          const heads = shardBlobs.map((s) => ({
            it: s.list(signal)[Symbol.asyncIterator](),
            page: [] as readonly BlobId[],
            at: 0,
          }))
          const peek = async (h: (typeof heads)[number]): Promise<BlobId | undefined> => {
            while (h.at >= h.page.length) {
              const step = await h.it.next()
              if (step.done) return undefined
              h.page = step.value
              h.at = 0
            }
            return h.page[h.at]
          }
          try {
            let out: BlobId[] = []
            for (;;) {
              let min: BlobId | undefined
              for (const h of heads) {
                const id = await peek(h)
                if (id !== undefined && (min === undefined || id < min)) min = id
              }
              if (min === undefined) break
              for (const h of heads) if (h.page[h.at] === min) h.at++
              out.push(min)
              if (out.length === LIST_PAGE) {
                yield out
                out = []
              }
            }
            if (out.length) yield out
          } finally {
            await Promise.all(heads.map((h) => h.it.return?.()))
          }
        },
        async sweep(referenced, sweepOpts, signal) {
          let removed = 0
          let bytes = 0
          for (const s of shardBlobs) {
            const r = await s.sweep(referenced, sweepOpts, signal)
            removed += r.removed
            bytes += r.bytes
          }
          return { removed, bytes }
        },
        close: async () => {},
      }
    : undefined

  return {
    name: opts.name ?? 'sqlite',
    capabilities: opts.capabilities,
    groupware,
    files,
    ...(blobs ? { blobs } : {}),
    async open(account, signal, o) {
      const key = scopeKey(account, o)
      await call(connFor(account), null, 'open', [key], signal)
      return accountDriver(account, key)
    },
    createAccount: (account, init, signal) => call(connFor(account), null, 'createAccount', [account, init], signal),
    deleteAccount: (account, signal) => call(connFor(account), null, 'deleteAccount', [account], signal),
    async *accounts(signal) {
      for (const conn of conns) yield* stream(conn, null, 'accounts', [], signal)
    },
    async migrate(signal) {
      let from = Number.POSITIVE_INFINITY
      let to = 0
      for (const conn of conns) {
        const r = (await call(conn, null, 'migrate', [], signal)) as { from: number; to: number }
        from = Math.min(from, r.from)
        to = Math.max(to, r.to)
      }
      return { from, to }
    },
    syncFile: (file) => call(conns[shardOf(file as AccountId, conns.length)] as Connection, null, 'syncFile', [file]),
    checkpointFile: (file) =>
      call(conns[shardOf(file as AccountId, conns.length)] as Connection, null, 'checkpointFile', [file]),
    async close() {
      for (const c of conns) c.close()
    },
  }
}
