import type { Modseq, Uid, UidValidity } from 'haraka/core'
import type { BodyStructure, Envelope } from '@haraka/message-index'
import type { ListReturnOption, Section, StatusItem } from './ast.ts'

/** RFC 9051 §7.1 and RFC 5530 response codes, plus those of every extension in scope. */
export type ResponseCode =
  | {
      readonly code:
        | 'ALERT'
        | 'PARSE'
        | 'READ-ONLY'
        | 'READ-WRITE'
        | 'TRYCREATE'
        | 'UIDNOTSTICKY'
        | 'NOMODSEQ'
        | 'CLOSED'
        | 'NOTSAVED'
        | 'COMPRESSIONACTIVE'
        | 'UIDREQUIRED'
        /** RFC 10022 UIDBATCHES: batch size under the server's minimum. */
        | 'TOOFEW'
    }
  | {
      readonly code:
        | 'UNAVAILABLE'
        | 'AUTHENTICATIONFAILED'
        | 'AUTHORIZATIONFAILED'
        | 'EXPIRED'
        | 'PRIVACYREQUIRED'
        | 'CONTACTADMIN'
        | 'NOPERM'
        | 'INUSE'
    }
  | {
      readonly code:
        | 'EXPUNGEISSUED'
        | 'CORRUPTION'
        | 'SERVERBUG'
        | 'CLIENTBUG'
        | 'CANNOT'
        | 'LIMIT'
        | 'OVERQUOTA'
        | 'ALREADYEXISTS'
        | 'NONEXISTENT'
        | 'HASCHILDREN'
        | 'TOOBIG'
    }
  | { readonly code: 'NOUPDATE'; readonly tag: string }
  | { readonly code: 'BADCHARSET'; readonly charsets: readonly string[] }
  | { readonly code: 'CAPABILITY'; readonly capabilities: readonly string[] }
  | { readonly code: 'PERMANENTFLAGS'; readonly flags: readonly string[] }
  | { readonly code: 'UIDNEXT'; readonly uid: Uid }
  | { readonly code: 'UIDVALIDITY'; readonly uidValidity: UidValidity }
  /** rev1 only. */
  | { readonly code: 'UNSEEN'; readonly seq: number }
  | { readonly code: 'APPENDUID'; readonly uidValidity: UidValidity; readonly uids: string }
  | { readonly code: 'COPYUID'; readonly uidValidity: UidValidity; readonly from: string; readonly to: string }
  | { readonly code: 'HIGHESTMODSEQ'; readonly modseq: Modseq }
  | { readonly code: 'MODIFIED'; readonly set: string }
  /** RFC 6858 §3: the UIDs whose FETCH data was a surrogate. */
  | { readonly code: 'DOWNGRADED'; readonly uids: string }
  | { readonly code: 'MAILBOXID'; readonly id: string }
  | {
      readonly code: 'METADATA'
      readonly problem: 'LONGENTRIES' | 'MAXSIZE' | 'TOOMANY' | 'NOPRIVATE'
      readonly value?: number
    }
  | { readonly code: 'NOTIFICATIONOVERFLOW' | 'BADEVENT' | 'UNKNOWN-CTE' | 'USEATTR' }
  /** RFC 4469 §5. */
  | { readonly code: 'BADURL'; readonly url: string }
  /** RFC 9738: the limit, and the UID where processing stopped. */
  | { readonly code: 'MESSAGELIMIT'; readonly limit: number; readonly uid: number | null }
  | { readonly code: 'URLMECH'; readonly mechanisms: readonly string[] }
  /** RFC 9585: progress of a long command. */
  | { readonly code: 'INPROGRESS'; readonly tag: string; readonly done: number | null; readonly total: number | null }
  | { readonly code: 'BADCOMPARATOR' }

export type FetchResponseItem =
  | { readonly item: 'UID'; readonly uid: Uid }
  | { readonly item: 'FLAGS'; readonly flags: readonly string[] }
  | { readonly item: 'INTERNALDATE'; readonly date: number }
  | { readonly item: 'SAVEDATE'; readonly date: number | null }
  | { readonly item: 'RFC822.SIZE'; readonly size: number }
  | { readonly item: 'ENVELOPE'; readonly envelope: Envelope }
  | { readonly item: 'BODYSTRUCTURE' | 'BODY'; readonly body: BodyStructure }
  | { readonly item: 'MODSEQ'; readonly modseq: Modseq }
  | { readonly item: 'EMAILID' | 'THREADID'; readonly id: string | null }
  | { readonly item: 'PREVIEW'; readonly text: string | null }
  /** Bytes stream from the blob store; the encoder writes a literal (or literal8 for BINARY) of `size` bytes. */
  | {
      readonly item: 'BODY[]' | 'BINARY[]' | 'RFC822' | 'RFC822.HEADER' | 'RFC822.TEXT'
      readonly section: Section | null
      readonly origin: number | null
      readonly size: number
      readonly data: ReadableStream<Uint8Array> | Uint8Array | null
    }
  | { readonly item: 'BINARY.SIZE'; readonly section: Section; readonly size: number }

export interface ListResponseData {
  readonly attributes: readonly string[]
  readonly delimiter: string | null
  readonly mailbox: string
  readonly childInfo?: readonly 'SUBSCRIBED'[]
  readonly oldName?: string
  readonly extra?: readonly ListReturnOption['option'][]
}

