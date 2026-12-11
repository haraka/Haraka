import type { EsmtpParams, RecipientDsn } from '@haraka/smtp/protocol'
import type { DomainName } from './ids.ts'

/**
 * The structural shape of `@haraka/email-address` `Address` (the modern shape, 02 §4.8). Core depends on the shape,
 * not the class, so the legacy rfc2821 shape (`address()` as a method) stays a legacy-package concern.
 */
export interface Address {
  /** `user@host`, or `''` for the null sender. */
  readonly address: string
  readonly user: string | null
  readonly host: string | null
  /** The bytes the client sent, without angle brackets. */
  readonly original: string
  isNull(): boolean
  /** `<user@host>` as it goes on the wire. */
  format(): string
}

export type { EsmtpParams, RecipientDsn } from '@haraka/smtp/protocol'

export type RecipientStatus = 'pending' | 'accepted' | 'rejected' | 'tempfailed'

export interface Recipient {
  readonly address: Address
  readonly params: EsmtpParams
  readonly status: RecipientStatus
  /** Set when a plugin rewrote the address; the change log has the full history. */
  readonly original?: Address
  readonly dsn?: RecipientDsn
  /** The hosted recipient domain whose scope applies (00 §9.6), or null for a relay recipient. */
  readonly scopeDomain: DomainName | null
}

/** Envelope edits. Each records a change-log entry with the calling plugin and phase. */
export interface EnvelopeEditor {
  setMailFrom(address: Address, params?: EsmtpParams): void
  addRecipient(address: Address, params?: EsmtpParams): void
  replaceRecipient(index: number, address: Address): void
  removeRecipient(index: number): void
}
