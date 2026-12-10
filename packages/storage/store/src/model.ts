import type { BlobId, MailboxId, MessageId, Modseq, Rights, ThreadId, Uid, UidValidity } from '@haraka/core'
import type { BodyStructure, Envelope, MessageIndex, SortKeys, ThreadKeys } from '@haraka/message-index'

/** Inclusive UID range; `[n, n]` is one UID. */
export type UidRange = readonly [first: Uid, last: Uid]

/** Sorted, non-overlapping, non-adjacent ranges. The session resolves `*` and sequence numbers before calling the store. */
export interface UidSet {
  readonly ranges: readonly UidRange[]
}

/** System flags plus keywords. `\Recent` is never stored (RFC 9051 removed it; rev1 sessions report it as computed). */
export type SystemFlag = '\\Seen' | '\\Answered' | '\\Flagged' | '\\Deleted' | '\\Draft'
export type Flag = SystemFlag | (string & {})

export interface FlagChange {
  readonly op: 'add' | 'remove' | 'replace'
  readonly flags: readonly Flag[]
}

/** RFC 6154 plus `\Important` (RFC 8457). */
export type SpecialUse =
  | '\\All'
  | '\\Archive'
  | '\\Drafts'
  | '\\Flagged'
  | '\\Junk'
  | '\\Sent'
  | '\\Trash'
  | '\\Important'
  | '\\Snoozed'
  | '\\Scheduled'
  | '\\Memos'

export interface MailboxInfo {
  readonly id: MailboxId
  /** Full hierarchical name in UTF-8; the session encodes mUTF-7 for rev1 clients. */
  readonly name: string
  readonly delimiter: '/' | '.'
  readonly parent: MailboxId | null
  readonly specialUse: readonly SpecialUse[]
  readonly subscribed: boolean
  readonly uidValidity: UidValidity
  /** JMAP Mailbox sortOrder. */
  readonly sortOrder: number
  /** `\Noselect` placeholders that exist only as parents. */
  readonly selectable: boolean
  /** The modseq of the mailbox's last metadata change (name, subscription, special-use, ACL). */
  readonly modseq: Modseq
}

export interface MailboxStatus {
  readonly id: MailboxId
  readonly uidValidity: UidValidity
  readonly uidNext: Uid
  readonly highestModseq: Modseq
  readonly messages: number
  readonly unseen: number
  /** The lowest UID without `\Seen`; RFC 3501 SELECT reports its sequence number as `[UNSEEN n]`. */
  readonly firstUnseen: Uid | null
  /** STATUS=SIZE (RFC 8438). */
  readonly size: number
  /** STATUS DELETED (RFC 9051). */
  readonly deleted: number
  /** APPENDLIMIT (RFC 7889); null = server-wide limit. */
  readonly appendLimit: number | null
  /** Keywords in use, for FLAGS / PERMANENTFLAGS. */
  readonly keywords: readonly string[]
}

export type MetaField =
  | 'flags'
  | 'modseq'
  | 'internalDate'
  | 'saveDate'
  | 'size'
  | 'blob'
  | 'ids'
  | 'envelope'
  | 'bodyStructure'
  | 'preview'
  | 'sort'
  | 'thread'
  /** The full MessageIndex (section fetches need the MIME tree). */
  | 'index'

/** One message's metadata; fields not requested are absent. */
export interface MessageMeta {
  readonly uid: Uid
  readonly modseq?: Modseq
  readonly flags?: readonly Flag[]
  readonly internalDate?: number
  /** RFC 8514 SAVEDATE; null for messages stored before the server tracked it. */
  readonly saveDate?: number | null
  readonly size?: number
  readonly blob?: BlobId
  /** RFC 8474 EMAILID / THREADID. */
  readonly emailId?: MessageId
  readonly threadId?: ThreadId
  readonly envelope?: Envelope
  readonly bodyStructure?: BodyStructure
  readonly preview?: string | null
  readonly sort?: SortKeys
  readonly thread?: ThreadKeys
  readonly index?: MessageIndex
}

export interface QresyncParams {
  readonly uidValidity: UidValidity
  readonly modseq: Modseq
  readonly knownUids?: UidSet
  /** RFC 7162 sequence match data: known seq numbers and their UIDs. */
  readonly seqMatch?: { readonly seqs: readonly number[]; readonly uids: readonly Uid[] }
}

