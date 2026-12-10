import type { Modseq, UidValidity } from '@haraka/core'
import type { ResponseCode } from './responses.ts'

/**
 * The full command AST, every tier (08 §2): Must, Should and Later. Later-tier commands are typed now so adding them
 * is an addition, not a redesign. Each node carries the client tag; tags repeat and are client-chosen, so they are a
 * log field, never an id.
 */

export type SeqNumber = number | '*'
export type SequenceRange = readonly [SeqNumber, SeqNumber]

/** `$` is the RFC 5182 SEARCHRES saved result. Ranges are as sent; the session resolves them against its view. */
export type SequenceSet =
  | { readonly type: 'set'; readonly ranges: readonly SequenceRange[] }
  | { readonly type: 'saved' }

/** Decoded mailbox name: mUTF-7 decoded, or UTF-8 under UTF8=ACCEPT. `INBOX` is case-normalised by the parser. */
export interface MailboxName {
  readonly name: string
  /** As sent, for error replies. */
  readonly raw: Uint8Array
}

export type LiteralData =
  | { readonly kind: 'buffered'; readonly bytes: Uint8Array; readonly binary: boolean }
  /** APPEND above the streaming threshold: the session pipes it to the blob writer. */
  | {
      readonly kind: 'streamed'
      readonly size: number
      readonly binary: boolean
      readonly stream: ReadableStream<Uint8Array>
    }

export interface Section {
  /** Part numbers, empty for the whole message. */
  readonly part: readonly number[]
  readonly text?: 'HEADER' | 'HEADER.FIELDS' | 'HEADER.FIELDS.NOT' | 'TEXT' | 'MIME'
  readonly fields?: readonly string[]
}

export interface PartialRange {
  readonly offset: number
  readonly length: number
}

export type FetchItem =
  | {
      readonly item:
        | 'UID'
        | 'FLAGS'
        | 'INTERNALDATE'
        | 'RFC822.SIZE'
        | 'ENVELOPE'
        | 'BODYSTRUCTURE'
        | 'BODY'
        | 'MODSEQ'
        | 'EMAILID'
        | 'THREADID'
        | 'SAVEDATE'
    }
  | { readonly item: 'RFC822' | 'RFC822.HEADER' | 'RFC822.TEXT' }
  | { readonly item: 'BODY[]'; readonly section: Section; readonly peek: boolean; readonly partial?: PartialRange }
  /** RFC 3516. */
  | { readonly item: 'BINARY[]'; readonly section: Section; readonly peek: boolean; readonly partial?: PartialRange }
  | { readonly item: 'BINARY.SIZE'; readonly section: Section }
  /** RFC 8970; `lazy` = PREVIEW (LAZY). */
  | { readonly item: 'PREVIEW'; readonly lazy: boolean }

export interface FetchModifiers {
  /** RFC 7162. */
  readonly changedSince?: Modseq
  /** RFC 7162 QRESYNC, with UID FETCH only. */
  readonly vanished?: boolean
  /** RFC 9394; negative ranges count from the end. */
  readonly partial?: readonly [number, number]
}

export type SearchDateKey =
  | 'BEFORE'
  | 'ON'
  | 'SINCE'
  | 'SENTBEFORE'
  | 'SENTON'
  | 'SENTSINCE'
  | 'SAVEDBEFORE'
  | 'SAVEDON'
  | 'SAVEDSINCE'

