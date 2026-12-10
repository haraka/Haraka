/**
 * ENVELOPE (RFC 9051 §7.5.2) as structured data. Strings are the raw header text (encoded-words kept), as IMAP sends
 * them; the encoder only serialises.
 */
export interface EnvelopeAddress {
  readonly name: string | null
  readonly adl: string | null
  /** Group syntax: start-of-group has `host === null` and the group name here; end-of-group has both null. */
  readonly mailbox: string | null
  readonly host: string | null
}

export interface Envelope {
  readonly date: string | null
  readonly subject: string | null
  readonly from: readonly EnvelopeAddress[] | null
  readonly sender: readonly EnvelopeAddress[] | null
  readonly replyTo: readonly EnvelopeAddress[] | null
  readonly to: readonly EnvelopeAddress[] | null
  readonly cc: readonly EnvelopeAddress[] | null
  readonly bcc: readonly EnvelopeAddress[] | null
  readonly inReplyTo: string | null
  readonly messageId: string | null
}

export interface BodyExtension {
  readonly md5: string | null
  readonly disposition: { readonly type: string; readonly params: readonly (readonly [string, string])[] } | null
  readonly language: readonly string[] | null
  readonly location: string | null
}

/** BODYSTRUCTURE in IMAP order. `BODY` (non-extensible) is the same without `ext`. Param lists keep wire order. */
export type BodyStructure =
  | {
      readonly kind: 'single'
      readonly type: string
      readonly subtype: string
      readonly params: readonly (readonly [string, string])[]
      readonly id: string | null
      readonly description: string | null
      readonly encoding: string
      readonly size: number
      /** text/* and message/rfc822. */
      readonly lines: number | null
      /** message/rfc822 and message/global. */
      readonly message: { readonly envelope: Envelope; readonly body: BodyStructure } | null
      readonly ext: BodyExtension
    }
  | {
      readonly kind: 'multipart'
      readonly parts: readonly BodyStructure[]
      readonly subtype: string
      readonly ext: BodyExtension & { readonly params: readonly (readonly [string, string])[] }
    }

/** RFC 8621 §4.1.4 EmailBodyPart. */
export interface JmapBodyPart {
  readonly partId: string | null
  readonly blobId: string | null
  readonly size: number
  readonly headers: readonly { readonly name: string; readonly value: string }[]
  readonly name: string | null
  readonly type: string
  readonly charset: string | null
  readonly disposition: string | null
  readonly cid: string | null
  readonly language: readonly string[] | null
  readonly location: string | null
  readonly subParts: readonly JmapBodyPart[] | null
}
