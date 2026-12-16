import type { Address, JsonValue, QueueId, TraceId } from '#core'
import type { QueueItem, QueueRecipient } from './item.ts'
import type { V3QueueFileName } from './store.ts'

/**
 * Queue file names and contents. Both formats are a 4-byte big-endian header length, a JSON header and the raw
 * message (v3 outbound/index.js build_todo). The state of a native file lives in its name, so a lease, a release and
 * an expired-lease takeover are each one rename, and a rename from the exact name read is the claim: of several
 * processes racing for one name, only one rename succeeds.
 */

/** `__tmp__.` as v3 qfile.js `platformDOT`: files being written; never read as queue items. */
export const TMP_PREFIX = '__tmp__.'
/** v3 renames unreadable files to `error.<name>` and skips them; so does this store. */
export const ERROR_PREFIX = 'error.'
export const SUSPEND_FILE = '.suspended.json'
/** `<id>.admin`: an admin change waiting for the item's attempt to end (`FsQueueStore`); never a queue item. */
export const ADMIN_SUFFIX = '.admin'
const NATIVE_PREFIX = 'q4'

/** R ready or deferred, L leased, C committing (a holder rewriting the file), Q quarantined. */
export type FileState = 'R' | 'L' | 'C' | 'Q'
export type ContentFormat = 3 | 4

/** The fields of a native name: `q4_<fmt>_<id>_<rev>_<state>_<nextAttempt>_<attempts>_<expires>_<token>`. */
export interface NativeName {
  readonly fmt: ContentFormat
  readonly id: QueueId
  /** Bumped on every content rewrite; with two files for one id, the higher rev is current. */
  readonly rev: number
  readonly state: FileState
  readonly nextAttempt: number
  /** Attempts finished before this state; a lease is attempt `attempts + 1`. */
  readonly attempts: number
  /** Lease or commit deadline; 0 when unleased. */
  readonly expires: number
  readonly token: string
}

export type ParsedName =
  | { readonly kind: 'native'; readonly name: NativeName }
  | { readonly kind: 'v3'; readonly name: V3QueueFileName; readonly id: QueueId }

const ID_RE = /^[A-Za-z0-9.-]+$/
const STATES = new Set<string>(['R', 'L', 'C', 'Q'])
const int = (s: string | undefined): number => (s !== undefined && /^\d+$/.test(s) ? Number(s) : Number.NaN)

export const isSafeId = (id: string): boolean => ID_RE.test(id)

export function formatNative(n: NativeName): string {
  return `${NATIVE_PREFIX}_${n.fmt}_${n.id}_${n.rev}_${n.state}_${n.nextAttempt}_${n.attempts}_${n.expires}_${n.token}`
}

/** v3 queue ids are derived from the file name fields that v3 keeps across its own renames. */
export const v3Id = (n: V3QueueFileName): QueueId => `v3.${n.queueTime}.${n.pid}.${n.uniq}.${n.counter}` as QueueId

/** A v3 name (qfile.js `parts`: the 7-field form, or the pre-2017 `next_attempts_pid_uniq.host` form), or a native one. */
export function parseName(file: string): ParsedName | null {
  const p = file.split('_')
  if (p[0] === NATIVE_PREFIX && p.length === 9) {
    const [, fmt, id = '', rev, state = '', next, attempts, expires, token = ''] = p
    const nums = [int(rev), int(next), int(attempts), int(expires)]
    if ((fmt !== '3' && fmt !== '4') || !isSafeId(id) || !STATES.has(state) || nums.some(Number.isNaN)) return null
    if (!/^[A-Za-z0-9-]+$/.test(token)) return null
    const [r, n, a, e] = nums as [number, number, number, number]
    const name: NativeName = {
      fmt: fmt === '3' ? 3 : 4,
      id: id as QueueId,
      rev: r,
      state: state as FileState,
      nextAttempt: n,
      attempts: a,
      expires: e,
      token,
    }
    return { kind: 'native', name }
  }
  let v3: V3QueueFileName | null = null
  if (p.length === 7) {
    const [queueTime, nextAttempt, attempts, pid, uniq = '', counter, host = ''] = p
    const nums = [int(queueTime), int(nextAttempt), int(attempts), int(pid), int(counter)]
    if (!nums.some(Number.isNaN) && /^[A-Za-z0-9]+$/.test(uniq)) {
      const [q, n, a, pd, c] = nums as [number, number, number, number, number]
      v3 = { queueTime: q, nextAttempt: n, attempts: a, pid: pd, uniq, counter: c, host }
    }
  } else if (p.length === 4) {
    const m = /^(\d+)_(\d+)_(\d+)_(\d+)\.(.*)$/.exec(file)
    if (m) {
      const [, n, a, pd, uniq = '', host = ''] = m
      v3 = { queueTime: int(n), nextAttempt: int(n), attempts: int(a), pid: int(pd), uniq, counter: 0, host }
    }
  }
  return v3 ? { kind: 'v3', name: v3, id: v3Id(v3) } : null
}

/** The pid that writes a temp file, so a restart removes only temp files of dead processes. */
export function tmpPid(file: string): number | null {
  const rest = file.slice(TMP_PREFIX.length)
  const native = /^q4t_(\d+)_/.exec(rest)
  if (native) return Number(native[1])
  const parsed = parseName(rest)
  return parsed?.kind === 'v3' ? parsed.name.pid : null
}

export const formatTmp = (pid: number, nonce: string, n: number): string => `${TMP_PREFIX}q4t_${pid}_${nonce}_${n}`

/** The length-prefixed header; `json` is the header text. */
export function encodeHeader(json: string): Buffer {
  const len = Buffer.byteLength(json, 'utf8')
  const buf = Buffer.allocUnsafe(4 + len)
  buf.writeUInt32BE(len, 0)
  buf.write(json, 4, len, 'utf8')
  return buf
}