/** IMAP SEARCH keys (RFC 9051 §6.4.4 plus extensions). The session compiles them to the store's SearchQuery. */
export type SearchKey =
  | { readonly key: 'AND'; readonly of: readonly SearchKey[] }
  | { readonly key: 'OR'; readonly of: readonly [SearchKey, SearchKey] }
  | { readonly key: 'NOT'; readonly of: SearchKey }
  | { readonly key: 'ALL' }
  | { readonly key: 'SEQ'; readonly set: SequenceSet }
  | { readonly key: 'UID'; readonly set: SequenceSet }
  | {
      readonly key:
        | 'ANSWERED'
        | 'DELETED'
        | 'DRAFT'
        | 'FLAGGED'
        | 'SEEN'
        | 'UNANSWERED'
        | 'UNDELETED'
        | 'UNDRAFT'
        | 'UNFLAGGED'
        | 'UNSEEN'
    }
  /** rev1 only. */
  | { readonly key: 'NEW' | 'OLD' | 'RECENT' }
  | { readonly key: 'KEYWORD' | 'UNKEYWORD'; readonly flag: string }
  | { readonly key: 'BCC' | 'BODY' | 'CC' | 'FROM' | 'SUBJECT' | 'TEXT' | 'TO'; readonly value: string }
  | { readonly key: 'HEADER'; readonly name: string; readonly value: string }
  | { readonly key: SearchDateKey; readonly date: string }
  | { readonly key: 'LARGER' | 'SMALLER'; readonly size: number }
  /** RFC 5032 WITHIN. */
  | { readonly key: 'OLDER' | 'YOUNGER'; readonly seconds: number }
  /** RFC 7162. */
  | {
      readonly key: 'MODSEQ'
      readonly modseq: Modseq
      readonly entry?: { readonly name: string; readonly type: 'priv' | 'shared' | 'all' }
    }
  /** RFC 8474. */
  | { readonly key: 'EMAILID' | 'THREADID'; readonly id: string }
  /** RFC 8514: SAVEDATESUPPORTED. */
  | { readonly key: 'SAVEDATESUPPORTED' }
  /** RFC 5466 FILTER. */
  | { readonly key: 'FILTER'; readonly name: string }

export type SearchReturnOption =
  | { readonly option: 'MIN' | 'MAX' | 'ALL' | 'COUNT' | 'SAVE' }
  /** RFC 9394. Negative ranges count from the end. */
  | { readonly option: 'PARTIAL'; readonly range: readonly [number, number] }
  /** RFC 5267 CONTEXT=SEARCH. */
  | { readonly option: 'CONTEXT' | 'UPDATE' }

/** RFC 7377 MULTISEARCH source options. */
export interface SearchSource {
  readonly filter:
    | 'selected'
    | 'selected-delayed'
    | 'inboxes'
    | 'personal'
    | 'subscribed'
    | 'subtree'
    | 'subtree-one'
    | 'mailboxes'
  readonly mailboxes?: readonly MailboxName[]
}

export type SortCriterion = {
  readonly key: 'ARRIVAL' | 'CC' | 'DATE' | 'FROM' | 'SIZE' | 'SUBJECT' | 'TO' | 'DISPLAYFROM' | 'DISPLAYTO'
  readonly reverse: boolean
}

export type ListSelectOption = 'SUBSCRIBED' | 'REMOTE' | 'RECURSIVEMATCH' | 'SPECIAL-USE'
export type ListReturnOption =
  | { readonly option: 'SUBSCRIBED' | 'CHILDREN' | 'SPECIAL-USE' | 'MYRIGHTS' }
  | { readonly option: 'STATUS'; readonly items: readonly StatusItem[] }
  /** RFC 9590 LIST-METADATA. */
  | {
      readonly option: 'METADATA'
      readonly entries: readonly string[]
      readonly maxSize?: number
      readonly depth?: 0 | 1 | 'infinity'
    }

export type StatusItem =
  | 'MESSAGES'
  | 'UIDNEXT'
  | 'UIDVALIDITY'
  | 'UNSEEN'
  | 'DELETED'
  | 'SIZE'
  | 'HIGHESTMODSEQ'
  | 'APPENDLIMIT'
  | 'MAILBOXID'
  | 'RECENT'
  /** RFC 9208, with QUOTA=RES-STORAGE. */
  | 'DELETED-STORAGE'

export interface CatenatePart {
  readonly kind: 'URL' | 'TEXT'
  readonly url?: string
  readonly text?: LiteralData
}

export interface AppendMessage {
  readonly flags: readonly string[]
  readonly internalDate: string | null
  /** RFC 4469 CATENATE gives parts; otherwise one literal. UTF8 (RFC 9755) marks a `UTF8 (~{n})` literal. */
  readonly data:
    | { readonly type: 'literal'; readonly literal: LiteralData; readonly utf8: boolean }
    | { readonly type: 'catenate'; readonly parts: readonly CatenatePart[] }
}

export interface SelectParams {
  readonly condstore: boolean
  readonly qresync?: {
    readonly uidValidity: UidValidity
    readonly modseq: Modseq
    readonly knownUids?: SequenceSet
    readonly seqMatch?: { readonly seqs: SequenceSet; readonly uids: SequenceSet }
  }
}

