import type { Cancellable } from '@haraka/core'

/** Half-open `[start, end)` byte offsets into the message bytes exactly as stored. */
export interface ByteRange {
  readonly start: number
  readonly end: number
}

export interface ContentType {
  /** Lower-cased. */
  readonly type: string
  readonly subtype: string
  /** Names lower-cased; values RFC 2231-decoded. */
  readonly params: Readonly<Record<string, string>>
}

export type MimeParseProblem =
  | 'truncated'
  | 'missing-boundary'
  | 'bad-header'
  | 'bad-encoding'
  | 'depth-limit'
  | 'part-limit'
  | 'header-limit'

/**
 * One MIME part with byte ranges for its header and body, so `BODY[1.2.MIME]`, `BODY[2.HEADER]` and partial fetches
 * never reparse (08 §5). A part that failed parsing keeps its ranges and is served byte-exact.
 */
export interface MimePart {
  /** IMAP section number: `''` for the top-level message, `1`, `1.2`, ... */
  readonly section: string
  readonly header: ByteRange
  readonly body: ByteRange
  readonly contentType: ContentType
  /** Lower-cased; `7bit` when absent. */
  readonly transferEncoding: string
  readonly disposition: { readonly type: string; readonly params: Readonly<Record<string, string>> } | null
  readonly id: string | null
  readonly description: string | null
  readonly language: readonly string[] | null
  readonly location: string | null
  readonly md5: string | null
  /** Encoded body octets (BODYSTRUCTURE size). */
  readonly size: number
  /** For text/* and message/rfc822 (BODYSTRUCTURE lines). */
  readonly lines: number | null
  readonly children: readonly MimePart[]
  /** message/rfc822 and message/global: the embedded message's root part. */
  readonly message: MimePart | null
  readonly problems: readonly MimeParseProblem[]
}

/** The lazy MIME view the MTA DATA path gets (00 §3.2.3); same parser as the index. */
export interface MimeTree {
  readonly root: MimePart
  /** Decoded (transfer-encoding removed) body bytes of one part. */
  decoded(part: MimePart, signal?: Cancellable): ReadableStream<Uint8Array>
  /** Raw bytes of a range. */
  raw(range: ByteRange, signal?: Cancellable): ReadableStream<Uint8Array>
}

export interface MimeLimits {
  readonly maxDepth: number
  readonly maxParts: number
  readonly maxHeaderBytes: number
}
