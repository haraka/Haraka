import type { Address, Reply } from '@haraka/core'
import { SENDER_AUTH_NOTE, type SenderAuth, senderAuth } from '@haraka/queue'
import { parseNotify } from '@haraka/smtp'
import type { RecipientMeta, SmtpSession, SmtpTransaction } from './state.ts'

const asList = (v: unknown): string[] =>
  (Array.isArray(v) ? v : v === undefined ? [] : [v]).filter((x): x is string => typeof x === 'string')

/**
 * The envelope sender verdict from the session and the `spf` and `dkim` check
 * findings, written to the transaction notes so it travels in the queue item. For an unverified sender the envelope
 * loses what would send it mail later: `NOTIFY=SUCCESS` is removed and `RET=FULL` becomes `HDRS`, also for the
 * next hop.
 */
export function recordSenderAuth(session: SmtpSession, txn: SmtpTransaction): SenderAuth {
  const spf = txn.results.get('spf')?.mfrom
  const verdict = senderAuth({
    authenticated: session.auth !== null,
    relaying: txn.relaying,
    mailFrom: (txn.mailFrom as Address).address,
    spf: typeof spf === 'string' ? spf : null,
    dkimPass: asList(txn.results.get('dkim')?.pass),
  })
  txn.notes.legacy[SENDER_AUTH_NOTE] = verdict
  if (verdict.verified) return verdict
  const ret = txn.mailParams.RET
  if (typeof ret === 'string' && ret.toUpperCase() === 'FULL') {
    txn.mailParams = { ...txn.mailParams, RET: 'HDRS' }
    txn.changes.record('replace', '/ext/com.harakamail/envelope/ret', ret, 'HDRS')
  }
  const list = txn.legacy.rcpt_to as Address[]
  list.forEach((rcpt, i) => {
    const meta = txn.meta.get(rcpt) as RecipientMeta | undefined
    const value = meta?.params.NOTIFY
    const notify = value === undefined ? null : parseNotify(value)
    if (!meta || !notify?.includes('SUCCESS')) return
    const kept = notify.filter((n) => n !== 'SUCCESS').join(',') || 'NEVER'
    meta.params = { ...meta.params, NOTIFY: kept }
    txn.changes.record('replace', `/ext/com.harakamail/envelope/to/${i}/notify`, value, kept)
  })
  return verdict
}

/** A refusal from the delivery step's check as the RCPT/DATA decision. */
export const refusalDecision = (reply: Reply) => ({
  action: 'reject' as const,
  code: reply.code,
  enhanced: reply.enhanced ?? ('5.0.0' as const),
  text: reply.lines,
})