/** RFC 5465 NOTIFY. */
export interface NotifySpec {
  readonly status: boolean
  readonly groups: readonly {
    readonly mailboxes: SearchSource | { readonly filter: 'selected' | 'selected-delayed' }
    readonly events:
      | readonly (
          | 'MessageNew'
          | 'MessageExpunge'
          | 'FlagChange'
          | 'AnnotationChange'
          | 'MailboxName'
          | 'SubscriptionChange'
          | 'MailboxMetadataChange'
          | 'ServerMetadataChange'
        )[]
      | 'NONE'
    readonly fetch?: readonly FetchItem[]
  }[]
}

type Tagged<T> = { readonly tag: string } & T

export type Command = Tagged<
  // any state
  | { readonly name: 'CAPABILITY' | 'NOOP' | 'LOGOUT' }
  | { readonly name: 'ID'; readonly params: ReadonlyMap<string, string | null> | null }
  // not authenticated
  | { readonly name: 'STARTTLS' }
  /** `initialResponse` base64 (SASL-IR); `=` = empty. */
  | { readonly name: 'AUTHENTICATE'; readonly mechanism: string; readonly initialResponse: string | null }
  | { readonly name: 'LOGIN'; readonly username: string; readonly password: string }
  // authenticated
  | { readonly name: 'ENABLE'; readonly capabilities: readonly string[] }
  | { readonly name: 'SELECT' | 'EXAMINE'; readonly mailbox: MailboxName; readonly params: SelectParams }
  | { readonly name: 'CREATE'; readonly mailbox: MailboxName; readonly use: readonly string[] }
  | { readonly name: 'DELETE' | 'SUBSCRIBE' | 'UNSUBSCRIBE'; readonly mailbox: MailboxName }
  | { readonly name: 'RENAME'; readonly from: MailboxName; readonly to: MailboxName }
  | {
      readonly name: 'LIST'
      readonly select: readonly ListSelectOption[]
      readonly reference: MailboxName
      readonly patterns: readonly MailboxName[]
      readonly return: readonly ListReturnOption[]
    }
  | { readonly name: 'LSUB'; readonly reference: MailboxName; readonly pattern: MailboxName }
  | { readonly name: 'NAMESPACE' }
  | { readonly name: 'STATUS'; readonly mailbox: MailboxName; readonly items: readonly StatusItem[] }
  /** Several messages = MULTIAPPEND (RFC 3502), one atomic commit. */
  | { readonly name: 'APPEND'; readonly mailbox: MailboxName; readonly messages: readonly AppendMessage[] }
  | { readonly name: 'IDLE' }
  | { readonly name: 'COMPRESS'; readonly mechanism: 'DEFLATE' }
  | { readonly name: 'GETQUOTA'; readonly root: string }
  | { readonly name: 'GETQUOTAROOT'; readonly mailbox: MailboxName }
  | { readonly name: 'SETQUOTA'; readonly root: string; readonly limits: ReadonlyMap<string, number> }
  | { readonly name: 'GETACL' | 'MYRIGHTS'; readonly mailbox: MailboxName }
  | { readonly name: 'SETACL'; readonly mailbox: MailboxName; readonly identifier: string; readonly rights: string }
  | { readonly name: 'DELETEACL'; readonly mailbox: MailboxName; readonly identifier: string }
  | { readonly name: 'LISTRIGHTS'; readonly mailbox: MailboxName; readonly identifier: string }
  | {
      readonly name: 'GETMETADATA'
      readonly mailbox: MailboxName | null
      readonly entries: readonly string[]
      readonly options: { readonly maxSize?: number; readonly depth?: 0 | 1 | 'infinity' }
    }
  | {
      readonly name: 'SETMETADATA'
      readonly mailbox: MailboxName | null
      readonly entries: readonly { readonly name: string; readonly value: Uint8Array | null }[]
    }
  | { readonly name: 'NOTIFY'; readonly spec: NotifySpec | 'NONE' }
  /** RFC 4467 URLAUTH. */
  | { readonly name: 'RESETKEY'; readonly mailbox: MailboxName | null; readonly mechanisms: readonly string[] }
  | { readonly name: 'GENURLAUTH'; readonly urls: readonly { readonly url: string; readonly mechanism: string }[] }
  | { readonly name: 'URLFETCH'; readonly urls: readonly string[] }
  /** RFC 7377 MULTISEARCH. */
  | {
      readonly name: 'ESEARCH'
      /** RFC 7377 `IN (...)`: one or more source filters; `selected` when absent. */
      readonly sources: readonly SearchSource[]
      readonly return: readonly SearchReturnOption[]
      readonly charset: string | null
      readonly keys: SearchKey
    }
  /** Blocked on an Apple-issued certificate (08 §2); typed so the session can reply BAD cleanly until then. */
  | { readonly name: 'XAPPLEPUSHSERVICE'; readonly params: ReadonlyMap<string, string | readonly string[]> }
  // selected
  | { readonly name: 'CHECK' | 'CLOSE' | 'UNSELECT' }
  /** `uids` set = UID EXPUNGE (UIDPLUS). */
  | { readonly name: 'EXPUNGE'; readonly uids: SequenceSet | null }
  | {
      readonly name: 'SEARCH'
      readonly uid: boolean
      readonly charset: string | null
      readonly return: readonly SearchReturnOption[] | null
      readonly keys: SearchKey
    }
  | {
      readonly name: 'FETCH'
      readonly uid: boolean
      readonly set: SequenceSet
      readonly items: readonly FetchItem[]
      readonly modifiers: FetchModifiers
    }
  | {
      readonly name: 'STORE'
      readonly uid: boolean
      readonly set: SequenceSet
      readonly op: '+' | '-' | ''
      readonly silent: boolean
      readonly flags: readonly string[]
      readonly unchangedSince?: Modseq
    }
  | { readonly name: 'COPY' | 'MOVE'; readonly uid: boolean; readonly set: SequenceSet; readonly mailbox: MailboxName }
  | {
      readonly name: 'SORT'
      readonly uid: boolean
      readonly criteria: readonly SortCriterion[]
      readonly charset: string
      readonly return: readonly SearchReturnOption[] | null
      readonly keys: SearchKey
    }
  | {
      readonly name: 'THREAD'
      readonly uid: boolean
      readonly algorithm: 'ORDEREDSUBJECT' | 'REFERENCES' | (string & {})
      readonly charset: string
      readonly keys: SearchKey
    }
  /** RFC 8508. */
  | {
      readonly name: 'REPLACE'
      readonly uid: boolean
      readonly target: SeqNumber
      readonly mailbox: MailboxName
      readonly message: AppendMessage
    }
  /** RFC 9698 JMAPACCESS. */
  | { readonly name: 'GETJMAPACCESS' }
  /** RFC 5267 CONTEXT=SEARCH: stop the UPDATE of the searches with these tags. */
  | { readonly name: 'CANCELUPDATE'; readonly tags: readonly string[] }
  /** RFC 10022 UIDBATCHES. */
  | { readonly name: 'UIDBATCHES'; readonly size: number; readonly range?: readonly [number, number] }
  /** Registered by an extension module or a plugin; reaches the `imap_command` hook. */
  | { readonly name: 'X-UNKNOWN'; readonly verb: string; readonly args: readonly Uint8Array[] }
