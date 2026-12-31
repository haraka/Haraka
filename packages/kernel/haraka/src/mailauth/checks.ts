import { defineCheckFor, type MessageBody, type TransactionCtx } from '#core'
import { type Infer, schema } from '@haraka/config/schema'
import { type SkipConfig, skipShape } from './authserv.ts'
import { addressWithALabel } from '#idna'
import type { SmtpHooks, SmtpNeeds } from 'haraka'
import { type SpfInput, type VerifyOptions, verifyArc, verifyDkim, verifyDmarc, verifySpf } from './verify.ts'

const defineCheck = defineCheckFor<SmtpHooks<MessageBody>, SmtpNeeds<MessageBody>>()

/** Shared by the four checks' ini files. */
export const authConfigShape = {
  main: {
    /** Follow the RFCs exactly instead of mailauth's lenient defaults (e.g. no rsa-sha1, strict tag syntax). */
    strict: 'bool=false',
    /** Smallest DKIM/ARC RSA key accepted (RFC 8301: 1024). */
    min_bits: 'int=1024',
    /** This host for Received-SPF and SPF macros; the OS host name when unset. */
    me: 'host?',
  },
  skip: skipShape,
} as const

export type AuthConfig = Infer<typeof authConfigShape>
const config = (file: string) => ({ file, schema: schema(authConfigShape) })

/** True when the session is outgoing mail (`[skip]`): the `when` of every check, and the A-R writer's. */
export function skipForRelay(
  ctx: { readonly session: { readonly relaying: boolean; readonly auth: unknown } },
  skip: SkipConfig,
): boolean {
  return (skip.relaying && ctx.session.relaying) || (skip.auth && ctx.session.auth !== null)
}

const options = (ctx: {
  readonly dns: VerifyOptions['dns']
  readonly signal: AbortSignal
  readonly config: Readonly<AuthConfig>
}): VerifyOptions => ({
  dns: ctx.dns,
  signal: ctx.signal,
  strict: ctx.config.main.strict,
  minBitLength: ctx.config.main.min_bits,
})

const spfInput = (ctx: TransactionCtx<AuthConfig>): SpfInput => ({
  ip: ctx.remote.ip,
  helo: ctx.session.hello?.host ?? null,
  sender: addressWithALabel(ctx.txn.mailFrom?.address ?? ''),
  me: ctx.config.main.me ?? ctx.session.local.host,
})

type Result = 'pass' | 'fail' | 'softfail' | 'neutral' | 'none' | 'temperror' | 'permerror' | 'policy'
const norm = (r: string): Result => r as Result

/**
 * The spelling of haraka-plugin-spf's `spf.result()`, which v3 plugins compare against (karma.ini `result_awards`).
 * `policy` is DKIM's: SPF never returns it, and v3's default branch would have written it as shown.
 */
const V3_SPF_RESULT: Readonly<Record<Result, string>> = {
  none: 'None',
  pass: 'Pass',
  fail: 'Fail',
  softfail: 'SoftFail',
  neutral: 'Neutral',
  temperror: 'TempError',
  permerror: 'PermError',
  policy: 'Unknown (policy)',
}

/**
 * SPF (RFC 7208) on MAIL FROM, or on HELO for the null sender. Findings: `mfrom` (the result), `domain`. No verdict by
 * default: DMARC decides on aligned results, and an SPF `fail` alone breaks forwarding. An operator who wants it
 * sets `mfrom=fail = reject 550 5.7.23` in `spf.ini [policy]`.
 *
 * `scope`, `result` and `pass` are haraka-plugin-spf's keys, for v3 plugins that read `results.get('spf')` or subscribe
 * to results (karma, known-senders, headers, rspamd). Deprecated; kept for compatibility, not frozen.
 */
export const spfCheck = defineCheck<
  { mfrom: Result; domain: string; scope: 'mfrom' | 'helo'; result: string; pass: string[] },
  'remote.ip',
  AuthConfig,
  'mail'
>({
  name: 'spf',
  // v3 skipped private clients (an internal host is in no SPF record); DMARC then has DKIM only
  when: (ctx) => !ctx.remote.isPrivate && !skipForRelay(ctx, ctx.config.skip),
  phase: 'mail',
  needs: ['remote.ip'],
  config: config('spf.ini'),
  async run(ctx) {
    const input = spfInput(ctx)
    const r = await verifySpf(ctx.txn, input, options(ctx))
    const result = norm(r.status.result)
    return {
      mfrom: result,
      domain: r.domain,
      scope: input.sender === '' ? 'helo' : 'mfrom',
      result: V3_SPF_RESULT[result],
      pass: result === 'pass' ? [r.domain] : [],
    }
  },
})