export interface EsearchData {
  readonly tag: string | null
  readonly uid: boolean
  readonly mailbox?: { readonly name: string; readonly uidValidity: UidValidity }
  readonly min?: number
  readonly max?: number
  readonly all?: string
  readonly count?: number
  readonly modseq?: Modseq
  readonly partial?: { readonly range: readonly [number, number]; readonly set: string }
  /** CONTEXT=SEARCH UPDATE: ADDTO / REMOVEFROM. */
  readonly addTo?: readonly { readonly position: number; readonly set: string }[]
  readonly removeFrom?: readonly { readonly position: number; readonly set: string }[]
}

export type ThreadResponseNode = { readonly uid: number | null; readonly children: readonly ThreadResponseNode[] }

/**
 * Typed responses in, bytes out (08 §4.3). No handler ever builds a response string. Mailbox names are UTF-8 here;
 * the encoder applies mUTF-7 or UTF-8 per session.
 */
export type Response =
  | {
      readonly type: 'tagged'
      readonly tag: string
      readonly status: 'OK' | 'NO' | 'BAD'
      readonly code?: ResponseCode
      readonly text: string
    }
  | {
      readonly type: 'status'
      readonly status: 'OK' | 'NO' | 'BAD' | 'PREAUTH' | 'BYE'
      readonly code?: ResponseCode
      readonly text: string
    }
  /** `+ <text or base64>`; for literals and AUTHENTICATE. */
  | { readonly type: 'continue'; readonly text: string }
  | { readonly type: 'CAPABILITY'; readonly capabilities: readonly string[] }
  | { readonly type: 'ENABLED'; readonly capabilities: readonly string[] }
  | { readonly type: 'FLAGS'; readonly flags: readonly string[] }
  | { readonly type: 'LIST' | 'LSUB'; readonly data: ListResponseData }
  /** MAILBOXID (RFC 8474) is the one string-valued item. */
  | {
      readonly type: 'STATUS'
      readonly mailbox: string
      readonly items: ReadonlyMap<StatusItem, number | bigint | string>
    }
  | { readonly type: 'EXISTS' | 'RECENT'; readonly count: number }
  | { readonly type: 'EXPUNGE'; readonly seq: number }
  | { readonly type: 'VANISHED'; readonly earlier: boolean; readonly uids: string }
  | { readonly type: 'FETCH'; readonly seq: number; readonly items: readonly FetchResponseItem[] }
  /** rev1 SEARCH and SORT; `modseq` per RFC 7162. */
  | { readonly type: 'SEARCH' | 'SORT'; readonly numbers: readonly number[]; readonly modseq?: Modseq }
  | { readonly type: 'ESEARCH'; readonly data: EsearchData }
  | { readonly type: 'THREAD'; readonly threads: readonly ThreadResponseNode[] }
  | {
      readonly type: 'NAMESPACE'
      readonly personal: readonly NamespaceDesc[] | null
      readonly other: readonly NamespaceDesc[] | null
      readonly shared: readonly NamespaceDesc[] | null
    }
  | { readonly type: 'ID'; readonly params: ReadonlyMap<string, string | null> | null }
  | {
      readonly type: 'QUOTA'
      readonly root: string
      readonly resources: readonly { readonly name: string; readonly usage: number; readonly limit: number }[]
    }
  | { readonly type: 'QUOTAROOT'; readonly mailbox: string; readonly roots: readonly string[] }
  | {
      readonly type: 'ACL'
      readonly mailbox: string
      readonly entries: readonly { readonly identifier: string; readonly rights: string }[]
    }
  | {
      readonly type: 'LISTRIGHTS'
      readonly mailbox: string
      readonly identifier: string
      readonly required: string
      readonly optional: readonly string[]
    }
  | { readonly type: 'MYRIGHTS'; readonly mailbox: string; readonly rights: string }
  | {
      readonly type: 'METADATA'
      readonly mailbox: string
      readonly entries: readonly { readonly name: string; readonly value: Uint8Array | null }[] | readonly string[]
    }
  | { readonly type: 'GENURLAUTH'; readonly urls: readonly string[] }
  | {
      readonly type: 'URLFETCH'
      readonly results: readonly (
        | { readonly url: string; readonly data: Uint8Array | null }
        | { readonly url: string; readonly data: ReadableStream<Uint8Array>; readonly size: number }
      )[]
    }
  | { readonly type: 'UIDBATCHES'; readonly tag: string; readonly batches: readonly (readonly [Uid, Uid])[] }
  | { readonly type: 'XAPPLEPUSHSERVICE'; readonly params: ReadonlyMap<string, string> }
  /** RFC 9698. */
  | { readonly type: 'JMAPACCESS'; readonly url: string }

export interface NamespaceDesc {
  readonly prefix: string
  readonly delimiter: string | null
}

export interface EncoderOptions {
  readonly utf8: boolean
  /** LITERAL+ / LITERAL- of the peer does not matter for server output; this caps quoted strings. */
  readonly maxQuoted: number
  readonly rev2: boolean
}

/** Pure; streams pass through as `write-stream` actions so large bodies keep backpressure. */
export interface Encoder {
  encode(response: Response, opts: EncoderOptions): readonly (Uint8Array | ReadableStream<Uint8Array>)[]
}
