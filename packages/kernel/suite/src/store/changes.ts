import type { AccountId, MailboxId, MessageId, Modseq, PrincipalId, Uid } from 'haraka/core'
import type { AclEntry, Flag, SpecialUse, UidSet } from './model.ts'

/**
 * One entry of the per-account change log (08 §6.4), ordered by `modseq`. JMAP `state` is a position in this log.
 * Every entry is written in the same atomic commit as the change it describes. `principal` marks a change to one
 * sharee's per-user state (\Seen, subscription, `/private` metadata; docs/reference/sharing.md §4): only an account
 * opened for that principal (`AccountOpenOptions.perUser`) reads it.
 */
export type Change =
  | {
      readonly type: 'append'
      readonly modseq: Modseq
      readonly mailbox: MailboxId
      readonly uid: Uid
      readonly emailId: MessageId
      readonly flags: readonly Flag[]
      /** The delivery step stored it (`NewMessage.delivered`); absent for client appends, copies and moves. */
      readonly delivered?: true
    }
  | {
      readonly type: 'flags'
      readonly modseq: Modseq
      readonly mailbox: MailboxId
      readonly uids: UidSet
      readonly flags?: readonly Flag[]
      readonly principal?: PrincipalId
    }
  /**
   * The tombstone that QRESYNC `VANISHED (EARLIER)` reads. `emailIds` (one per UID, ascending UID order) lets JMAP name
   * the destroyed emails; entries written before it existed lack it.
   */
  | {
      readonly type: 'expunge'
      readonly modseq: Modseq
      readonly mailbox: MailboxId
      readonly uids: UidSet
      readonly emailIds?: readonly MessageId[]
    }
  | { readonly type: 'mailbox-create'; readonly modseq: Modseq; readonly mailbox: MailboxId; readonly name: string }
  | {
      readonly type: 'mailbox-rename'
      readonly modseq: Modseq
      readonly mailbox: MailboxId
      readonly from: string
      readonly to: string
    }
  /** `uids`/`emailIds`: the messages deleted with the mailbox, as in `expunge`. */
  | {
      readonly type: 'mailbox-delete'
      readonly modseq: Modseq
      readonly mailbox: MailboxId
      readonly uids?: UidSet
      readonly emailIds?: readonly MessageId[]
    }
  | {
      readonly type: 'mailbox-update'
      readonly modseq: Modseq
      readonly mailbox: MailboxId
      readonly subscribed?: boolean
      readonly specialUse?: readonly SpecialUse[]
      readonly sortOrder?: number
      readonly principal?: PrincipalId
    }
  | {
      readonly type: 'acl'
      readonly modseq: Modseq
      readonly mailbox: MailboxId
      readonly entry: AclEntry | { readonly identifier: string; readonly rights: null }
    }
  | {
      readonly type: 'metadata'
      readonly modseq: Modseq
      readonly mailbox: MailboxId | null
      readonly name: string
      readonly principal?: PrincipalId
    }

export type ChangeType = Change['type']

export type ChangesResult =
  | { readonly status: 'ok'; readonly changes: readonly Change[]; readonly highest: Modseq; readonly more: boolean }
  /** `since` is older than the oldest tombstone the driver holds: the caller must do a full resync (RFC 7162 allows it). */
  | { readonly status: 'expired'; readonly oldest: Modseq; readonly highest: Modseq }

/** Published by whoever committed (store process or protocol process), after the commit (08 §6.4). */
export interface ChangeBeacon {
  readonly account: AccountId
  readonly mailbox: MailboxId | null
  readonly modseq: Modseq
  readonly types: readonly ChangeType[]
}
