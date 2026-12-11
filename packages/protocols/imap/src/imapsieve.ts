import { type AccountId, type Cancellable, createServiceRef, type Uid } from 'haraka/core'
import type { AccountStore, MailboxInfo } from 'haraka-suite/store'

export type ImapSieveCause = 'APPEND' | 'COPY' | 'FLAG'

export interface ImapSieveEvent {
  readonly account: AccountId
  readonly user: string
  readonly email: string | null
  readonly mailbox: MailboxInfo
  readonly uids: readonly Uid[]
  readonly cause: ImapSieveCause
  readonly changedFlags?: readonly string[]
  /** Per-UID changed flags when a multi-message STORE changes different flags per message (RFC 6785 §4.1). */
  readonly changedFlagsByUid?: ReadonlyMap<Uid, readonly string[]>
  /** False when the IMAP actor is a sharee operating on another account's mailbox. */
  readonly isOwner?: boolean
  /** Actor-scoped store view (`MailView`); required when `!isOwner` so scripts never exceed the actor's ACLs. */
  readonly store?: AccountStore
}

/** Per-message effects in the triggering mailbox, for accurate APPENDUID/COPYUID responses (RFC 6785 §4.1). */
export interface ImapSieveOutcome {
  /** Triggering UID → new UID when `editheader`/`replace`/`enclose` replaced the message in place. */
  readonly replaced: ReadonlyMap<Uid, Uid>
  /** Triggering UIDs removed from the triggering mailbox (`discard` or `fileinto` without `keep`). */
  readonly expunged: ReadonlySet<Uid>
}

/** RFC 6785 IMAP Sieve runner invoked after IMAP APPEND, COPY, MOVE, REPLACE, and STORE commits. */
export interface ImapSieveRunner {
  handle(event: ImapSieveEvent, signal?: Cancellable): Promise<ImapSieveOutcome | void>
}

export const imapSieveRef = createServiceRef<ImapSieveRunner>('imapsieve')
