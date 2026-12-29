import { definePolicyFor, type MessageBody } from '#core'
import { canonicalDomain } from '#idna'
import { schema } from '@haraka/config/schema'
import type { SmtpHooks } from 'haraka'
import type { DKIMVerifyResult } from 'mailauth'
import { formatAuthHeaderRow } from 'mailauth/lib/tools'
import { AUTH_PASS, type AuthResultsConfig, authResultsConfigShape, authservId, ownAuthservId } from './authserv.ts'
import { skipForRelay } from './checks.ts'
import { verificationsOf } from './verify.ts'

export * from './authserv.ts'

const oneLine = (s: string) => s.replace(/(?<!\s)\s*\r?\n\s*/g, ' ').trim()

/**
 * The field text of one DKIM result. The default mode reports `header.i` as signed, so a U-label `d=` would put UTF-8
 * into a field that a reader without it may get (RFC 8616 §3, RFC 8601 §1.5.2); the A-label is valid either way.
 */
function dkimInfo({ status, info }: DKIMVerifyResult['results'][number]): string {
  const identity = status.header?.i
  if (typeof identity !== 'string') return info
  const at = identity.lastIndexOf('@') + 1
  const domain = identity.slice(at)
  if (/^\p{ASCII}*$/u.test(domain)) return info
  return formatAuthHeaderRow('dkim', {
    ...status,
    header: { ...status.header, i: `${identity.slice(0, at)}${canonicalDomain(domain) ?? domain}` },
  })
}

/**
 * Writes one Authentication-Results field (RFC 8601) from the SPF, DKIM, ARC and DMARC results of the transaction,
 * after every check of `data_post` ran. It is a phase policy that never decides. It replaces the fields carrying this
 * authserv-id: the session's own (`sessionAuthResults`), as the session renamed any a sender wrote (RFC 8601 §5).
 * A relaying session keeps the session's field, as no check ran.
 */
export const authResultsPolicy = definePolicyFor<SmtpHooks<MessageBody>>()<AuthResultsConfig, 'data_post'>({
  name: 'auth_results',
  phases: ['data_post'],
  config: { file: 'auth_results.ini', schema: schema(authResultsConfigShape) },
  async decide(ctx) {
    if (skipForRelay(ctx, ctx.config.skip)) return
    const id = ownAuthservId(ctx.config, ctx.session.local.host)
    for (const value of ctx.headers.get('Authentication-Results'))
      if (authservId(value) === id) ctx.headers.remove('Authentication-Results', value)
    const v = verificationsOf(ctx.txn)
    const parts: string[] = ctx.session.auth === null ? [] : [AUTH_PASS]
    const [spf, dkim, arc, dmarc] = await Promise.all([v.spf, v.dkim, v.arc, v.dmarc])
    for (const r of dkim?.results ?? []) parts.push(oneLine(dkimInfo(r)))
    if (spf) parts.push(oneLine(spf.info))
    if (arc?.info) parts.push(oneLine(arc.info))
    const dmarcResult = dmarc?.result
    if (dmarcResult) parts.push(oneLine(dmarcResult.info))
    else if (dmarc) parts.push(`dmarc=permerror (${dmarc.reason ?? 'not evaluated'})`)
    if (spf && ctx.config.main.received_spf) {
      ctx.headers.remove('Received-SPF')
      ctx.headers.prepend('Received-SPF', oneLine(spf.header.replace(/^Received-SPF:\s*/i, '')))
    }
    ctx.headers.prepend('Authentication-Results', `${id};${parts.length ? `\r\n\t${parts.join(';\r\n\t')}` : ' none'}`)
  },
})
