import type { Cancellable } from './signal.ts'

/** One header field as received. */
export interface HeaderField {
  /** As received, case kept. */
  readonly name: string
  /** As received after the colon, folding kept, final CRLF removed. */
  readonly raw: string
}

/**
 * The header block, parsed once at end of headers; names match case-insensitively.
 * @v3 transaction.header
 */
export interface HeaderView {
  /**
   * Every value of the field as an array, unfolded and in order; v3 `header.get` joined them into one string.
   * @v3 transaction.header.get_all
   */
  get(name: string): readonly string[]
  /**
   * The first value as a string, or undefined; v3 `header.get` joined all values with a newline.
   * @v3 transaction.header.get
   */
  first(name: string): string | undefined
  /**
   * The RFC 2047/6532-decoded values as an array; v3 `get_decoded` joined them into one string.
   * @v3 transaction.header.get_decoded
   */
  decoded(name: string): readonly string[]
  /** True when the field is present. */
  has(name: string): boolean
  /**
   * Every field in order as `{ name, raw }`, where v3 `header.lines()` gave the raw lines.
   * @v3 transaction.header.lines
   */
  fields(): readonly HeaderField[]
  /** The byte length of the header block, including the blank separator line. */
  readonly size: number
}

/**
 * Header edits, each recorded in the change log; `add`, `prepend` and `insert` throw `UNSAFE_VALUE`
 * (`assertHeaderField`) for a name that is not a field name or a value with a line break that is not folding, or
 * another control character.
 */
export interface HeaderEditor extends HeaderView {
  /**
   * Appends a field at the end of the header block.
   * @v3 transaction.add_header
   */
  add(name: string, value: string): void
  /**
   * Inserts a field at the top, where trace fields (Received, Authentication-Results, DKIM-Signature) go.
   * @v3 transaction.add_leading_header
   */
  prepend(name: string, value: string): void
  /**
   * Inserts a field before the one at `index` (0 is the top; an index past the end appends); milters insert by
   * position.
   */
  insert(index: number, name: string, value: string): void
  /**
   * Removes every field with this name, or only those whose raw value matches; returns the count removed.
   * @v3 transaction.remove_header
   */
  remove(name: string, match?: string | RegExp): number
  /**
   * Replaces the list in one pass: `next` holds the fields of `fields()` to keep, in their present order, and new
   * fields.
   */
  replace(next: readonly HeaderField[]): void
}

/** What `stream()` and `bytes()` read: line endings, dot-stuffing and where to start. */
export interface BodyStreamOptions {
  /**
   * `lf` for spamd/clamd-style consumers; the default is `crlf`, where v3 took the line ending itself.
   * @v3 line_endings
   */
  readonly lineEndings?: 'crlf' | 'lf'
  /**
   * Re-applies SMTP dot-stuffing, for relaying the bytes to another SMTP server.
   * @v3 dot_stuffed
   */
  readonly dotStuffed?: boolean
  /**
   * Appends the terminating `.` line.
   * @v3 ending_dot
   */
  readonly endingDot?: boolean
  /**
   * Starts after the header block.
   * @v3 skip_headers
   */
  readonly skipHeaders?: boolean
  /** Include header edits made by plugins. Default true; false yields the bytes as received. */
  readonly edited?: boolean
}

/**
 * The message during and after DATA: chunks in RAM, spooled to disk above a threshold; each `stream()` call is an
 * independent reader (tee). `@haraka/message-index` extends it with `mime()`, which replaces v3
 * `parse_body` and `body.children`.
 * @v3 transaction.message_stream
 * @v3 transaction.body
 */
export interface MessageBody {
  /**
   * The bytes after dot-unstuffing; grows until `complete`.
   * @v3 transaction.data_bytes
   */
  readonly size: number
  /** True once the whole message has arrived. */
  readonly complete: boolean
  /** True once the message went to disk. */
  readonly spooled: boolean
  /** The header block (also `ctx.headers`). */
  readonly headers: HeaderEditor
  /**
   * The message as a web `ReadableStream`; each call is an independent reader, and v3 `message_stream.pipe` wrote to a
   * Node stream.
   * @v3 transaction.message_stream.pipe
   */
  stream(opts?: BodyStreamOptions): ReadableStream<Uint8Array>
  /**
   * Buffers the whole message; prefer `stream()`.
   * @v3 transaction.message_stream.get_data
   */
  bytes(opts?: BodyStreamOptions, signal?: Cancellable): Promise<Uint8Array>
  /** Replaces the bytes after the header block; the header block and its edits stay (milter SMFIR_REPLBODY). */
  replaceBody(bytes: Uint8Array): void
}
