/**
 * The only context-sensitive layer (08 §4.1). It knows CRLF, quoted strings (so `{5}` inside quotes is not a literal)
 * and a literal marker just before CRLF: `{n}`, `{n+}` (non-sync: LITERAL+, or LITERAL- up to
 * 4096 bytes), `~{n}` (BINARY literal8). It never answers by itself: the session decides on every `literal-announced`.
 */
export type FramerEvent =
  /** A piece of the current command, CRLF excluded. */
  | { readonly type: 'line'; readonly bytes: Uint8Array }
  | {
      readonly type: 'literal-announced'
      readonly tag: string | null
      readonly size: number
      readonly sync: boolean
      readonly binary: boolean
    }
  /** Streaming mode (APPEND above the threshold): chunks straight to the blob writer. */
  | { readonly type: 'literal-chunk'; readonly bytes: Uint8Array; readonly final: boolean }
  /** Buffered mode, below the streaming threshold. */
  | { readonly type: 'literal'; readonly bytes: Uint8Array }
  | { readonly type: 'command-end' }
  /** In `idle` mode: the client sent DONE. */
  | { readonly type: 'idle-done' }
  /** In `authenticate` mode: one raw SASL line (base64 or `*`). */
  | { readonly type: 'auth-line'; readonly bytes: Uint8Array }
  | { readonly type: 'error'; readonly reason: FramerError; readonly tag: string | null }

export type FramerError =
  | 'line-too-long'
  | 'literal-too-large'
  | 'too-many-literals'
  | 'command-too-large'
  | 'bad-literal'
  | 'non-sync-too-large'

export type FramerMode = 'command' | 'idle' | 'authenticate'

export interface FramerLimits {
  /** Command line excluding literals (08 §7: 64 KiB). */
  readonly maxLine: number
  /** RFC 7888: 4096 under LITERAL-; under LITERAL+ only `maxLiteral` applies. */
  readonly maxNonSyncLiteral: number
  /** = APPENDLIMIT. */
  readonly maxLiteral: number
  readonly maxLiteralsPerCommand: number
  readonly maxCommandBytes: number
  /** Literals larger than this stream as chunks. */
  readonly streamThreshold: number
}

/** Pure. Splitting the same bytes anywhere must give the same events (the main fuzz oracle, 08 §8). */
export interface Framer {
  push(bytes: Uint8Array): readonly FramerEvent[]
  /** Bytes held but not yet framed; the engine reports it as `Engine.buffered`. */
  readonly buffered: number
  /** Session says yes; for a sync literal the driver then writes the `+` continuation. */
  acceptLiteral(): void
  /** Sync: nothing was sent, drop to the next line. Non-sync: swallow n bytes. */
  rejectLiteral(): void
  setMode(mode: FramerMode): void
  /** The bytes held but not yet framed, leaving the framer empty (they follow COMPRESS and are compressed). */
  take(): Uint8Array
}

export type FramerFactory = (limits: FramerLimits) => Framer

/** imap.ini defaults (08 §7). `maxNonSyncLiteral` is the LITERAL- cap; set it to `maxLiteral` under LITERAL+. */
export const defaultFramerLimits: FramerLimits = {
  maxLine: 64 * 1024,
  maxNonSyncLiteral: 4096,
  maxLiteral: 50 * 1024 * 1024,
  maxLiteralsPerCommand: 64,
  maxCommandBytes: 100 * 1024 * 1024,
  streamThreshold: 256 * 1024,
}

const LF = 0x0a
const CR = 0x0d
const EMPTY = new Uint8Array(0)
/** The tag is read from at most this many leading bytes, so an overlong line reports the same tag however it is split. */
const TAG_WINDOW = 1024

type State =
  | { readonly kind: 'line' }
  /** Waiting for `acceptLiteral`/`rejectLiteral`. */
  | { readonly kind: 'decide'; readonly size: number; readonly sync: boolean }
  | { readonly kind: 'literal'; remaining: number; readonly stream: boolean; readonly parts: Uint8Array[] }
  /** The bytes of a refused non-sync literal. */
  | { readonly kind: 'swallow'; remaining: number }
  /** The rest of an overlong line. */
  | { readonly kind: 'skip' }

const latin1 = (bytes: Uint8Array): string =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('latin1')

/** `{n}`, `{n+}`, `~{n}` or `~{n+}` ending a line outside a quoted string; `size` null = too many digits. */
function literalMarker(line: Uint8Array): { size: number | null; sync: boolean; binary: boolean } | null {
  let end = line.length - 1
  if (line[end] !== 0x7d) return null
  end--
  const sync = line[end] !== 0x2b
  if (!sync) end--
  let start = end
  while (start >= 0 && (line[start] as number) >= 0x30 && (line[start] as number) <= 0x39) start--
  if (start === end || line[start] !== 0x7b || quotedOpenBefore(line, start)) return null
  const binary = line[start - 1] === 0x7e
  const size = end - start > 15 ? null : Number(latin1(line.subarray(start + 1, end + 1)))
  return { size, sync, binary }
}

