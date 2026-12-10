import type { EnhancedStatus, Reply } from '@haraka/core'

/** v3 return-code names (haraka-constants). `STOP` is unused by v3; it is not a verdict. */
export type LegacyVerdict =
  | 'CONT'
  | 'OK'
  | 'DENY'
  | 'DENYSOFT'
  | 'DENYDISCONNECT'
  | 'DENYSOFTDISCONNECT'
  | 'DISCONNECT'
  | 'HOOK_NEXT'
  | 'DELAY'

/** Hooks with a `<hook>_respond` in v3 connection.js (01 §2.5). */
export type RespondHook =
  | 'lookup_rdns'
  | 'connect'
  | 'helo'
  | 'ehlo'
  | 'mail'
  | 'rcpt'
  | 'rcpt_ok'
  | 'data'
  | 'data_post'
  | 'max_data_exceeded'
  | 'queue'
  | 'queue_outbound'
  | 'vrfy'
  | 'noop'
  | 'unrecognized_command'

/** What the session does besides replying. These are the v3 oddities old plugins rely on (01 §2.5). */
export type ReplyEffect =
  /** Answer every later command with the same reply until QUIT (connect-phase DENY). */
  | 'loop'
  | 'close'
  | 'reset-transaction'
  | 'pop-recipient'
  | 'clear-hello'
  | 'errors++'
  /** Run the next phase instead of replying: `rcpt` OK → `rcpt_ok`, `queue` OK → `queue_ok`, `data_post` → queue. */
  | 'next-phase'
  /** Nothing is sent: the plugin replied itself (unrecognized_command OK). */
  | 'no-reply'
  /** CONT: the core action for the phase (rDNS lookup, outbound enqueue). */
  | 'core-default'

export interface ReplyRule {
  /** Null: no reply of its own (see effects). */
  readonly code: number | null
  readonly enhanced?: EnhancedStatus
  /** Used when the plugin gave no msg: e.g. `I cannot deliver mail for {rcpt}`, `go ahead, make my day`. */
  readonly defaultText?: string
  readonly effects: readonly ReplyEffect[]
}

/**
 * hook × verdict → reply, as data (00 §3.2.2). A missing verdict falls into the hook's CONT rule, which is how
 * `next(DISCONNECT)` after `mail` accepts. Applies only to the legacy stage: native decisions carry explicit codes.
 * Special case kept outside the table: a DSN object as msg overrides code and enhanced code.
 */
export type ReplyTable = {
  readonly [H in RespondHook]: { readonly CONT: ReplyRule } & { readonly [V in LegacyVerdict]?: ReplyRule }
}

/**
 * Native-side defaults per phase: the reply when no plugin decided, and the crash reply under on_error=tempfail
 * (451 4.3.0; 421 4.3.0 + close at connect, 00 §9.1).
 */
export interface PhaseDefaults {
  readonly [phase: string]: { readonly undecided: Reply; readonly crash: Reply; readonly crashCloses: boolean }
}

/** uuid in replies (v3 `uuid.deny_chars`, `banner_chars`): `[<uuid prefix>@<host>]` before 4xx/5xx text. */
export interface ReplyDecorations {
  readonly denyUuidChars: number
  readonly bannerUuidChars: number
}
