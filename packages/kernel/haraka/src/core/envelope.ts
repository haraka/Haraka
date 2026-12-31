import type { EsmtpParams, RecipientDsn } from '@haraka/smtp/protocol'
import type { DomainName } from './ids.ts'

/** An email address in the envelope or in a header; the shape of `@haraka/email-address` `Address`. */
export interface Address {
  /**
   * `user@host`, or `''` for the null sender; a property, where the old address-rfc2821 had an `address()` method.
   * @v3 mail_from.address
   */
  readonly address: string
  /**
   * The local part.
   * @v3 mail_from.user
   */
  readonly user: string | null
  /**
   * The domain, lower-cased.
   * @v3 mail_from.host
   */
  readonly host: string | null
  /**
   * The bytes the client sent, without angle brackets.
   * @v3 mail_from.original
   */
  readonly original: string
  /**
   * True for the null sender `<>`.
   * @v3 mail_from.isNull
   */
  isNull(): boolean
  /**
   * `<user@host>` as it goes on the wire.
   * @v3 mail_from.format
   */
  format(): string
}

export type { EsmtpParams, RecipientDsn } from '@haraka/smtp/protocol'

export type RecipientStatus = 'pending' | 'accepted' | 'rejected' | 'tempfailed'

/**
 * One recipient of a transaction.
 * @v3 transaction.rcpt_to
 */
export interface Recipient {
  /**
   * The recipient address; v3 `rcpt_to[i]` was this Address itself.
   * @v3 transaction.rcpt_to[i]
   */
  readonly address: Address
  /**
   * The ESMTP parameters of RCPT TO; v3 passed them as `params[1]` of `hook_rcpt`.
   * @v3 params[1]
   */
  readonly params: EsmtpParams
  /** Where the recipient stands; `pending` until a `rcpt` hook decides. */
  readonly status: RecipientStatus
  /** Set when a plugin rewrote the address; the change log has the full history. */
  readonly original?: Address
  /** The RFC 3461 `NOTIFY` and `ORCPT` the client sent. */
  readonly dsn?: RecipientDsn
  /** The hosted recipient domain whose scope applies (00 §9.6), or null for a relay recipient. */
  readonly scopeDomain: DomainName | null
}

/** Envelope edits. Each records a change-log entry with the calling plugin and phase. */
export interface EnvelopeEditor {
  /**
   * Replaces the sender; v3 assigned `transaction.mail_from`.
   * @v3 transaction.mail_from
   */
  setMailFrom(address: Address, params?: EsmtpParams): void
  /**
   * Appends a recipient.
   * @v3 transaction.rcpt_to.push
   */
  addRecipient(address: Address, params?: EsmtpParams): void
  /**
   * Replaces the recipient at `index`; the change log keeps the old address.
   * @v3 transaction.rcpt_to.splice
   */
  replaceRecipient(index: number, address: Address): void
  /**
   * Removes the recipient at `index`.
   * @v3 transaction.rcpt_to.pop
   * @v3 transaction.rcpt_to.splice
   */
  removeRecipient(index: number): void
}
