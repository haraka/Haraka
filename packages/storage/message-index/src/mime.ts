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
  /**
   * The header was over the `MimeLimits` budget: the index kept only some fields, always the MIME ones (and an embedded
   * message's ENVELOPE ones). Absent otherwise, and in indexes built before the budget.
   */
  readonly headersTruncated?: true
}

/** The lazy MIME view the MTA DATA path gets (00 §3.2.3); same parser as the index. */
export interface MimeTree {
  readonly root: MimePart
  /** Decoded (transfer-encoding removed) body bytes of one part. */
  decoded(part: MimePart, signal?: AbortSignal): ReadableStream<Uint8Array>
  /** Raw bytes of a range. */
  raw(range: ByteRange, signal?: AbortSignal): ReadableStream<Uint8Array>
}

export interface MimeLimits {
  readonly maxDepth: number
  readonly maxParts: number
  /** Octets of one part's header that are read; the rest is dropped as `header-limit`. */
  readonly maxHeaderBytes: number
  /**
   * Header octets kept across the message, root first. A later part's header that does not fit keeps only the fields the
   * index reads (`headersTruncated`); the blob still holds all of it. Those fields count here too, and past this draw on
   * a reserve of the same size.
   */
  readonly maxHeaderTotal: number
  /** Fields kept per part, the fields the index reads first, and across the message (with the same reserve). */
  readonly maxFields: number
  readonly maxFieldsTotal: number
}
