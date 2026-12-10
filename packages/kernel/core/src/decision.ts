import type { Address } from './envelope.ts'
import type { PluginName } from './ids.ts'
import type { HookKind } from './hooks.ts'
import type { ScopeRef } from './scope.ts'

/** RFC 3463 enhanced status code. The class digit must agree with the reply code's first digit. */
export type EnhancedStatus = `${2 | 4 | 5}.${number}.${number}`

/** A string is one line; an array is a multi-line reply, one element per line, no CRLF inside. */
export type ReplyText = string | readonly string[]

/** A reply as written to the wire, after the reply table resolved code and default text. */
export interface Reply {
  readonly code: number
  readonly enhanced?: EnhancedStatus
  readonly lines: readonly string[]
}

/** RFC 3464 per-recipient DSN fields a decision can carry into a bounce or a delay notice. */
export interface DsnFields {
  readonly action: 'failed' | 'delayed' | 'delivered' | 'relayed' | 'expanded'
  readonly status: EnhancedStatus
  readonly diagnostic?: { readonly type: 'smtp'; readonly code: number; readonly text: string }
  readonly remoteMta?: string
}

export interface Accept {
  readonly action: 'accept'
  readonly code?: number
  readonly enhanced?: EnhancedStatus
  readonly text?: ReplyText
  /**
   * `rcpt` only: the lane to put the recipient in, a lane owner's name or core's `discard` or `outbound`. Unset: the
   * accepting plugin's own lane when it owns one.
   */
  readonly lane?: string
  /** `rcpt` only: a token the lane's owner reads in `get_mx` (a route name), never a host or a credential. */
  readonly key?: string
  /**
   * `rcpt` only: accepts the recipient as these addresses (an alias, a tap), each checked by the `rcpt` hooks as if the
   * client had sent it. The client gets 250 only if every target is accepted.
   */
  readonly targets?: readonly Address[]
}

export interface Reject {
  readonly action: 'reject'
  /** 5xx. */
  readonly code: number
  readonly enhanced: EnhancedStatus
  readonly text: ReplyText
  /** Close the connection after the reply (v3 DENYDISCONNECT). */
  readonly disconnect?: boolean
  readonly dsn?: DsnFields
}

export interface Tempfail {
  readonly action: 'tempfail'
  /** 4xx. */
  readonly code: number
  readonly enhanced: EnhancedStatus
  readonly text: ReplyText
  /** Close the connection after the reply (v3 DENYSOFTDISCONNECT). */
  readonly disconnect?: boolean
  /** Outbound only: earliest retry, seconds from now (v3 `send_email` DELAY). */
  readonly retryAfter?: number
  readonly dsn?: DsnFields
}

/** Close the connection. With no code, core sends 421 4.3.2 at session phases and nothing during a data transfer. */
export interface Disconnect {
  readonly action: 'disconnect'
  readonly code?: number
  readonly enhanced?: EnhancedStatus
  readonly text?: ReplyText
}

/** Accept towards the client, then drop the message without delivery. Recorded in decidedBy for `haraka explain`. */
export interface Discard {
  readonly action: 'discard'
  readonly reason?: string
}

/** Accept towards the client, then hold the message in quarantine instead of delivering it. */
export interface Quarantine {
  readonly action: 'quarantine'
  readonly reason: string
  /** Delivery step only: a mailbox (e.g. Junk) instead of the operator quarantine. */
  readonly mailbox?: string
}

/** Explicit "no opinion"; returning `undefined` means the same. */
export interface Continue {
  readonly action: 'continue'
}

/**
 * The plugin answered the command itself (v3 `unrecognized_command` OK after `connection.respond`). Only hooks that
 * list 'reply' in their decisions accept it: unrecognized_command, imap_command.
 */
export interface ReplyDecision {
  readonly action: 'reply'
  readonly reply: Reply
  readonly disconnect?: boolean
}

export type Decision = Accept | Reject | Tempfail | Disconnect | Discard | Quarantine | Continue | ReplyDecision
export type Action = Decision['action']
export type DecisionOf<A extends Action> = Extract<Decision, { readonly action: A }>

const toLines = (text: ReplyText): readonly string[] => (typeof text === 'string' ? [text] : text)

export const accept = (text?: ReplyText): Accept =>
  text === undefined ? { action: 'accept' } : { action: 'accept', text }

export const reject = (
  code: number,
  enhanced: EnhancedStatus,
  text: ReplyText,
  opts: { disconnect?: boolean; dsn?: DsnFields } = {},
): Reject => ({
  action: 'reject',
  code,
  enhanced,
  text,
  ...opts,
})

export const tempfail = (
  code: number,
  enhanced: EnhancedStatus,
  text: ReplyText,
  opts: { disconnect?: boolean; retryAfter?: number; dsn?: DsnFields } = {},
): Tempfail => ({ action: 'tempfail', code, enhanced, text, ...opts })

export const disconnect = (code?: number, enhanced?: EnhancedStatus, text?: ReplyText): Disconnect => ({
  action: 'disconnect',
  ...(code === undefined ? {} : { code }),
  ...(enhanced === undefined ? {} : { enhanced }),
  ...(text === undefined ? {} : { text }),
})

export const discard = (reason?: string): Discard =>
  reason === undefined ? { action: 'discard' } : { action: 'discard', reason }

export const quarantine = (reason: string, mailbox?: string): Quarantine =>
  mailbox === undefined ? { action: 'quarantine', reason } : { action: 'quarantine', reason, mailbox }

export const cont = (): Continue => ({ action: 'continue' })

export const reply = (
  code: number,
  enhanced: EnhancedStatus | undefined,
  text: ReplyText,
  opts: { disconnect?: boolean } = {},
): ReplyDecision => ({
  action: 'reply',
  reply: enhanced === undefined ? { code, lines: toLines(text) } : { code, enhanced, lines: toLines(text) },
  ...opts,
})

const ACTIONS: ReadonlySet<string> = new Set<Action>([
  'accept',
  'reject',
  'tempfail',
  'disconnect',
  'discard',
  'quarantine',
  'continue',
  'reply',
])

/** Tells a decision from a provided value in `provide` and `transform` hooks. Provided values never have an `action` key. */
export const isDecision = (value: unknown): value is Decision =>
  typeof value === 'object' && value !== null && ACTIONS.has((value as { action?: unknown }).action as string)

export type DecidedReason =
  /** a hook returned it */
  | 'returned'
  /** a policy rule or policy hook turned findings into it */
  | 'policy'
  /** a plugin crashed and on_error=tempfail produced it */
  | 'error'
  /** the phase deadline passed */
  | 'timeout'
  /** no plugin decided; core's default for the phase (e.g. rcpt without relaying) */
  | 'default'
  /** a v3 plugin's next(retval, msg), mapped through the reply table */
  | 'legacy'

export interface FindingRef {
  readonly check: PluginName
  readonly key: string
  readonly value: unknown
}

/** Recorded on every decision; `haraka explain` and shadow-mode diffs read it. */
export interface DecidedBy {
  readonly plugin: PluginName | 'core'
  readonly hook: string
  readonly kind: HookKind
  readonly scope: ScopeRef
  readonly reason: DecidedReason
  /** The policy rule key that matched, e.g. `mfrom=fail`. */
  readonly rule?: string
  readonly findings?: readonly FindingRef[]
  readonly at: number
}

export interface RecordedDecision {
  readonly decision: Decision
  readonly decidedBy: DecidedBy
  /** What the client was sent, when the decision produced a reply. */
  readonly reply?: Reply
}
