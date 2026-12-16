import type { Cancellable } from './signal.ts'

export interface HeaderField {
  /** As received, case kept. */
  readonly name: string
  /** As received after the colon, folding kept, final CRLF removed. */
  readonly raw: string
}

/** The header block, parsed once at end of headers (00 §3.2.3). Names are matched case-insensitively. */
export interface HeaderView {
  /** Unfolded raw values in order of appearance. */
  get(name: string): readonly string[]
  first(name: string): string | undefined
  /** RFC 2047/6532-decoded values. */
  decoded(name: string): readonly string[]
  has(name: string): boolean
  fields(): readonly HeaderField[]
  /** Byte length of the header block including the blank separator line. */
  readonly size: number
}

/**
 * Header edits; each records a change-log entry. Output always uses the live list (01 §10 C3). `add`, `prepend` and
 * `insert` throw `UNSAFE_VALUE` (`assertHeaderField`) for a name that is not a field name or a value with a line
 * break that is not folding, or another control character.
 */
export interface HeaderEditor extends HeaderView {
  /** Append at the end of the header block. */
  add(name: string, value: string): void
  /** Insert at the top, where trace fields (Received, Authentication-Results, DKIM-Signature) go. */
  prepend(name: string, value: string): void
  /** Insert before the field at `index` (0 is the top; an index past the end appends). Milters insert by position. */
  insert(index: number, name: string, value: string): void
  /** Remove every field with this name, or only those whose raw value matches. Returns the count removed. */
  remove(name: string, match?: string | RegExp): number
  /**
   * Replace the list in one pass: `next` holds fields of `fields()` to keep, in their present order, and new fields.
   * Throws like `add` for a new field; logs a remove per dropped field, then an add per new one.
   */
  replace(next: readonly HeaderField[]): void
}

export interface BodyStreamOptions {
  /** `lf` for spamd/clamd-style consumers. Default `crlf`. */
  readonly lineEndings?: 'crlf' | 'lf'
  /** Re-apply SMTP dot-stuffing (for relaying the bytes to another SMTP server). */
  readonly dotStuffed?: boolean
  /** Append the terminating `.` line. */
  readonly endingDot?: boolean
  /** Start after the header block. */
  readonly skipHeaders?: boolean
  /** Include header edits made by plugins. Default true; false yields the bytes as received. */
  readonly edited?: boolean
}

/**
 * The message during and after DATA: chunks in RAM, spooled to disk above a threshold. Many readers may read at once;
 * each `stream()` call is an independent reader (tee). `@haraka/message-index` extends it as `MimeBody` with `mime()`.
 */
export interface MessageBody {
  /** Bytes after dot-unstuffing; grows until `complete`. */
  readonly size: number
  readonly complete: boolean
  readonly spooled: boolean
  readonly headers: HeaderEditor
  stream(opts?: BodyStreamOptions): ReadableStream<Uint8Array>
  /** Buffers the whole message (v3 `get_data`). Prefer `stream()`. */
  bytes(opts?: BodyStreamOptions, signal?: Cancellable): Promise<Uint8Array>
  /** Replaces the bytes after the header block; the header block and its edits stay (milter SMFIR_REPLBODY). */
  replaceBody(bytes: Uint8Array): void
}
