// biome-ignore-all lint/suspicious/noExplicitAny: v3 compat objects are untyped; plugins add expando properties
import type { Writable } from 'node:stream'
import type { Reply } from '#core'
import { decodeWords } from '@haraka/message-index'
import { Connection as LegacyConnection, Transaction } from '#v3'
import { legacyLines } from '@haraka/smtp'
import libmime from 'libmime'
import type { MessageBody } from '../smtp/body.ts'
import type { Headers } from '../smtp/headers.ts'
import { appendRfc2231 } from './rfc2231.ts'

/**
 * A value a v3 plugin adds, as v3 `Header.add`/`add_end` left it (`trimNewlines`, `encodeWords`, `foldContinuations`):
 * trailing line breaks go, non-ASCII becomes RFC 2047 Q-encoded words, a line break before WSP stays a fold, and any
 * other line break becomes one, so the value stays one field.
 */
function v3Added(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 0x0a) end -= value.charCodeAt(end - 2) === 0x0d ? 2 : 1
  let added = value.slice(0, end)
  // Encoded at add time: whether the next hop offers SMTPUTF8 is known only once outbound connects
  if (/[\u0080-\uffff]/.test(added)) added = libmime.encodeWords(added, 'Q')
  return added.replace(/\r\n(?![ \t])|\r(?![\n \t])|\n(?![ \t])/g, '\r\n ')
}

/**
 * A v3 header value (haraka-email-message `Header.parse`): the whitespace after the colon is gone (a fold may start
 * there), the folds stay as `\n` + WSP, and the trailing `\n` stays: plugins `.trim()` them.
 */
const v3Value = (raw: string) => `${raw.replace(/^\s+/, '').replace(/\r\n/g, '\n')}\n`

/** v3 `decode_header`: the line breaks of a v3 value go, the WSP after each fold stays, RFC 2231 parameters are appended. */
const v3Decoded = (value: string) => decodeWords(appendRfc2231(value.replace(/\r?\n/g, '')))

/**
 * haraka-email-message's `Header` API over the v4 header list, so legacy and native edits land in one list (00 §5.3).
 */
export class LegacyHeader {
  readonly #headers: () => Headers

  constructor(headers: () => Headers) {
    this.#headers = headers
  }

  get headers(): Record<string, string[]> {
    const out: Record<string, string[]> = Object.create(null)
    for (const f of this.#headers().fields()) {
      const name = f.name.toLowerCase()
      out[name] ??= []
      out[name].push(v3Value(f.raw))
    }
    return out
  }

  get headers_decoded(): Record<string, string[]> {
    const out: Record<string, string[]> = Object.create(null)
    for (const [name, values] of Object.entries(this.headers)) {
      out[name] = values.map((v) => v3Decoded(v))
    }
    return out
  }

  get header_list(): string[] {
    return this.lines()
  }

  get(key: string): string {
    return (this.headers[key.toLowerCase()] ?? []).join('\n')
  }

  get_all(key: string): readonly string[] {
    return Object.freeze([...(this.headers[key.toLowerCase()] ?? [])])
  }

  get_decoded(key: string): string {
    return (this.headers_decoded[key.toLowerCase()] ?? []).join('\n')
  }

  lines(): string[] {
    return this.#headers()
      .fields()
      .map((f) => `${f.name}:${f.raw.replace(/\r\n/g, '\n')}\n`)
  }

  add(key: string, value: string): void {
    this.#headers().prepend(key, v3Added(value))
  }

  add_end(key: string, value: string): void {
    this.#headers().add(key, v3Added(value))
  }

  remove(key: string): void {
    this.#headers().remove(key)
  }

  toString(): string {
    return this.lines().join('')
  }
}

interface PipeOptions {
  line_endings?: '\n' | '\r\n'
  dot_stuffed?: boolean
  dot_stuffing?: boolean
  ending_dot?: boolean
  clamd_style?: boolean
  skip_headers?: boolean
  end?: boolean
}

const streamOptions = (o: PipeOptions = {}) => ({
  lineEndings: o.line_endings === '\n' ? ('lf' as const) : ('crlf' as const),
  // haraka-message-stream 2.x keeps the body as received, stuffed: `dot_stuffed: true` (the default) unstuffs it,
  // `ending_dot` keeps the stuffing; `dot_stuffing` is the pre-3.1 name with the inverse meaning
  dotStuffed: o.ending_dot === true || (o.dot_stuffed === undefined ? o.dot_stuffing === true : !o.dot_stuffed),
  endingDot: o.ending_dot === true,
  skipHeaders: o.skip_headers === true,
})

/** haraka-message-stream's reader API (`pipe`, `get_data`) over the v4 body; each call is a fresh reader. */
export class LegacyMessageStream {
  readonly #body: () => MessageBody | null
  readonly #piping = new Set<Writable>()

  constructor(body: () => MessageBody | null) {
    this.#body = body
  }