/** RFC 9051 quoted = DQUOTE *QUOTED-CHAR DQUOTE with `\"` and `\\` escapes; a quoted string never spans lines. */
function quotedOpenBefore(line: Uint8Array, end: number): boolean {
  let open = false
  for (let i = 0; i < end; i++) {
    const c = line[i]
    if (open && c === 0x5c) i++
    else if (c === 0x22) open = !open
  }
  return open
}

/** RFC 9051 tag = 1*<any ASTRING-CHAR except "+">. */
const TAG = /^[\x21\x23\x24\x26\x27\x2c-\x5b\x5d-\x7a\x7c\x7e]+$/

function tagOf(head: Uint8Array, whole: boolean): string | null {
  const sp = head.indexOf(0x20)
  if (sp < 0 && !whole) return null
  const tag = latin1(sp < 0 ? head : head.subarray(0, sp))
  return TAG.test(tag) ? tag : null
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0] as Uint8Array
  let total = 0
  for (const p of parts) total += p.length
  const out = new Uint8Array(total)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

const isDone = (line: Uint8Array): boolean => line.length === 4 && latin1(line).toUpperCase() === 'DONE'

/**
 * The framer stops after every `command-end`, `error`, `auth-line` and `idle-done` and holds the bytes after them, so
 * the session can change mode (IDLE, AUTHENTICATE) or replace the framer (STARTTLS: held plaintext is then dropped,
 * RFC 9051 §6.2.1) before they are read. `push(new Uint8Array(0))` resumes; it returns no events only when nothing
 * more can be read without new input. A `literal-announced` waits for `acceptLiteral`/`rejectLiteral`.
 */
class ImapFramer implements Framer {
  readonly #limits: FramerLimits
  #buf: Uint8Array = EMPTY
  #pos = 0
  #mode: FramerMode = 'command'
  #state: State = { kind: 'line' }
  #line: Uint8Array[] = []
  #lineBytes = 0
  /** Set from the first line piece of a command; null while between commands or when unreadable. */
  #tag: string | null = null
  #inCommand = false
  #literals = 0
  #commandBytes = 0
  /** A non-sync literal was refused: the rest of its command is read and dropped. */
  #dropping = false
  #paused = false

  constructor(limits: FramerLimits) {
    this.#limits = limits
  }

  get buffered(): number {
    return this.#buf.length - this.#pos + this.#lineBytes
  }

