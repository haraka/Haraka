import type {
  AccountId,
  AuthIdentity,
  BaseCtx,
  CommandId,
  ContextKind,
  DecideSpec,
  ListenerInfo,
  ObserveSpec,
  ResolvedScope,
  SessionId,
  TlsInfo,
  TraceId,
  TransformSpec,
  Uid,
  Modseq,
  MailboxId,
} from 'haraka/core'
import type { AccountStore, MailboxInfo } from '#store'
import type { Engine } from 'haraka/wire'
import type { Command, CommandName, ParseError } from './ast.ts'
import type { FramerError } from './framer.ts'
import type { Response } from './responses.ts'

export type ImapState = 'not-authenticated' | 'authenticated' | 'selected' | 'logout'

/** Every capability the server can advertise, all tiers (08 §2). */
export type ImapCapability =
  | 'IMAP4rev1'
  | 'IMAP4rev2'
  | 'STARTTLS'
  | 'LOGINDISABLED'
  | `AUTH=${string}`
  | 'SASL-IR'
  | 'ENABLE'
  | 'IDLE'
  | 'NAMESPACE'
  | 'UNSELECT'
  | 'UIDPLUS'
  | 'ESEARCH'
  | 'SEARCHRES'
  | 'LIST-EXTENDED'
  | 'LIST-STATUS'
  | 'MOVE'
  | 'LITERAL+'
  | 'LITERAL-'
  | 'BINARY'
  | 'SPECIAL-USE'
  | 'STATUS=SIZE'
  | 'ID'
  | 'CHILDREN'
  | 'CREATE-SPECIAL-USE'
  | 'UTF8=ACCEPT'
  | `APPENDLIMIT=${number}`
  | 'CONDSTORE'
  | 'QRESYNC'
  | 'COMPRESS=DEFLATE'
  | 'QUOTA'
  | 'QUOTA=RES-STORAGE'
  | 'QUOTA=RES-MESSAGE'
  | 'QUOTASET'
  | 'SORT'
  | 'SORT=DISPLAY'
  | 'THREAD=ORDEREDSUBJECT'
  | 'THREAD=REFERENCES'
  | 'ESORT'
  | 'CONTEXT=SEARCH'
  | 'CONTEXT=SORT'
  | 'PARTIAL'
  | 'PREVIEW'
  | 'ACL'
  | `RIGHTS=${string}`
  | 'METADATA'
  | 'METADATA-SERVER'
  | 'LIST-METADATA'
  | `IMAPSIEVE=${string}`
  | 'OBJECTID'
  | 'MULTIAPPEND'
  | 'WITHIN'
  | 'SAVEDATE'
  | 'JMAPACCESS'
  | 'REPLACE'
  | 'NOTIFY'
  | 'CATENATE'
  | 'URLAUTH'
  | 'URLAUTH=BINARY'
  | 'MULTISEARCH'
  | 'UIDONLY'
  | 'UIDBATCHES'
  | `MESSAGELIMIT=${number}`
  | 'INPROGRESS'
  | 'XAPPLEPUSHSERVICE'

/** What the engine emits to the session layer. */
export type ImapEngineEvent =
  | { readonly type: 'command'; readonly command: Command; readonly id: CommandId }
  | { readonly type: 'parse-error'; readonly error: ParseError }
  /** The session must answer with `accept-literal` or `reject-literal` before more input is parsed. */
  | {
      readonly type: 'literal-announced'
      readonly tag: string | null
      readonly command: CommandName | null
      readonly size: number
      readonly sync: boolean
      readonly binary: boolean
      /** Above the streaming threshold: the bytes arrive as `literal-chunk` events, not inside the command. */
      readonly streamed: boolean
    }
  /**
   * A piece of an accepted streamed literal (APPEND above the threshold), in order, before its `command` event. The
   * engine reads no further until `literal-ack`, so a slow blob writer holds the socket (backpressure).
   */
  | { readonly type: 'literal-chunk'; readonly bytes: Uint8Array; readonly final: boolean }
  | { readonly type: 'idle-done' }
  | { readonly type: 'auth-line'; readonly response: string }
  | { readonly type: 'limit'; readonly error: FramerError; readonly tag: string | null }
  /** STARTTLS completed. */
  | { readonly type: 'tls'; readonly tls: TlsInfo }
  | { readonly type: 'closed'; readonly error?: Error }

/**
 * The engine parses the next command only after the current one is answered: a batch of `responses` holding a
 * tagged response, a continuation or an untagged BAD/BYE. After a tagged OK to STARTTLS, COMPRESS or LOGOUT it reads
 * nothing until the matching `starttls`, `compress` or `logout` input. `state`, `mode` and `enable` take effect for
 * the next command, so the session submits them before the responses that finish the current one.
 */