>

export type CommandName = Command['name']

/** A command the parser could not build: the session replies `<tag> BAD` (or untagged BAD when the tag was unreadable). */
export interface ParseError {
  readonly tag: string | null
  readonly reason: string
  /** The session must also drain this many literal bytes. */
  readonly pendingLiteral?: number
  /** Sent with the BAD, e.g. `UIDREQUIRED` (RFC 9586). */
  readonly code?: ResponseCode
}

/** UIDONLY (RFC 9586) changes what the session may emit; the parser rejects sequence-number forms after ENABLE UIDONLY. */
export interface ParserState {
  readonly utf8Accept: boolean
  readonly uidOnly: boolean
  readonly enabled: ReadonlySet<string>
  readonly state: 'not-authenticated' | 'authenticated' | 'selected' | 'logout'
}

/** One module per extension registers its grammar (08 §4.2). */
export interface GrammarModule {
  readonly capability: string
  readonly commands?: readonly CommandName[]
  readonly fetchItems?: readonly FetchItem['item'][]
  readonly searchKeys?: readonly SearchKey['key'][]
  readonly statusItems?: readonly StatusItem[]
}

export interface CommandFrame {
  readonly lines: readonly Uint8Array[]
  readonly literals: readonly LiteralData[]
}

export interface Parser {
  parse(frame: CommandFrame, state: ParserState): Command | ParseError
}
