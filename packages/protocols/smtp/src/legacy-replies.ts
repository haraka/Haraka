import type { LegacyVerdict, PhaseDefaults, ReplyEffect, ReplyRule, ReplyTable, RespondHook } from './reply-table.ts'
import type { EnhancedStatus, Reply } from './protocol.ts'

const rule = (
  code: number | null,
  enhanced: EnhancedStatus | undefined,
  defaultText: string | undefined,
  ...effects: ReplyEffect[]
): ReplyRule => ({
  code,
  ...(enhanced && { enhanced }),
  ...(defaultText !== undefined && { defaultText }),
  effects,
})

/** The usual refusal cells of a `<hook>_respond`: DENY/DENYSOFT with an effect, the *DISCONNECT ones close. */
const refusals = (
  deny: number,
  soft: number,
  text: string,
  effect: ReplyEffect,
  enh = ['5.7.1', '4.7.1'] as const,
) => ({
  DENY: rule(deny, enh[0], text, effect),
  DENYSOFT: rule(soft, enh[1], text, effect),
  DENYDISCONNECT: rule(deny, enh[0], text, 'close'),
  // RFC 5321 §3.8: a server that closes the session answers 421
  DENYSOFTDISCONNECT: rule(421, enh[1], text, 'close'),
})

/**
 * v3.5.2's `*_respond` methods as data (01 §2.5, connection.js `*_respond`). A verdict a hook does not list falls into
 * its CONT rule: `next(DISCONNECT)` after `mail` accepts, `noop` DENYSOFT answers 250. `{sender}`/`{rcpt}` are the
 * formatted `<address>`. CONT on `rcpt` is the reply when nothing accepted and the session is not relaying.
 */
export const legacyReplyTable: ReplyTable = {
  lookup_rdns: {
    DENY: rule(554, '5.7.1', 'rDNS Lookup Failed', 'loop'),
    DENYSOFT: rule(421, '4.7.1', 'rDNS Temporary Failure', 'loop'),
    DENYDISCONNECT: rule(554, '5.7.1', 'rDNS Lookup Failed', 'close'),
    DISCONNECT: rule(554, '5.7.1', 'rDNS Lookup Failed', 'close'),
    DENYSOFTDISCONNECT: rule(421, '4.7.1', 'rDNS Temporary Failure', 'close'),
    OK: rule(null, undefined, undefined, 'next-phase'),
    CONT: rule(null, undefined, undefined, 'core-default'),
  },
  connect: {
    DENY: rule(554, '5.7.1', 'Your mail is not welcome here', 'loop'),
    DENYSOFT: rule(421, '4.7.1', 'Come back later', 'loop'),
    DENYDISCONNECT: rule(554, '5.7.1', 'Your mail is not welcome here', 'close'),
    DISCONNECT: rule(554, '5.7.1', 'Your mail is not welcome here', 'close'),
    DENYSOFTDISCONNECT: rule(421, '4.7.1', 'Come back later', 'close'),
    CONT: rule(220, undefined, undefined),
  },
  helo: { ...refusals(550, 450, 'HELO denied', 'clear-hello'), CONT: rule(250, undefined, undefined) },
  ehlo: { ...refusals(550, 450, 'EHLO denied', 'clear-hello'), CONT: rule(250, undefined, undefined) },
  mail: { ...refusals(550, 450, '{sender} denied', 'reset-transaction'), CONT: rule(250, '2.1.0', '{sender} OK') },
  rcpt: {
    ...refusals(550, 450, '{rcpt} denied', 'pop-recipient'),
    OK: rule(null, undefined, undefined, 'next-phase'),
    CONT: rule(550, '5.7.1', 'I cannot deliver mail for {rcpt}', 'pop-recipient'),
  },
  rcpt_ok: { ...refusals(550, 450, '{rcpt} denied', 'pop-recipient'), CONT: rule(250, '2.1.5', '{rcpt} OK') },
  data: {
    ...refusals(554, 451, 'Message denied', 'reset-transaction'),
    CONT: rule(354, undefined, 'go ahead, make my day'),
  },
  data_post: {
    DENY: rule(550, '5.7.1', 'Message denied', 'reset-transaction'),
    DENYSOFT: rule(450, '4.7.1', 'Message denied temporarily', 'reset-transaction'),
    DENYDISCONNECT: rule(550, '5.7.1', 'Message denied', 'close'),
    DENYSOFTDISCONNECT: rule(421, '4.7.1', 'Message denied temporarily', 'close'),
    CONT: rule(null, undefined, undefined, 'next-phase'),
  },
  max_data_exceeded: {
    DENYSOFT: rule(450, '4.3.4', 'Message too big!', 'reset-transaction'),
    // RFC 1870 §6.1
    CONT: rule(552, '5.3.4', 'Message too big!', 'reset-transaction'),
  },
  queue: {
    DENY: rule(550, '5.7.1', 'Message denied', 'reset-transaction'),
    DENYSOFT: rule(450, '4.3.0', 'Message denied temporarily', 'reset-transaction'),
    DENYDISCONNECT: rule(550, '5.7.1', 'Message denied', 'close'),
    DENYSOFTDISCONNECT: rule(421, '4.3.0', 'Message denied temporarily', 'close'),
    OK: rule(null, undefined, undefined, 'next-phase'),
    CONT: rule(451, '4.3.0', 'Queuing declined or disabled, try later', 'reset-transaction'),
  },
  queue_outbound: {
    DENY: rule(550, '5.7.1', 'Message denied', 'reset-transaction'),
    DENYSOFT: rule(450, '4.3.0', 'Message denied temporarily', 'reset-transaction'),
    DENYDISCONNECT: rule(550, '5.7.1', 'Message denied', 'close'),
    DENYSOFTDISCONNECT: rule(421, '4.3.0', 'Message denied temporarily', 'close'),
    OK: rule(null, undefined, undefined, 'next-phase'),
    CONT: rule(null, undefined, undefined, 'core-default'),
  },
  vrfy: {
    DENY: rule(550, '5.7.1', 'Access Denied', 'reset-transaction'),
    DENYSOFT: rule(450, '4.7.1', 'Lookup Failed', 'reset-transaction'),
    DENYDISCONNECT: rule(550, '5.7.1', 'Access Denied', 'close'),
    DENYSOFTDISCONNECT: rule(421, '4.7.1', 'Lookup Failed', 'close'),
    OK: rule(250, '2.1.5', 'User OK'),
    CONT: rule(252, '2.5.2', "Just try sending a mail and we'll see how it turns out..."),
  },
  noop: {
    DENY: rule(500, '5.5.1', 'Stop wasting my time'),
    DENYDISCONNECT: rule(500, '5.5.1', 'Stop wasting my time', 'close'),
    CONT: rule(250, '2.0.0', 'OK'),
  },
  unrecognized_command: {
    OK: rule(null, undefined, undefined, 'no-reply'),
    HOOK_NEXT: rule(null, undefined, undefined, 'next-phase'),
    DENY: rule(500, '5.5.1', 'Unrecognized command'),
    DENYDISCONNECT: rule(521, '5.5.1', 'Unrecognized command', 'close'),
    DENYSOFTDISCONNECT: rule(421, '4.5.1', 'Unrecognized command', 'close'),
    CONT: rule(500, '5.5.1', 'Unrecognized command', 'errors++'),
  },
}

