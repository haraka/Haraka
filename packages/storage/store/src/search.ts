import type { AccountId, Cancellable, MailboxId, MessageId, Modseq, Uid } from '@haraka/core'
import type { IndexedText } from '@haraka/message-index'
import type { TextField, UidSet } from './model.ts'

export interface TextTerm {
  readonly field: TextField | 'header'
  /** For `header`. */
  readonly header?: string
  readonly value: string
}

export interface TextQuery {
  readonly op: 'and' | 'or'
  readonly terms: readonly TextTerm[]
  /** Optional semantic query (JMAP, webmail); IMAP never sets it. */
  readonly semantic?: { readonly text: string; readonly k: number }
}

export interface SearchCapabilities {
  /**
   * True: for a term the index narrows (`narrows`) that is not a `header` term, candidates are exactly the messages
   * whose folded field contains the folded value (`foldText`), so the planner skips reading their stored text.
   */
  readonly substring: boolean
  readonly ranking: boolean
  readonly semantic: boolean
  readonly languages: readonly string[]
}

export interface RankedHit {
  readonly id: MessageId
  readonly score: number
}

/** Where a message is, read from the account's change log in order. */
export type Placement =
  | { readonly op: 'add'; readonly mailbox: MailboxId; readonly uid: Uid; readonly id: MessageId }
  | { readonly op: 'remove'; readonly mailbox: MailboxId; readonly uids: UidSet }
  | { readonly op: 'drop'; readonly mailbox: MailboxId }

/**
 * One step of the index along the change log: the text of messages placed in it, the placements, and the new
 * watermark. Applied atomically, and only when `since` is the index's current watermark, so two indexers racing on
 * one account apply each step once and in order. Placements apply in order, then docs; afterwards the index holds
 * text exactly for the ids that have a place (an add without its doc, for a message expunged before the indexer
 * read it, holds none and never matches).
 */
export interface IndexBatch {
  readonly since: Modseq
  readonly through: Modseq
  /** An id the index already holds keeps its text (copies and moves share the EMAILID and the bytes). */
  readonly docs: readonly { readonly id: MessageId; readonly text: IndexedText }[]
  readonly placements: readonly Placement[]
}

export interface Located {
  readonly mailbox: MailboxId
  readonly uid: Uid
}

/**
 * The search index (08 §6.3). It returns a superset of the matches (candidates); `AccountStore.search` verifies each
 * candidate against the stored text, and also scans every message above `watermark`, so index lag never causes a miss.
 * A message is indexed by EMAILID; its places come from the change log, so an expunged message leaves the index
 * with its last place.
 */
export interface SearchIndex {
  readonly name: string
  capabilities(): SearchCapabilities
  /** Whether candidates for this term are narrower than every message; the planner sends only such terms. */
  narrows(term: TextTerm): boolean
  /** Returns the watermark after the call: `batch.through` when applied, else the current one. */
  apply(account: AccountId, batch: IndexBatch, signal?: Cancellable): Promise<Modseq>
  /** Paged, ascending by mailbox then UID; `mailbox` null = all mailboxes of the account (JMAP, MULTISEARCH). */
  candidates(
    account: AccountId,
    mailbox: MailboxId | null,
    q: TextQuery,
    signal?: Cancellable,
  ): AsyncIterable<readonly Located[]>
  /** JMAP `Email/query` with text: engine ranking, no IMAP verify. Present when `capabilities().ranking`. */
  ranked?(
    account: AccountId,
    mailbox: MailboxId | null,
    q: TextQuery,
    limit: number,
    signal?: Cancellable,
  ): Promise<readonly RankedHit[]>
  /** The change-log position the index has applied: every change at or below it is in the index. */
  watermark(account: AccountId, signal?: Cancellable): Promise<Modseq>
  /** Drops one account's index and sets its watermark to 0 (a rebuild, or account deletion). */
  reset(account: AccountId, signal?: Cancellable): Promise<void>
  close(): Promise<void>
}
