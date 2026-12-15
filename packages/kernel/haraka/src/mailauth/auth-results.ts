import { definePolicyFor, type MessageBody } from '#core'
import { type Infer, schema } from '@haraka/config/schema'
import type { SmtpHooks } from 'haraka'
import { skipForRelay, skipShape } from './checks.ts'
import { verificationsOf } from './verify.ts'

export const authResultsConfigShape = {
  main: {
    /** RFC 8601 authserv-id; the OS host name when unset. */
    authserv_id: 'host?',
    /** Add a Received-SPF field (RFC 7208 §9.1) next to Authentication-Results. */
    received_spf: 'bool=true',
  },
  /** Nothing to report on outgoing mail: the checks are skipped there, so neither field is added. */
  skip: skipShape,
} as const

export type AuthResultsConfig = Infer<typeof authResultsConfigShape>

/**
 * The authserv-id of an Authentication-Results value (RFC 8601 §2.2): comments, CFWS, a version and quotes dropped.
 * One pass with a nesting depth: the value is sender-controlled, and stripping comments level by level is quadratic.
 */
export function authservId(value: string): string {
  let depth = 0
  let start = -1
  let end = value.length
  for (let i = 0; i < value.length; i++) {
    const c = value[i] as string
    if (depth > 0) {
      // RFC 5322 §3.2.2: a quoted-pair in a comment
      if (c === '\\') i++
      else if (c === '(') depth++
      else if (c === ')') depth--
      continue
    }
    const separator = c === '(' || c === ';' || /\s/.test(c)
    if (separator && start >= 0) {
      end = i
      break
    }
    if (c === '(') depth = 1
    else if (!separator && start < 0) start = i
  }
  const token = start < 0 ? '' : value.slice(start, end)
  const quoted = token.length > 1 && token.startsWith('"') && token.endsWith('"')
  return (quoted ? token.slice(1, -1) : token).toLowerCase()
}
const oneLine = (s: string) => s.replace(/(?<!\s)\s*\r?\n\s*/g, ' ').trim()

/**
 * Writes one Authentication-Results field (RFC 8601) from the SPF, DKIM, ARC and DMARC results of the transaction,
 * after every check of `data_post` ran. It is a phase policy that never decides. Fields that already carry this
 * authserv-id are removed first (RFC 8601 §5), so a sender cannot forge our verdict; on a relaying session (the
 * checks skipped) that is all it does.
 */
export const authResultsPolicy = definePolicyFor<SmtpHooks<MessageBody>>()<AuthResultsConfig, 'data_post'>({
  name: 'auth_results',
  phases: ['data_post'],
  config: { file: 'auth_results.ini', schema: schema(authResultsConfigShape) },
  async decide(ctx) {
    const id = ctx.config.main.authserv_id ?? ctx.session.local.host
    for (const value of ctx.headers.get('Authentication-Results'))
      if (authservId(value) === id.toLowerCase()) ctx.headers.remove('Authentication-Results', value)
    if (skipForRelay(ctx, ctx.config.skip)) return
    const v = verificationsOf(ctx.txn)
    const parts: string[] = []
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