  push(bytes: Uint8Array): readonly FramerEvent[] {
    if (bytes.length) this.#append(bytes)
    this.#paused = false
    const out: FramerEvent[] = []
    while (!this.#paused && this.#readable()) this.#step(out)
    if (this.#pos === this.#buf.length) {
      this.#buf = EMPTY
      this.#pos = 0
    }
    return out
  }

  acceptLiteral(): void {
    const s = this.#decision('acceptLiteral')
    this.#literals++
    this.#commandBytes += s.size
    this.#state = { kind: 'literal', remaining: s.size, stream: s.size > this.#limits.streamThreshold, parts: [] }
  }

  rejectLiteral(): void {
    const s = this.#decision('rejectLiteral')
    this.#refuse(s.size, s.sync)
  }

  setMode(mode: FramerMode): void {
    this.#mode = mode
  }

  take(): Uint8Array {
    const rest = concat([...this.#line, this.#buf.subarray(this.#pos)])
    this.#buf = EMPTY
    this.#pos = 0
    this.#line = []
    this.#lineBytes = 0
    return rest
  }

  #decision(name: string): State & { kind: 'decide' } {
    if (this.#state.kind !== 'decide') throw new Error(`${name}: no literal is waiting for a decision`)
    return this.#state
  }

  #readable(): boolean {
    const s = this.#state
    if (s.kind === 'decide') return false
    return this.#pos < this.#buf.length || (s.kind === 'literal' && s.remaining === 0)
  }

  #append(bytes: Uint8Array): void {
    const rest = this.#buf.length - this.#pos
    if (rest === 0) {
      this.#buf = bytes
    } else {
      const next = new Uint8Array(rest + bytes.length)
      next.set(this.#buf.subarray(this.#pos))
      next.set(bytes, rest)
      this.#buf = next
    }
    this.#pos = 0
  }

  #step(out: FramerEvent[]): void {
    const s = this.#state
    if (s.kind === 'literal') this.#readLiteral(s, out)
    else if (s.kind === 'swallow') this.#swallow(s)
    else if (s.kind === 'skip') this.#skip()
    else this.#readLine(out)
  }

  #readLine(out: FramerEvent[]): void {
    const lf = this.#buf.indexOf(LF, this.#pos)
    const end = lf < 0 ? this.#buf.length : lf
    // +1: a CR before the LF is not line content
    if (this.#lineBytes + end - this.#pos > this.#limits.maxLine + 1) {
      const head = concat([...this.#line, this.#buf.subarray(this.#pos, Math.min(end, this.#pos + TAG_WINDOW))])
      this.#line = []
      this.#lineBytes = 0
      this.#pos = end
      this.#state = { kind: 'skip' }
      const tag = this.#inCommand ? this.#tag : tagOf(head.subarray(0, TAG_WINDOW), false)
      this.#reset()
      this.#error(out, 'line-too-long', tag)
      return
    }
    this.#line.push(this.#buf.subarray(this.#pos, end))
    this.#lineBytes += end - this.#pos
    this.#pos = end
    if (lf < 0) return
    this.#pos = lf + 1
    let line = concat(this.#line)
    this.#line = []
    this.#lineBytes = 0
    // RFC 9051 requires CRLF; a bare LF is accepted (quirks table: line-end)
    if (line[line.length - 1] === CR) line = line.subarray(0, line.length - 1)
    if (line.length > this.#limits.maxLine) {
      const tag = this.#inCommand ? this.#tag : tagOf(line.subarray(0, TAG_WINDOW), false)
      this.#reset()
      this.#error(out, 'line-too-long', tag)
      return
    }
    this.#lineDone(line, out)
  }

  #lineDone(line: Uint8Array, out: FramerEvent[]): void {
    if (this.#mode === 'authenticate') {
      out.push({ type: 'auth-line', bytes: line })
      this.#paused = true
      return
    }
    if (this.#mode === 'idle') {
      if (isDone(line)) {
        this.#mode = 'command'
        out.push({ type: 'idle-done' })
      } else {
        out.push({ type: 'line', bytes: line }, { type: 'command-end' })
      }
      this.#paused = true
      return
    }
    if (!this.#inCommand) {
      this.#tag = tagOf(line.subarray(0, TAG_WINDOW), line.length <= TAG_WINDOW)
      this.#inCommand = true
    }
    this.#commandBytes += line.length
    const marker = literalMarker(line)
    if (this.#dropping) {
      if (marker?.size != null && !marker.sync) {
        this.#refuse(marker.size, false)
        return
      }
      this.#reset()
      return
    }
    out.push({ type: 'line', bytes: line })
    if (!marker) {
      out.push({ type: 'command-end' })
      this.#reset()
      this.#paused = true
      return
    }
    const { size, sync, binary } = marker
    const tag = this.#tag
    if (size === null) {
      this.#reset()
      this.#error(out, 'bad-literal', tag)
      return
    }
    const limits = this.#limits
    const reason: FramerError | null =
      this.#literals >= limits.maxLiteralsPerCommand
        ? 'too-many-literals'
        : size > limits.maxLiteral
          ? 'literal-too-large'
          : !sync && size > limits.maxNonSyncLiteral
            ? 'non-sync-too-large'
            : this.#commandBytes + size > limits.maxCommandBytes
              ? 'command-too-large'
              : null
    if (reason) {
      this.#refuse(size, sync)
      this.#error(out, reason, tag)
      return
    }
    out.push({ type: 'literal-announced', tag, size, sync, binary })
    this.#state = { kind: 'decide', size, sync }
  }

  #readLiteral(s: State & { kind: 'literal' }, out: FramerEvent[]): void {
    const take = Math.min(s.remaining, this.#buf.length - this.#pos)
    const bytes = this.#buf.subarray(this.#pos, this.#pos + take)
    this.#pos += take
    s.remaining -= take
    const final = s.remaining === 0
    if (s.stream) {
      out.push({ type: 'literal-chunk', bytes, final })
    } else {
      s.parts.push(bytes)
      if (final) out.push({ type: 'literal', bytes: concat(s.parts) })
    }
    if (final) this.#state = { kind: 'line' }
  }

  #swallow(s: State & { kind: 'swallow' }): void {
    const take = Math.min(s.remaining, this.#buf.length - this.#pos)
    this.#pos += take
    s.remaining -= take
    if (s.remaining === 0) this.#state = { kind: 'line' }
  }

  #skip(): void {
    const lf = this.#buf.indexOf(LF, this.#pos)
    this.#pos = lf < 0 ? this.#buf.length : lf + 1
    if (lf >= 0) this.#state = { kind: 'line' }
  }

  /** A refused sync literal was never sent, so its command is over; a non-sync one is swallowed with the rest of it. */
  #refuse(size: number, sync: boolean): void {
    if (sync) {
      this.#state = { kind: 'line' }
      this.#reset()
      return
    }
    this.#dropping = true
    this.#state = { kind: 'swallow', remaining: size }
  }

  #error(out: FramerEvent[], reason: FramerError, tag: string | null): void {
    out.push({ type: 'error', reason, tag })
    this.#paused = true
  }

  #reset(): void {
    this.#inCommand = false
    this.#tag = null
    this.#literals = 0
    this.#commandBytes = 0
    this.#dropping = false
  }
}

export const createFramer: FramerFactory = (limits) => new ImapFramer(limits)
