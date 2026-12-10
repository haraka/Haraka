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

/** ESMTP MAIL/RCPT parameters. Keys upper-case; a keyword with no `=value` maps to `true`. */
export type EsmtpParams = Readonly<Record<string, string | true>>

/** RFC 3461 DSN parameters on one recipient. */
export interface RecipientDsn {
  readonly notify?: readonly ('NEVER' | 'SUCCESS' | 'FAILURE' | 'DELAY')[]
  readonly orcpt?: { readonly type: string; readonly address: string }
}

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
  /** The lane a `rcpt` accept put the recipient in; unset for a recipient without one. */
  readonly lane?: string
  /** The lane owner's token for this recipient (`Accept.key`). */
  readonly laneKey?: string
}

/** Envelope edits. Each records a change-log entry with the calling plugin and phase. */
export interface EnvelopeEditor {
  setMailFrom(address: Address, params?: EsmtpParams): void
  addRecipient(address: Address, params?: EsmtpParams): void
  replaceRecipient(index: number, address: Address): void
  removeRecipient(index: number): void
  /**
   * Moves recipient `index` to `lane` (a lane owner's name, `discard` or `outbound`) with `key` (none: no key), after
   * RCPT and before the queue step, as v3's `transaction.set_lane`. Returns why it can't, as `rcpt` checks an accept's
   * lane; the recipient then keeps its lane and key.
   */
  setLane(index: number, lane: string, key?: string): string | undefined
}
