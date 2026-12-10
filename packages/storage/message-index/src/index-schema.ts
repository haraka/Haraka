import type { BlobId, Cancellable, MessageBody } from '@haraka/core'
import type { BodyStructure, Envelope, JmapBodyPart } from './imap-shapes.ts'
import type { ByteRange, MimeLimits, MimePart, MimeTree } from './mime.ts'

/** RFC 4790 collations IMAP uses; sort and thread keys are precomputed with `i;unicode-casemap` (RFC 5051). */
export type Collation = 'i;unicode-casemap' | 'i;ascii-casemap' | 'i;octet'

/**
 * RFC 5256 §3 sort keys and RFC 5957 DISPLAYFROM/DISPLAYTO, precomputed at delivery. Strings are already casemapped,
 * so the store compares them as octets. Empty string where RFC 5256 says the key is empty.
 */
export interface SortKeys {
  /** INTERNALDATE, ms. */
  readonly arrival: number
  /** First Cc addr-mailbox. */
  readonly cc: string
  /** Date: header in ms, or INTERNALDATE when missing or unparsable (RFC 5256 §3). */
  readonly date: number
  readonly from: string
  readonly size: number
  /** RFC 5256 §2.1 base subject. */
  readonly subject: string
  readonly to: string
  /** RFC 5957: display-name if present, else addr-spec. */
  readonly displayFrom: string
  readonly displayTo: string
}

/** RFC 5256 THREAD=ORDEREDSUBJECT and THREAD=REFERENCES inputs. */
export interface ThreadKeys {
  /** Normalised `<id>`; null when missing (REFERENCES then treats the message as unique). */
  readonly messageId: string | null
  readonly inReplyTo: string | null
  readonly references: readonly string[]
  readonly baseSubject: string
  /** The subject had a reply/forward marker before base-subject extraction. */
  readonly isReply: boolean
  /** Sent date as in SortKeys.date. */
  readonly date: number
}

/** Decoded text for the SearchIndex (08 §6.3) and the verify step. Capped; `truncated` says when. */
export interface IndexedText {
  readonly subject: string
  readonly from: string
  readonly to: string
  readonly cc: string
  readonly bcc: string
  /** Every header field, decoded, for HEADER <name> <string> verification. */
  readonly headers: readonly { readonly name: string; readonly value: string }[]
  readonly body: string
  readonly attachmentNames: readonly string[]
  readonly languages: readonly string[]
  readonly truncated: boolean
}

/** The schema version is stored with every index; the store migrates or rebuilds older ones from the blob. */
export const MESSAGE_INDEX_VERSION = 1

/** Built once at delivery or APPEND while the bytes stream to the blob store (08 §5). Stored with the message. */
export interface MessageIndex {
  readonly version: number
  readonly blob: BlobId
  /** RFC822.SIZE: octets as stored. */
  readonly size: number
  readonly header: ByteRange
  readonly root: MimePart
  readonly envelope: Envelope
  readonly bodyStructure: BodyStructure
  readonly jmap: {
    readonly bodyStructure: JmapBodyPart
    readonly textBody: readonly string[]
    readonly htmlBody: readonly string[]
    readonly attachments: readonly string[]
  }
  /** RFC 8970 PREVIEW, ≤ 256 characters; null when none could be made. */
  readonly preview: string | null
  readonly hasAttachment: boolean
  readonly charsets: readonly string[]
  readonly sort: SortKeys
  readonly thread: ThreadKeys
  readonly text: IndexedText
  /** Any part that failed parsing; the message is still served byte-exact. */
  readonly damaged: boolean
}

export interface IndexMeta {
  readonly blob: BlobId
  readonly internalDate: number
}

/** Streaming: push chunks as they go to the blob writer, then `end`. Never buffers the whole message. */
export interface IndexBuilder {
  push(chunk: Uint8Array): void
  end(meta: IndexMeta): MessageIndex
}

export interface MessageIndexer {
  builder(limits?: Partial<MimeLimits>): IndexBuilder
  /** The MTA's lazy MIME over a body already in RAM/spool. */
  tree(
    read: (range: ByteRange, signal?: Cancellable) => ReadableStream<Uint8Array>,
    size: number,
    signal?: Cancellable,
  ): Promise<MimeTree>
}

/** The MTA's message body with lazy MIME (00 §3.2.3); `haraka` passes it as the SMTP transaction's body type. */
export interface MimeBody extends MessageBody {
  /** Parses MIME on first call; later calls return the same tree. */
  mime(signal?: Cancellable): Promise<MimeTree>
}

/** What a check can declare in `needs` once MIME is available. */
export interface MimeNeeds {
  mime: MimeTree
}