/** What the store keeps of an item's content: everything but the fields its file name carries. */
export type StoredItem = Omit<QueueItem, 'nextAttemptAt' | 'attempts'>

interface PlainAddress {
  readonly address: string
  readonly user: string | null
  readonly host: string | null
  readonly original: string
}

/** The core `Address` shape over plain fields, for items read back from disk (notes are plain data too, 01 §10 C3). */
export function makeAddress(a: PlainAddress): Address {
  return {
    address: a.address,
    user: a.user,
    host: a.host,
    original: a.original,
    isNull: () => a.address === '',
    format: () => `<${a.address}>`,
  }
}

const plain = (a: Address): PlainAddress => ({ address: a.address, user: a.user, host: a.host, original: a.original })

/** v3 todo addresses are `@haraka/email-address` objects serialised by JSON.stringify, or bare strings. */
export function v3Address(value: unknown): Address {
  if (typeof value === 'string') {
    const original = value.replace(/^<|>$/g, '')
    const at = original.lastIndexOf('@')
    if (at < 0) return makeAddress({ address: original, user: original || null, host: null, original })
    const user = original.slice(0, at)
    const host = original.slice(at + 1).toLowerCase()
    return makeAddress({ address: `${user}@${host}`, user, host, original })
  }
  const o = (value ?? {}) as { user?: string | null; host?: string | null; original?: string }
  const user = o.user ?? null
  const host = o.host ?? null
  const original = (o.original ?? '').replace(/^<|>$/g, '')
  const address = user === null ? '' : host === null ? user : `${user}@${host}`
  return makeAddress({ address, user, host, original })
}

export const NATIVE_VERSION = 1

/** The native header: the item without its name fields, addresses as plain fields. */
export function encodeNative(item: StoredItem): string {
  const rcpts = new Array<object>(item.rcpts.length)
  for (let i = 0; i < item.rcpts.length; i++) {
    const r = item.rcpts[i] as QueueRecipient
    rcpts[i] = { ...r, address: plain(r.address) }
  }
  return JSON.stringify({
    v: NATIVE_VERSION,
    ...item,
    mailFrom: plain(item.mailFrom),
    rcpts,
  })
}

export class CorruptFileError extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

/**
 * The fields the store and the scheduler read before anything else: without them a header is corrupt, or it would
 * fail every scan as an I/O error and stay in the directory.
 */
function isItemShape(raw: Record<string, unknown>): boolean {
  const d = raw.destination
  return (
    isRecord(d) &&
    typeof d.class === 'string' &&
    typeof d.domain === 'string' &&
    isRecord(raw.mailFrom) &&
    Array.isArray(raw.rcpts) &&
    raw.rcpts.every((r) => isRecord(r) && isRecord(r.address))
  )
}

export function decodeNative(json: string, size: number): StoredItem {
  const parsed: unknown = JSON.parse(json)
  if (!isRecord(parsed)) throw new CorruptFileError('queue file header is not an object')
  const raw = parsed as StoredItem & { v?: number; mailFrom: PlainAddress }
  if (raw.v !== NATIVE_VERSION) throw new CorruptFileError(`unknown queue file version ${raw.v}`)
  if (!isItemShape(parsed)) throw new CorruptFileError('queue file header is not a queue item')
  const { v: _v, ...item } = raw
  return {
    ...item,
    size,
    mailFrom: makeAddress(raw.mailFrom),
    rcpts: raw.rcpts.map((r) => ({ ...r, address: makeAddress(r.address as unknown as PlainAddress) })),
  }
}

/** The v3 todo (outbound/todo.js TODOItem as written by build_todo). */
export interface V3Todo {
  readonly queue_time?: number
  readonly domain: string
  readonly rcpt_to: readonly unknown[]
  readonly mail_from: unknown
  readonly notes?: Readonly<Record<string, JsonValue>>
  readonly uuid?: string
  readonly force_tls?: boolean
}

/**
 * Maps a v3 todo to a `remote`-class item. v3 kept no per-recipient state (it split a partial delivery into a new
 * file), so every recipient is still to be tried; v3 counted attempts per file only.
 */
export function decodeV3(json: string, size: number, id: QueueId, name: V3QueueFileName): StoredItem {
  const text = json.trim()
  if (!text.endsWith('}')) throw new CorruptFileError('v3 todo does not end with }')
  const todo = JSON.parse(text) as V3Todo
  if (typeof todo.domain !== 'string' || !Array.isArray(todo.rcpt_to)) {
    throw new CorruptFileError('v3 todo lacks domain or rcpt_to')
  }
  const rcpts: QueueRecipient[] = todo.rcpt_to.map((r) => ({
    address: v3Address(r),
    params: {},
    status: name.attempts > 0 ? 'deferred' : 'pending',
    attempts: name.attempts,
  }))
  return {
    id,
    traceId: (todo.uuid ?? id) as TraceId,
    tenant: null,
    destination: { class: 'remote', domain: todo.domain.toLowerCase(), transport: 'smtp', relay: null },
    mailFrom: v3Address(todo.mail_from),
    mailParams: {},
    rcpts,
    notes: todo.notes ?? {},
    origin: { session: null, txn: null, remoteIp: null, auth: null },
    size,
    queuedAt: todo.queue_time ?? name.queueTime,
    // v3 force_tls: at least tls=required (outbound/hmail.js get_tls_mode)
    tlsPolicy: todo.force_tls
      ? { mode: 'required', requireTls: false, source: 'v3:force_tls', fallbackToCleartext: false }
      : null,
    tlsAttempts: [],
    dsn: {},
    priority: 0,
  }
}