export type ImapEngineInput =
  | { readonly type: 'responses'; readonly responses: readonly Response[] }
  | { readonly type: 'accept-literal' }
  | { readonly type: 'reject-literal'; readonly response: Response }
  /** The session consumed a `literal-chunk`; the engine may read the next. */
  | { readonly type: 'literal-ack' }
  | { readonly type: 'mode'; readonly mode: 'command' | 'idle' | 'authenticate' }
  /** The state the next command is parsed in (RFC 9051 §3). */
  | { readonly type: 'state'; readonly state: ImapState }
  /** After the tagged OK to STARTTLS / COMPRESS. */
  | { readonly type: 'starttls' }
  | { readonly type: 'compress' }
  | {
      readonly type: 'enable'
      readonly utf8Accept?: boolean
      readonly uidOnly?: boolean
      readonly rev2?: boolean
      readonly enabled?: readonly string[]
    }
  | { readonly type: 'logout' }

export type ImapEngine = Engine<ImapEngineInput, ImapEngineEvent>

/**
 * The per-session view of the selected mailbox (08 §4.4). It holds only what keeps sequence numbers right: flags are
 * read from the store, never cached here.
 */
export interface MailboxView {
  readonly mailbox: MailboxInfo
  readonly readOnly: boolean
  /** Sorted UIDs the client knows; index + 1 = sequence number. */
  readonly uids: Uint32Array
  readonly uidNext: Uid
  readonly highestModseq: Modseq
  /** Changes from the change log not yet reported to this client. */
  readonly pendingExpunges: readonly Uid[]
  readonly pendingExists: number
  seqToUid(seq: number): Uid | undefined
  uidToSeq(uid: Uid): number | undefined
}

/** The state of one IMAP session. */
export interface ImapSessionState {
  readonly id: SessionId
  readonly listener: ListenerInfo
  readonly remote: { readonly ip: string; readonly port: number }
  readonly tls: TlsInfo | null
  readonly state: ImapState
  readonly auth: AuthIdentity | null
  readonly account: AccountId | null
  readonly enabled: ReadonlySet<string>
  readonly selected: MailboxView | null
  readonly clientId: ReadonlyMap<string, string | null> | null
  readonly compressed: boolean
  readonly traceId: TraceId
  readonly scope: ResolvedScope
}

/**
 * A command handler (08 §4.4): awaits its store call, then returns typed responses. It never writes to the socket;
 * that ordering is the "nothing before COMMIT" rule. Commands of one session run strictly one at a time.
 */
export type CommandHandler<N extends CommandName = CommandName> = (
  cmd: Extract<Command, { readonly name: N }>,
  session: ImapSessionState,
  store: AccountStore | null,
  signal: AbortSignal,
) => Promise<CommandResult>

export interface CommandResult {
  readonly responses: readonly Response[]
  readonly next?: {
    readonly state?: ImapState
    readonly selected?: MailboxView | null
    readonly mode?: 'idle' | 'authenticate'
  }
}

export interface ImapCtx<C> extends BaseCtx<C> {
  /** The IMAP session. */
  readonly imap: ImapSessionState
  /** The command being handled; null outside one. */
  readonly command: CommandId | null
}

export interface ImapAppendInfo {
  readonly mailbox: MailboxId | null
  readonly mailboxName: string
  readonly size: number
  readonly flags: readonly string[]
}

/** For the IMAP hooks of haraka-suite. */
export interface ImapContext extends ContextKind<ImapCtx<unknown>, ImapSessionState> {}

/** A crash in an IMAP decide hook is a tagged `NO [UNAVAILABLE]` (RFC 5530), the IMAP form of a 4xx (00 §9.1). */
export interface ImapHooks {
  /** Before the greeting; reject = `* BYE`, accept with text = `* OK` text. */
  imap_connect: DecideSpec<ImapContext, [], 'accept' | 'reject' | 'tempfail' | 'disconnect'>
  /** After SASL or LOGIN verified the credentials. */
  imap_auth: DecideSpec<ImapContext, [identity: AuthIdentity], 'accept' | 'reject' | 'tempfail' | 'disconnect'>
  imap_capabilities: TransformSpec<ImapContext, readonly ImapCapability[]>
  /** Per-command policy, and the handler for `X-UNKNOWN` commands registered by plugins (`reply`). */
  imap_command: DecideSpec<ImapContext, [command: Command], 'reject' | 'tempfail' | 'disconnect' | 'reply'>
  /** Before any literal byte is accepted: quota, size, policy (`reject` = tagged NO before the `+`). */
  imap_append: DecideSpec<ImapContext, [append: ImapAppendInfo], 'reject' | 'tempfail'>
  imap_disconnect: ObserveSpec<ImapContext>
}