const STATUS_RANK: readonly Result[] = ['pass', 'fail', 'policy', 'permerror', 'temperror', 'neutral']

/** Pass when any signature passes, else the worst result; `none` for no signature. */
function overall(results: readonly { readonly result: Result }[]): Result {
  for (const rank of STATUS_RANK) if (results.some((s) => s.result === rank)) return rank
  return 'none'
}

/**
 * DKIM verify (RFC 6376, RFC 8463 Ed25519), every signature. Findings: `result` (pass when any signature passes, else
 * the worst), `pass` and `fail` (signing domains), `signatures` (count).
 */
export const dkimCheck = defineCheck<
  { result: Result; pass: string[]; fail: string[]; signatures: number },
  'body',
  AuthConfig,
  'data_post'
>({
  name: 'dkim',
  when: (ctx) => !skipForRelay(ctx, ctx.config.skip),
  phase: 'data_post',
  needs: ['body'],
  config: config('dkim.ini'),
  async run(ctx, { body }) {
    const r = await verifyDkim(ctx.txn, body, options(ctx))
    const results = r.results.map((s) => ({ result: norm(s.status.result), domain: s.signingDomain ?? '' }))
    return {
      result: overall(results),
      pass: results.filter((s) => s.result === 'pass').map((s) => s.domain),
      fail: results.filter((s) => s.result !== 'pass').map((s) => s.domain),
      signatures: results.length,
    }
  },
})

/** ARC verify (RFC 8617), no sealing: ARC is going Historic. Findings: `result`, `instance` (0 for no chain). */
export const arcCheck = defineCheck<{ result: Result; instance: number }, 'body', AuthConfig, 'data_post'>({
  name: 'arc',
  when: (ctx) => !skipForRelay(ctx, ctx.config.skip),
  phase: 'data_post',
  needs: ['body'],
  config: config('arc.ini'),
  async run(ctx, { body }) {
    const r = await verifyArc(ctx.txn, body, ctx.remote.ip, options(ctx))
    return { result: norm(r.status.result), instance: typeof r.i === 'number' ? r.i : 0 }
  },
})

export type DmarcAction = 'none' | 'quarantine' | 'reject'

/**
 * DMARC (RFC 9989) with the DNS Tree Walk. Findings: `result`, `policy` (the effective policy: `t=y` already one level
 * lower), `domain` (Organizational Domain), `from` (Author Domain), and `disposition` (RFC 9990's word): the policy
 * when DMARC failed, else `none`. Defaults: `disposition=reject` rejects with 550 5.7.1, `result=temperror` tempfails;
 * `disposition=quarantine` goes to Junk through the `junk` policy and the `deliver_classify` step.
 */
export const dmarcCheck = defineCheck<
  { result: Result; policy: string; domain: string; from: string; disposition: DmarcAction },
  'body',
  AuthConfig,
  'data_post'
>({
  name: 'dmarc',
  when: (ctx) => !skipForRelay(ctx, ctx.config.skip),
  phase: 'data_post',
  needs: ['body'],
  config: config('dmarc.ini'),
  defaults: {
    'disposition=reject': 'reject 550 5.7.1 Rejected by the DMARC policy of the sender domain',
    'result=temperror': 'tempfail 451 4.7.5 DMARC lookup failed, try again later',
  },
  async run(ctx, { body }) {
    // as v3's spf: a private client is in no SPF record, so SPF could only fail it
    const spf = ctx.remote.isPrivate ? null : spfInput(ctx)
    const { result: r, reason } = await verifyDmarc(ctx.txn, body, spf, options(ctx))
    if (!r) return { result: 'permerror', policy: 'none', domain: '', from: reason ?? '', disposition: 'none' }
    const result = norm(r.status.result)
    const policy = r.policy ?? 'none'
    const disposition: DmarcAction =
      result === 'fail' && (policy === 'reject' || policy === 'quarantine') ? policy : 'none'
    return { result, policy, domain: r.domain, from: r.status.header?.from ?? '', disposition }
  },
})
