import type { EnhancedStatus, Reply } from '@haraka/smtp/protocol'
import type { Address } from './envelope.ts'
import type { PluginName } from './ids.ts'
import type { HookKind } from './hooks.ts'
import type { ScopeRef } from './scope.ts'

export type { EnhancedStatus, Reply } from '@haraka/smtp/protocol'

/** A string is one line; an array is a multi-line reply, one element per line, no CRLF inside. */
export type ReplyText = string | readonly string[]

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
 * The plugin answered the command itself (v3 `unrecognized_command` OK after `connection.respond`); only hooks that
 * list `reply` in their decisions accept it: `unrecognized_command` and `imap_command`.
 * @v3 connection.respond
 */
export interface ReplyDecision {
  readonly action: 'reply'
  readonly reply: Reply
  readonly disconnect?: boolean
}

/**
 * What a handler returns to decide, built with `accept`, `reject`, `tempfail`, `disconnect`, `discard` or `quarantine`;
 * returning nothing continues, as v3 `next()` did. A decision that is not returned has no effect, and a throw or
 * rejected promise is a 451 where v3 continued.
 * @v3 next()
 */
export type Decision = Accept | Reject | Tempfail | Disconnect | Discard | Quarantine | Continue | ReplyDecision
export type Action = Decision['action']
export type DecisionOf<A extends Action> = Extract<Decision, { readonly action: A }>

const toLines = (text: ReplyText): readonly string[] => (typeof text === 'string' ? [text] : text)

/**
 * Accepts and ends the chain at a decide hook; the text replaces the default reply text.
 * @v3 next(OK)
 */
export const accept = (text?: ReplyText): Accept =>
  text === undefined ? { action: 'accept' } : { action: 'accept', text }

/**
 * Refuses with a 5xx reply. The code and enhanced status are required, where v3 `DENY` took the code from the hook (554
 * or 550); `{ disconnect: true }` closes the connection after the reply.
 * @v3 next(DENY)
 * @v3 next(DENYDISCONNECT)
 */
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

/**
 * Refuses with a 4xx reply, where v3 `DENYSOFT` took 450 or 451 from the hook; `{ disconnect: true }` closes the
 * connection after the reply.
 * @v3 next(DENYSOFT)
 * @v3 next(DENYSOFTDISCONNECT)
 */
export const tempfail = (
  code: number,
  enhanced: EnhancedStatus,
  text: ReplyText,
  opts: { disconnect?: boolean; retryAfter?: number; dsn?: DsnFields } = {},
): Tempfail => ({ action: 'tempfail', code, enhanced, text, ...opts })

/**
 * Closes the connection; with no code, core sends 421 4.3.2 at session phases and nothing during a data transfer.
 * @v3 next(DISCONNECT)
 */
export const disconnect = (code?: number, enhanced?: EnhancedStatus, text?: ReplyText): Disconnect => ({
  action: 'disconnect',
  ...(code === undefined ? {} : { code }),
  ...(enhanced === undefined ? {} : { enhanced }),
  ...(text === undefined ? {} : { text }),
})

/**
 * Accepts towards the client, then drops the message without delivery.
 * @v3 transaction.notes.discard
 */
export const discard = (reason?: string): Discard =>
  reason === undefined ? { action: 'discard' } : { action: 'discard', reason }

/**
 * Accepts towards the client, then holds the message in quarantine; at the delivery step `mailbox` files it in a
 * mailbox such as Junk instead.
 * @v3 transaction.notes.quarantine
 */
export const quarantine = (reason: string, mailbox?: string): Quarantine =>
  mailbox === undefined ? { action: 'quarantine', reason } : { action: 'quarantine', reason, mailbox }

/**
 * Continues explicitly; returning nothing does the same.
 * @v3 next(CONT)
 */
export const cont = (): Continue => ({ action: 'continue' })

/**
 * Answers an unrecognized command or an IMAP command itself with a reply; no other hook takes it.
 * @v3 connection.respond
 */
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

/**
 * Why a decision exists: a hook `returned` it, a `policy` produced it from findings, a plugin `error` or the phase
 * `timeout` produced it, core chose it as the `default`, or a v3 plugin's `next(retval, msg)` made it (`legacy`).
 */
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

/** A check finding that led to a decision. */
export interface FindingRef {
  readonly check: PluginName
  readonly key: string
  readonly value: unknown
}

/** Recorded on every decision; `haraka explain` and shadow-mode diffs read it. */
export interface DecidedBy {
  /** The plugin that decided, or `core`. */
  readonly plugin: PluginName | 'core'
  /** The hook it decided in. */
  readonly hook: string
  /** The kind of that hook. */
  readonly kind: HookKind
  /** The scope whose policy applied. */
  readonly scope: ScopeRef
  /** Why this decision was made. */
  readonly reason: DecidedReason
  /** The policy rule key that matched, e.g. `mfrom=fail`. */
  readonly rule?: string
  /** The check findings behind it. */
  readonly findings?: readonly FindingRef[]
  /** Epoch milliseconds of the decision. */
  readonly at: number
}

/** A decision with who made it and what the client was sent. */
export interface RecordedDecision {
  /** The decision. */
  readonly decision: Decision
  /** The plugin, hook and reason behind it. */
  readonly decidedBy: DecidedBy
  /** What the client was sent, when the decision produced a reply. */
  readonly reply?: Reply
}
