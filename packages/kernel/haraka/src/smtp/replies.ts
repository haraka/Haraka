import type { Decision, Reply, ReplyText } from '#core'
import { type LegacyVerdict, legacyReply, type ReplyEffect, type RespondHook } from '@haraka/smtp'
import * as constants from '@haraka/constants'
import { legacyVerdicts } from '../legacy/plugins.ts'
import { queueReply } from './hooks.ts'

const C = constants as unknown as Record<string, number>
const VERDICTS: readonly LegacyVerdict[] = [
  'CONT',
  'OK',
  'DENY',
  'DENYSOFT',
  'DENYDISCONNECT',
  'DENYSOFTDISCONNECT',
  'DISCONNECT',
  'HOOK_NEXT',
  'DELAY',
]
const BY_NUMBER = new Map<number, LegacyVerdict>(VERDICTS.map((v) => [C[v.toLowerCase()] as number, v]))

/** The v3 verdict a legacy plugin returned for this decision. */
export const legacyVerdictOf = (decision: Decision): LegacyVerdict | undefined => {
  const legacy = legacyVerdicts.get(decision)
  return legacy === undefined ? undefined : BY_NUMBER.get(legacy.retval)
}

export interface MappedReply {
  /** Null: nothing to send (`next-phase`, `core-default`, `no-reply`). */
  readonly reply: Reply | null
  readonly effects: readonly ReplyEffect[]
  readonly close: boolean
}

const lines = (text: ReplyText | undefined): readonly string[] | undefined =>
  text === undefined ? undefined : typeof text === 'string' ? text.split(/\r?\n/) : text

/** haraka-dsn objects as next() msg: their code and status replace the table's (connection.js respond). */
function dsnOf(msg: unknown): { code: number; enhanced?: `${2 | 4 | 5}.${number}.${number}`; text: string } | null {
  if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) return null
  const d = msg as { code?: unknown; cls?: unknown; sub?: unknown; det?: unknown; msg?: unknown; reply?: unknown }
  if (typeof d.code !== 'number') return null
  const enhanced =
    d.cls !== undefined && d.sub !== undefined && d.det !== undefined
      ? (`${d.cls}.${d.sub}.${d.det}` as `${2 | 4 | 5}.${number}.${number}`)
      : undefined
  const text = typeof d.msg === 'string' ? d.msg : typeof d.reply === 'string' ? d.reply : ''
  return enhanced ? { code: d.code, enhanced, text } : { code: d.code, text }
}

/** v3 `queue_respond` and `queue_outbound_respond` end every reply in the transaction id, refusals included. */
const withQueueId = (reply: Reply, queueId: string): Reply => ({
  ...reply,
  lines: reply.lines.map((l, i) => (i === reply.lines.length - 1 ? queueReply(l, queueId) : l)),
})

/**
 * The one place a phase outcome becomes a reply. Legacy verdicts go through smtp's v3 reply table, oddities
 * included (00 §3.2.2); native decisions carry their own codes, and an undecided phase uses the table's CONT cell,
 * so the texts clients and log parsers know stay the same (01 §2.5).
 */
export function mapReply(
  hook: RespondHook,
  decision: Decision | undefined,
  vars: Readonly<Record<string, string>> = {},
  queueId?: string,
): MappedReply {
  const legacy = decision === undefined ? undefined : legacyVerdicts.get(decision)
  if (decision === undefined || legacy !== undefined) {
    const verdict = (decision && legacyVerdictOf(decision)) ?? 'CONT'
    const msg = legacy?.msg
    const dsn = dsnOf(msg)
    const given =
      dsn ?? (typeof msg === 'string' || Array.isArray(msg) ? (msg as string | readonly string[]) : undefined)
    const r = legacyReply(hook, verdict, given, vars)
    const reply = r.reply !== null && queueId !== undefined ? withQueueId(r.reply, queueId) : r.reply
    return { reply, effects: r.effects, close: r.effects.includes('close') }
  }
  const cont = legacyReply(hook, 'CONT', undefined, vars)
  switch (decision.action) {
    case 'accept': {
      const base = cont.reply
      // rcpt (CONT refuses) and data_post (CONT runs the queue): an accept moves on to the next phase
      if (base === null || base.code >= 300) return { reply: null, effects: ['next-phase'], close: false }
      const own = decision.code !== undefined && decision.code !== base.code
      const enhanced = own ? decision.enhanced : (decision.enhanced ?? base.enhanced)
      return {
        reply: {
          code: decision.code ?? base.code,
          ...(enhanced && { enhanced }),
          lines: lines(decision.text) ?? base.lines,
        },
        effects: [],
        close: false,
      }
    }
    case 'reject':
    case 'tempfail': {
      const refusal = legacyReply(hook, decision.action === 'reject' ? 'DENY' : 'DENYSOFT', undefined, vars)
      return {
        reply: { code: decision.code, enhanced: decision.enhanced, lines: lines(decision.text) ?? [] },
        effects: refusal.effects.filter((e) => e !== 'close'),
        close: decision.disconnect === true,
      }
    }
    case 'disconnect':
      return {
        reply: {
          code: decision.code ?? 421,
          enhanced: decision.enhanced ?? '4.3.2',
          lines: lines(decision.text) ?? ['Service closing transmission channel'],
        },
        effects: ['close'],
        close: true,
      }
    case 'reply':
      return { reply: decision.reply, effects: [], close: decision.disconnect === true }
    case 'discard':
    case 'quarantine':
    case 'continue':
      return { reply: cont.reply, effects: cont.effects, close: false }
  }
}