export type DateKey = 'internalDate' | 'sentDate' | 'saveDate'
export type TextField = 'subject' | 'from' | 'to' | 'cc' | 'bcc' | 'body' | 'text'

/**
 * The store-level query. IMAP SEARCH keys (after the session resolved sequence numbers, `$` and charsets) and JMAP
 * filters both compile to it. Text leaves go to the SearchIndex as candidates, then verify (08 §6.3).
 */
export type SearchQuery =
  | { readonly op: 'and' | 'or'; readonly of: readonly SearchQuery[] }
  | { readonly op: 'not'; readonly of: SearchQuery }
  | { readonly key: 'all' }
  | { readonly key: 'uid'; readonly set: UidSet }
  | { readonly key: 'flag'; readonly flag: Flag; readonly present: boolean }
  | { readonly key: 'size'; readonly larger?: number; readonly smaller?: number }
  /** Day granularity per RFC 9051 (`on`/`since`/`before` a date); `tzOffsetMinutes` is the server's. */
  | {
      readonly key: 'date'
      readonly field: DateKey
      readonly cmp: 'before' | 'on' | 'since'
      readonly day: string
      readonly tzOffsetMinutes: number
    }
  /** RFC 5032 WITHIN: seconds relative to now. */
  | { readonly key: 'age'; readonly cmp: 'older' | 'younger'; readonly seconds: number }
  | { readonly key: 'text'; readonly field: TextField; readonly value: string }
  /** `value: ''` matches presence of the field. */
  | { readonly key: 'header'; readonly name: string; readonly value: string }
  | {
      readonly key: 'modseq'
      readonly min: Modseq
      readonly entry?: { readonly name: string; readonly type: 'priv' | 'shared' | 'all' }
    }
  | { readonly key: 'emailId'; readonly id: MessageId }
  | { readonly key: 'threadId'; readonly id: ThreadId }
  /** JMAP only; requires `SearchIndex.capabilities().semantic`. */
  | { readonly key: 'semantic'; readonly text: string }

export type SortKeyName = keyof SortKeys

export interface SortKey {
  readonly key: SortKeyName
  readonly reverse: boolean
}

/** RFC 5256 thread: a node without uid is a dummy parent. */
export interface ThreadNode {
  readonly uid: Uid | null
  readonly children: readonly ThreadNode[]
}
export type ThreadTree = readonly ThreadNode[]
export type ThreadAlgorithm = 'ORDEREDSUBJECT' | 'REFERENCES'

/** RFC 4314 rights letters in canonical order, e.g. `lrswipkxtea` (`@haraka/core` rights.ts). */
export type { Rights }

export interface AclEntry {
  /**
   * A `Grantee`: a PrincipalId (individual or group) or `anyone`. Protocol layers translate to and from names
   * (`SharingService.resolveGrantee`/`granteeName`); there are no negative rights (docs/reference/sharing.md §1).
   */
  readonly identifier: string
  readonly rights: Rights
}

/** RFC 5464 entry: `/private/comment`, `/shared/vendor/...`. Null value = delete. */
export interface MetadataEntry {
  readonly name: string
  readonly value: Uint8Array | null
}

/** RFC 9208 resource usage, in the resource's unit (STORAGE in KiB on the wire; bytes here). */
export interface QuotaRoot {
  readonly name: string
  readonly resources: ReadonlyMap<
    'STORAGE' | 'MESSAGE' | 'MAILBOX' | 'ANNOTATION-STORAGE',
    { readonly usage: number; readonly limit: number | null }
  >
}

/**
 * A reference to stored bytes by IMAP coordinates, for CATENATE (RFC 4469) and URLAUTH/BURL (RFC 4467). The store
 * resolves it to a blob range without copying.
 */
export interface PartRef {
  readonly mailbox: MailboxId
  readonly uidValidity: UidValidity
  readonly uid: Uid
  /** IMAP section spec (`1.2`, `HEADER`, `1.MIME`, `TEXT`, ''). */
  readonly section: string
  readonly partial?: { readonly offset: number; readonly length: number }
}

export interface BlobRange {
  readonly blob: BlobId
  readonly start: number
  readonly end: number
  /** Transfer-decoded bytes (BINARY[]) instead of raw. */
  readonly decode?: boolean
  /** The range's Content-Transfer-Encoding, set by `resolvePart`; `decode` needs it. */
  readonly encoding?: string
}