  pipe<T extends Writable>(dest: T, options: PipeOptions = {}): T {
    const body = this.#body()
    if (body === null) {
      if (options.end !== false) dest.end()
      return dest
    }
    this.#piping.add(dest)
    const run = async () => {
      const prefix = options.clamd_style ? 'zINSTREAM\0' : ''
      if (prefix) dest.write(prefix)
      for await (const chunk of body.stream(streamOptions(options))) {
        // Node's unpipe: stop writing, leave the destination open
        if (!this.#piping.has(dest)) return
        if (options.clamd_style) {
          const len = Buffer.alloc(4)
          len.writeUInt32BE(chunk.length)
          dest.write(len)
        }
        // only `false` means full (Node's pipe): old-style streams return undefined and never emit 'drain'
        if (dest.write(chunk) === false) await new Promise((resolve) => dest.once('drain', resolve))
      }
      this.#piping.delete(dest)
      if (options.clamd_style) dest.write(Buffer.alloc(4))
      if (options.end !== false) dest.end()
    }
    run().catch((err: unknown) => dest.destroy(err as Error))
    return dest
  }

  /** Stops piping into `dest`, or into every destination (spamassassin unpipes on a spamd error). */
  unpipe(dest?: Writable): this {
    if (dest === undefined) this.#piping.clear()
    else this.#piping.delete(dest)
    return this
  }

  /** The v3 callback, or the promise Haraka 3.5 plugins await (haraka/Haraka#3738); both get the Buffer. */
  get_data(options?: PipeOptions | ((data: Buffer) => void), cb?: (data: Buffer) => void): Promise<Buffer> {
    const done = typeof options === 'function' ? options : cb
    const opts = typeof options === 'function' ? {} : options
    const body = this.#body()
    const data = body === null ? Promise.resolve(Buffer.alloc(0)) : body.bytes(streamOptions(opts)).then(toBuffer)
    if (done) data.then(done)
    return data
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Buffer> {
    const body = this.#body()
    if (body === null) return
    for await (const chunk of body.stream(streamOptions())) yield toBuffer(chunk)
  }
}

const toBuffer = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength)

/** What the compat Connection needs from the v4 session it is a view over. */
export interface CompatHost {
  /** Writes `reply` as the answer to the command in progress (v3 plugins answering `unrecognized_command`). */
  respond(reply: Reply): void
  disconnect(): void
}

/** The holder of the compat Connection's state: the v4 session's backing store (see `SessionState`). */
export interface CompatState {
  readonly [field: string]: any
}

/**
 * The v3 `Connection` (02 §5.3) as a view over a v4 session: every field the prototype accessors read lives in the
 * v4 session's state object, so legacy and native plugins see one set of values. Only the protocol entry points
 * (`respond`, `disconnect`, transactions) are rerouted to the v4 session.
 */
/** v3 connection.ini values the compat class reads at construction (`headers.show_version`); one shared copy. */
const COMPAT_CFG = { headers: {}, main: {} }

// Named Connection: plugins.js and logger.js identify a connection by constructor name (01 §10 C2).
export class Connection extends LegacyConnection {
  readonly #host: CompatHost

  constructor(state: CompatState, host: CompatHost, server: Record<string, any>) {
    super({}, server, COMPAT_CFG)
    // assigned, not defined: redefining an own property would turn every compat Connection into a dictionary object
    ;(this as { session: CompatState }).session = state
    this.#host = host
  }

  override respond(code: number, msg: unknown, cb?: () => void) {
    this.#host.respond({ code, lines: legacyLines(Array.isArray(msg) ? msg : String(msg)) })
    cb?.()
  }

  override disconnect() {
    this.#host.disconnect()
  }

  /**
   * RFC 8601 results for the Authentication-Results field (connection.js auth_results): `message` is stored on the
   * transaction (or the session before MAIL); the return is the assembled field value, empty when there are none.
   */
  override auth_results(message?: string): string {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: results text reaches a header (v3 GHSA fix)
    const clean = (v: string) => v.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ')
    const holder = (this.transaction ?? this) as { notes: Record<string, string[] | undefined> }
    holder.notes.authentication_results ??= []
    if (message) holder.notes.authentication_results.push(clean(message))
    const session = (this.notes as Record<string, string[] | undefined>).authentication_results ?? []
    const txn = this.transaction === null ? [] : (holder.notes.authentication_results as string[])
    const all = [...session, ...txn]
    return all.length === 0 ? '' : [clean(this.local.host), ...all].join(';\r\n\t')
  }

  override init_transaction(done?: () => void): Promise<void> {
    if (done) done()
    return Promise.resolve()
  }

  override reset_transaction(done?: () => void) {
    if (done) done()
  }
}

/** The v3 `Transaction` over the v4 transaction's header list and body. */
export function compatTransaction(
  uuid: string,
  headers: () => Headers,
  body: () => MessageBody | null,
): InstanceType<typeof Transaction> {
  const txn = new Transaction(uuid, { headers: { max_lines: 1000 } })
  txn.state.header = new LegacyHeader(headers)
  txn.state.messageStream = new LegacyMessageStream(body)
  return txn
}
