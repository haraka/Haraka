import { randomUUID } from 'node:crypto'
import { createServiceRef } from '#core'
import type { TlsAttempt, TlsFailureType, TlsPolicy } from '#queue'
import { tlsaStrings } from './dane.ts'

/** One TLS session result for one recipient domain, as RFC 8460 §4.3 counts them. */
export interface TlsRptEvent {
  readonly domain: string
  readonly policy: TlsPolicy | null
  readonly policyText?: readonly string[]
  readonly attempt: TlsAttempt
  readonly sendingIp?: string
}

/** RFC 8460 §4.4 JSON report. */
export interface TlsRptReport {
  readonly 'organization-name': string
  readonly 'date-range': { readonly 'start-datetime': string; readonly 'end-datetime': string }
  readonly 'contact-info': string
  readonly 'report-id': string
  readonly policies: readonly {
    readonly policy: {
      readonly 'policy-type': 'sts' | 'tlsa' | 'no-policy-found'
      readonly 'policy-string'?: readonly string[]
      readonly 'policy-domain': string
      readonly 'mx-host'?: readonly string[]
    }
    readonly summary: {
      readonly 'total-successful-session-count': number
      readonly 'total-failure-session-count': number
    }
    readonly 'failure-details'?: readonly {
      readonly 'result-type': TlsFailureType
      readonly 'sending-mta-ip'?: string
      readonly 'receiving-mx-hostname': string
      readonly 'receiving-ip'?: string
      readonly 'failed-session-count': number
    }[]
  }[]
}

interface Bucket {
  readonly type: 'sts' | 'tlsa' | 'no-policy-found'
  readonly policyText?: readonly string[]
  readonly mx?: readonly string[]
  ok: number
  failed: number
  readonly failures: Map<string, { type: TlsFailureType; sending?: string; mx: string; ip: string; count: number }>
}

/**
 * Collects TLS results per recipient domain and policy for TLS-RPT (RFC 8460). Cleartext deliveries without a policy
 * count as neither success nor failure, as the RFC counts only sessions under a policy or with attempted TLS.
 */
export class TlsReportCollector {
  readonly #domains = new Map<string, Map<string, Bucket>>()
  #since: number

  constructor(now = Date.now()) {
    this.#since = now
  }

  record(event: TlsRptEvent): void {
    const { attempt } = event
    if (attempt.result === 'cleartext' && !attempt.failure) return
    const sts = event.policy?.mtaSts
    const dane = event.policy?.mode === 'dane' ? event.policy.dane : undefined
    const type = dane ? 'tlsa' : sts ? 'sts' : 'no-policy-found'
    const key = dane ? `tlsa:${attempt.mx}` : sts ? `sts:${sts.id}` : type
    let byPolicy = this.#domains.get(event.domain)
    if (!byPolicy) {
      byPolicy = new Map()
      this.#domains.set(event.domain, byPolicy)
    }
    let bucket = byPolicy.get(key)
    if (!bucket) {
      const policyText = dane ? tlsaStrings(dane.tlsa) : event.policyText
      bucket = {
        type,
        ...(policyText && { policyText }),
        ...(dane ? { mx: [attempt.mx] } : sts && { mx: sts.mx }),
        ok: 0,
        failed: 0,
        failures: new Map(),
      }
      byPolicy.set(key, bucket)
    }
    if (attempt.result === 'success') {
      bucket.ok++
      return
    }
    bucket.failed++
    const type2 = attempt.failure ?? 'validation-failure'
    const fkey = `${type2}|${attempt.mx}|${attempt.ip}`
    const f = bucket.failures.get(fkey)
    if (f) f.count++
    else
      bucket.failures.set(fkey, {
        type: type2,
        ...(event.sendingIp && { sending: event.sendingIp }),
        mx: attempt.mx,
        ip: attempt.ip,
        count: 1,
      })
  }

  domains(): readonly string[] {
    return [...this.#domains.keys()]
  }

  /** The report for one domain since the last `reset`. */
  report(domain: string, org: { readonly name: string; readonly contact: string }, now = Date.now()): TlsRptReport {
    const byPolicy = this.#domains.get(domain) ?? new Map<string, Bucket>()
    return {
      'organization-name': org.name,
      'date-range': {
        'start-datetime': new Date(this.#since).toISOString(),
        'end-datetime': new Date(now).toISOString(),
      },
      'contact-info': org.contact,
      'report-id': `${new Date(this.#since).toISOString()}_${domain}_${randomUUID()}`,
      policies: [...byPolicy.values()].map((b) => ({
        policy: {
          'policy-type': b.type,
          ...(b.policyText && { 'policy-string': b.policyText }),
          'policy-domain': domain,
          ...(b.mx && { 'mx-host': b.mx }),
        },
        summary: { 'total-successful-session-count': b.ok, 'total-failure-session-count': b.failed },
        ...(b.failures.size && {
          'failure-details': [...b.failures.values()].map((f) => ({
            'result-type': f.type,
            ...(f.sending && { 'sending-mta-ip': f.sending }),
            'receiving-mx-hostname': f.mx,
            'receiving-ip': f.ip,
            'failed-session-count': f.count,
          })),
        }),
      })),
    }
  }

  /** The results so far, in a collector of their own; this one starts a new period at `now`. */
  cut(now = Date.now()): TlsReportCollector {
    const period = new TlsReportCollector(this.#since)
    for (const [domain, buckets] of this.#domains) period.#domains.set(domain, buckets)
    this.reset(now)
    return period
  }

  /** Starts a new report period (RFC 8460 reports cover one UTC day). */
  reset(now = Date.now()): void {
    this.#domains.clear()
    this.#since = now
  }
}

export const tlsReportsServiceRef = createServiceRef<TlsReportCollector>('outbound.tlsReports')
