import { definePolicyFor, type MessageBody } from '#core'
import { schema } from '@haraka/config/schema'
import type { SmtpHooks } from 'haraka'
import { type AuthResultsConfig, authResult, authResultsConfigShape, authservId, ownAuthservId } from './authserv.ts'
import { skipForRelay } from './checks.ts'
import { verificationsOf } from './verify.ts'

export * from './authserv.ts'

const oneLine = (s: string) => s.replace(/(?<!\s)\s*\r?\n\s*/g, ' ').trim()

/**
 * Writes one Authentication-Results field (RFC 8601) from the SPF, DKIM, ARC and DMARC results of the transaction,
 * after every check of `data_post` ran. It is a phase policy that never decides. Fields that already carry this
 * authserv-id are removed first (RFC 8601 §5): the session's own field (`sessionAuthResults`), and any a sender wrote.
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
    const parts: string[] = ctx.session.auth === null ? [] : [authResult(ctx.session.auth.username)]
    const [spf, dkim, arc, dmarc] = await Promise.all([v.spf, v.dkim, v.arc, v.dmarc])
    for (const r of dkim?.results ?? []) parts.push(oneLine(r.info))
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
