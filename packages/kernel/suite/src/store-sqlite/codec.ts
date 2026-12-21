import { FilesError, type FilesErrorCode, type FileLock, type FileNodeId } from '#files'
import { GroupwareError, type GroupwareErrorCode, type InvalidDataReason, UidConflictError } from '#groupware'
import { StoreError, type StoreErrorCode } from '#store'

/**
 * JSON for the store-process RPC, plus the types the store API carries that JSON lacks: bigint (MODSEQ), Uint8Array
 * (METADATA values), Uint32Array (UID lists) and Map (quota resources). Tagged objects use `$`-keys; a plain object
 * with a `$`-key of its own (a JSCalendar keyword, a JSContact id: user input) travels wrapped in `$o`. The tags are applied and removed by a walk in JS, not by a JSON.stringify replacer or JSON.parse reviver:
 * those call back into JS for every key, and decoding is about 4× faster without the reviver.
 */
export function encode(value: unknown): string {
  return JSON.stringify(tag(value))
}

function tag(v: unknown): unknown {
  if (typeof v === 'bigint') return { $b: `${v}` }
  if (v === null || typeof v !== 'object') return v
  if (v instanceof Uint32Array) return { $u32: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64') }
  if (v instanceof Uint8Array) return { $u8: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64') }
  if (v instanceof Map) return { $m: [...v].map(tag) }
  if (Array.isArray(v)) {
    let out: unknown[] | null = null
    for (let i = 0; i < v.length; i++) {
      const x = v[i]
      const y = tag(x)
      if (y !== x) {
        if (out === null) out = v.slice()
        out[i] = y
      }
    }
    return out ?? v
  }
  // Date and the like: JSON.stringify calls their toJSON
  if (typeof (v as { toJSON?: unknown }).toJSON === 'function') return v
  const o = v as Record<string, unknown>
  const keys = Object.keys(o)
  let out: Record<string, unknown> | null = null
  let dollar = false
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i] as string
    if (k.charCodeAt(0) === 36) dollar = true
    const x = o[k]
    const y = tag(x)
    if (y !== x) {
      if (out === null) out = { ...o }
      out[k] = y
    }
  }
  return dollar ? { $o: out ?? v } : (out ?? v)
}

export function decode(text: string): unknown {
  const v: unknown = JSON.parse(text)
  return v !== null && typeof v === 'object' ? untag(v) : v
}

function untag(v: object): unknown {
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const x: unknown = v[i]
      if (x !== null && typeof x === 'object') v[i] = untag(x)
    }
    return v
  }
  if ('$b' in v) return BigInt(v.$b as string)
  if ('$u8' in v) return new Uint8Array(Buffer.from(v.$u8 as string, 'base64'))
  if ('$u32' in v) {
    const b = Buffer.from(v.$u32 as string, 'base64')
    return new Uint32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
  }
  if ('$m' in v) return new Map(untag(v.$m as object) as [unknown, unknown][])
  return untagFields(('$o' in v ? v.$o : v) as Record<string, unknown>)
}

function untagFields(o: Record<string, unknown>): Record<string, unknown> {
  const keys = Object.keys(o)
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i] as string
    const x = o[k]
    if (x === null || typeof x !== 'object') continue
    const y = untag(x)
    // a define, not an assignment: a `__proto__` key from JSON.parse is an own property
    if (y !== x) Object.defineProperty(o, k, { value: y, writable: true, enumerable: true, configurable: true })
  }
  return o
}

export interface WireError {
  readonly code: string
  readonly message: string
  readonly temporary: boolean
  /** GroupwareError only. */
  readonly reason?: InvalidDataReason | null
  /** UidConflictError only. */
  readonly uid?: string
  readonly existing?: UidConflictError['existing']
  /** FilesError only. */
  readonly files?: {
    readonly existingId: FileNodeId | null
    readonly blocked: FileNodeId | null
    readonly lock: FileLock | null
    readonly reason: string | null
  }
}

export function toWire(err: unknown): WireError {
  if (err instanceof UidConflictError)
    return {
      code: err.code,
      message: err.message,
      temporary: false,
      // the constructor writes `UID <uid> is already used by <name>`
      uid: err.message.slice(4, -` is already used by ${err.existing.name}`.length),
      existing: err.existing,
    }
  if (err instanceof GroupwareError)
    return { code: err.code, message: err.message, temporary: err.temporary, reason: err.reason }
  if (err instanceof FilesError)
    return {
      code: err.code,
      message: err.message,
      temporary: err.temporary,
      files: { existingId: err.existingId, blocked: err.blocked, lock: err.lock, reason: err.reason },
    }
  if (err instanceof StoreError) return { code: err.code, message: err.message, temporary: err.temporary }
  return { code: 'STORE_UNAVAILABLE', message: err instanceof Error ? err.message : String(err), temporary: true }
}

export function fromWire(e: WireError): StoreError | GroupwareError | FilesError {
  if (e.files)
    return new FilesError(e.code as FilesErrorCode, e.message, {
      temporary: e.temporary,
      ...(e.files.existingId ? { existingId: e.files.existingId } : {}),
      ...(e.files.blocked ? { blocked: e.files.blocked } : {}),
      ...(e.files.lock ? { lock: e.files.lock } : {}),
      ...(e.files.reason ? { reason: e.files.reason } : {}),
    })
  if (e.existing) return new UidConflictError(e.uid as string, e.existing)
  if (e.code.startsWith('GW_'))
    return new GroupwareError(e.code as GroupwareErrorCode, e.message, {
      temporary: e.temporary,
      ...(e.reason ? { reason: e.reason } : {}),
    })
  return new StoreError(e.code as StoreErrorCode, e.message, { temporary: e.temporary })
}

/** Splits a byte stream into newline-terminated frames. */
export class LineReader {
  #buf = ''
  push(chunk: string, onLine: (line: string) => void): void {
    this.#buf += chunk
    let start = 0
    let at = this.#buf.indexOf('\n', start)
    while (at >= 0) {
      onLine(this.#buf.slice(start, at))
      start = at + 1
      at = this.#buf.indexOf('\n', start)
    }
    if (start > 0) this.#buf = this.#buf.slice(start)
  }
}