/** v3 `DSN` objects as msg: their code and status replace the table's (connection.js:559-563). */
export interface DsnMessage {
  readonly code: number
  readonly enhanced?: EnhancedStatus
  readonly text: string
}

export interface LegacyReply {
  /** Null when the cell sends nothing of its own (see effects). */
  readonly reply: Reply | null
  readonly effects: readonly ReplyEffect[]
}

const fill = (text: string, vars: Readonly<Record<string, string>>) =>
  text.replace(/\{(\w+)\}/g, (all, name: string) => vars[name] ?? all)

/** v3 `respond()`'s reply lines: a string splits on LF, and blank lines are dropped (none left: the bare code). */
export const legacyLines = (msg: string | readonly string[]): string[] =>
  (typeof msg === 'string' ? msg.split('\n') : msg.map(String)).filter((l) => /\S/.test(l))

/** Resolves a legacy verdict: the table cell, the plugin's msg (or the default text), a DSN override. */
export function legacyReply(
  hook: RespondHook,
  verdict: LegacyVerdict,
  msg?: string | readonly string[] | DsnMessage,
  vars: Readonly<Record<string, string>> = {},
): LegacyReply {
  const r = legacyReplyTable[hook][verdict] ?? legacyReplyTable[hook].CONT
  if (r.code === null) return { reply: null, effects: r.effects }
  if (msg !== undefined && typeof msg === 'object' && 'code' in msg) {
    const reply = msg.enhanced
      ? { code: msg.code, enhanced: msg.enhanced, lines: [msg.text] }
      : { code: msg.code, lines: [msg.text] }
    return { reply, effects: r.effects }
  }
  // v3 `<hook>_respond`: `msg || default`, so only an empty string (or none) takes the default text
  const lines = msg === undefined || msg === '' ? [fill(r.defaultText ?? '', vars)] : legacyLines(msg)
  return {
    reply: r.enhanced ? { code: r.code, enhanced: r.enhanced, lines } : { code: r.code, lines },
    effects: r.effects,
  }
}

const crash = (code: number): Reply => ({ code, enhanced: '4.3.0', lines: ['Internal Server Error'] })

/** Native defaults (00 §9.1, decisions-needed #13): the reply when no plugin decided, and the crash reply. */
export const phaseDefaults: PhaseDefaults = {
  connect: { undecided: { code: 220, lines: ['ESMTP'] }, crash: crash(421), crashCloses: true },
  helo: { undecided: { code: 250, lines: ['Hello'] }, crash: crash(451), crashCloses: false },
  ehlo: { undecided: { code: 250, lines: ['Hello'] }, crash: crash(451), crashCloses: false },
  mail: { undecided: { code: 250, enhanced: '2.1.0', lines: ['Sender OK'] }, crash: crash(451), crashCloses: false },
  rcpt: {
    undecided: { code: 550, enhanced: '5.7.1', lines: ['I cannot deliver mail for this recipient'] },
    crash: crash(451),
    crashCloses: false,
  },
  data: { undecided: { code: 354, lines: ['go ahead, make my day'] }, crash: crash(451), crashCloses: false },
  data_post: {
    undecided: { code: 250, enhanced: '2.0.0', lines: ['Message Queued'] },
    crash: crash(451),
    crashCloses: false,
  },
  queue: {
    undecided: { code: 451, enhanced: '4.3.0', lines: ['Queuing declined or disabled, try later'] },
    crash: crash(451),
    crashCloses: false,
  },
  vrfy: {
    undecided: { code: 252, enhanced: '2.5.2', lines: ['Cannot VRFY user'] },
    crash: crash(451),
    crashCloses: false,
  },
  noop: { undecided: { code: 250, enhanced: '2.0.0', lines: ['OK'] }, crash: crash(451), crashCloses: false },
  unrecognized_command: {
    undecided: { code: 500, enhanced: '5.5.1', lines: ['Unrecognized command'] },
    crash: crash(451),
    crashCloses: false,
  },
}
