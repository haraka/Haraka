import { adminDns } from './dns.i18n.ts'
import type { DoctorCheck } from './onboard.ts'
import { recordLabel } from './onboard.ts'
import { formatRoute } from './routes.ts'
import type { OnboardText } from './onboard-text.ts'

/** A domain's latest DNS check as `/onboard/dns-status` lists it: only the checks that are not `ok`. */
export interface DomainStatus {
  readonly domain: string
  /** The domain's tenant; operators see it named on each warning. */
  readonly tenant: string | null
  readonly checkedAt: string
  readonly ok: boolean
  readonly checks: readonly DoctorCheck[]
}

/** `error`: a required record or reverse DNS is missing or wrong (red); `warn`: advice (amber). */
export type Severity = 'error' | 'warn'

export interface DnsWarning {
  readonly domain: string
  readonly tenant: string | null
  readonly check: DoctorCheck
  readonly severity: Severity
  readonly label: string
  /** The domain's DNS page with the check highlighted. */
  readonly href: string
}

const FAILING = new Set(['missing', 'wrong', 'error'])

export function severityOf(c: DoctorCheck): Severity | null {
  if (c.status === 'ok') return null
  return c.required && FAILING.has(c.status) ? 'error' : 'warn'
}

/** Every warning, the red ones first, each linking to the place to fix it. */
export function dnsWarnings(domains: readonly DomainStatus[]): DnsWarning[] {
  const out: DnsWarning[] = []
  for (const d of domains)
    for (const check of d.checks) {
      const severity = severityOf(check)
      if (severity === null) continue
      out.push({
        domain: d.domain,
        tenant: d.tenant,
        check,
        severity,
        label: recordLabel(check.id),
        href: formatRoute({ view: 'domains', id: d.domain, sub: 'dns', item: check.id }),
      })
    }
  return out.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1))
}

/** A domain's worst severity, or null when every check is `ok`. */
export function domainSeverity(d: DomainStatus): Severity | null {
  const all = d.checks.map(severityOf)
  return all.includes('error') ? 'error' : all.includes('warn') ? 'warn' : null
}

/** How many domains have red problems, and how many only amber ones. */
export function dnsCounts(domains: readonly DomainStatus[]): { failing: number; warning: number } {
  const s = domains.map(domainSeverity)
  return { failing: s.filter((x) => x === 'error').length, warning: s.filter((x) => x === 'warn').length }
}

/** The dashboard's DNS figure. No report yet (a fresh install, before the first check) is not checked, not OK. */
export function dnsSummary(domains: readonly DomainStatus[] | null): {
  readonly dot: 'dot-muted' | 'dot-error' | 'dot-warn' | 'dot-ok'
  readonly value: string
  readonly meta: string
} {
  if (domains === null || domains.length === 0)
    return { dot: 'dot-muted', value: '—', meta: adminDns.t('summary.notChecked') }
  const { failing, warning } = dnsCounts(domains)
  const ok = domains.length - failing - warning
  return {
    dot: failing ? 'dot-error' : warning ? 'dot-warn' : 'dot-ok',
    value: failing
      ? adminDns.t('summary.fix', { count: failing })
      : warning
        ? adminDns.t('summary.advice')
        : adminDns.t('summary.allOk'),
    meta: [
      adminDns.t('summary.ok', { count: ok }),
      adminDns.t('summary.failing', { count: failing }),
      adminDns.t('summary.withAdvice', { count: warning }),
    ].join(' · '),
  }
}

const REASONS: Readonly<Record<string, string>> = {
  DNS_TIMEOUT: 'check.reason.timeout',
  DNS_SERVFAIL: 'check.reason.servfail',
  DNS_REFUSED: 'check.reason.refused',
  DNS_ABORTED: 'check.reason.aborted',
}

/** Why a source's lookup failed, as a message of the onboard namespace. */
export function failureReason(failure: { readonly code: string; readonly message: string }): OnboardText {
  const code = REASONS[failure.code]
  return code ? { code, params: {} } : { code: 'check.reason.other', params: { detail: failure.message } }
}
