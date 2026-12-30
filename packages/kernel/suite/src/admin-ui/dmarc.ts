import { ApiError, type ApiClient, seg } from './api.ts'

/** The shapes of the DMARC routes of the directory API (`src/auth/web/dmarc-admin.ts`), as JSON. */

export const PERIODS = [7, 30, 90] as const
export type Period = (typeof PERIODS)[number]

export interface DmarcDay {
  /** UTC date of the report's end, `2026-12-30`. */
  readonly day: string
  readonly messages: number
  readonly aligned: number
  readonly failing: number
}

export interface DmarcSummary {
  readonly domain: string
  readonly days: number
  readonly since: number
  readonly reports: number
  readonly messages: number
  readonly aligned: number
  readonly failing: number
  readonly unknown: number
  /** In percent, one decimal; null when no message has a known result. */
  readonly alignedPercent: number | null
  readonly dkimAligned: number
  readonly spfAligned: number
  readonly dispositions: { readonly none: number; readonly quarantine: number; readonly reject: number; readonly unknown: number }
  readonly byDay: readonly DmarcDay[]
  readonly reporters: readonly { readonly org: string; readonly reports: number; readonly messages: number }[]
}

export interface DmarcSource {
  readonly ip: string
  readonly messages: number
  readonly dkimAligned: number
  readonly spfAligned: number
  readonly aligned: number
  readonly failing: number
  readonly headerFrom: readonly string[]
  readonly reporters: readonly string[]
  readonly firstSeen: number
  readonly lastSeen: number
}

export interface DmarcReportListing {
  readonly id: string
  readonly domain: string
  readonly org: string
  readonly reportId: string
  readonly begin: number
  readonly end: number
  readonly p: string
  readonly receivedAt: number
  readonly authenticated: boolean
  readonly messages: number
}

export interface DmarcAuthResult {
  readonly kind: 'dkim' | 'spf'
  readonly domain: string
  readonly result: string | null
  readonly selector: string | null
}

export interface DmarcRecord {
  readonly seq: number
  readonly sourceIp: string
  readonly count: number
  readonly disposition: string | null
  readonly dkimAligned: boolean | null
  readonly spfAligned: boolean | null
  readonly headerFrom: string | null
  readonly reason: string | null
  readonly envelopeFrom: string | null
  readonly auth: readonly DmarcAuthResult[]
}

export interface DmarcReport extends DmarcReportListing {
  readonly email: string | null
  readonly adkim: string | null
  readonly aspf: string | null
  readonly sp: string | null
  readonly pct: number | null
  readonly records: readonly DmarcRecord[]
}

/** `directory/domains/:name/dmarc/...`: the operator and the tenant admin of the domain's tenant. */
export class DmarcApi {
  readonly #api: ApiClient
  constructor(api: ApiClient) {
    this.#api = api
  }

  #of = (domain: string) => `/directory/domains/${seg(domain)}/dmarc`

  /** Whether the server reads reports (`dmarc_reports.ini`); null where the directory keeps no reports (LDAP only). */
  enabled = async (): Promise<boolean | null> => {
    try {
      return (await this.#api.get<{ enabled: boolean }>('/directory/dmarc')).enabled
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null
      throw err
    }
  }
  summary = (domain: string, days: number): Promise<DmarcSummary> =>
    this.#api.get(`${this.#of(domain)}/summary?days=${days}`)
  sources = async (domain: string, days: number, limit = 100): Promise<readonly DmarcSource[]> =>
    (await this.#api.get<{ items: DmarcSource[] }>(`${this.#of(domain)}/sources?days=${days}&limit=${limit}`)).items
  reports = (domain: string, before?: string): Promise<{ items: readonly DmarcReportListing[]; next: string | null }> =>
    this.#api.get(`${this.#of(domain)}/reports?limit=25${before ? `&before=${seg(before)}` : ''}`)
  report = (domain: string, id: string): Promise<DmarcReport> => this.#api.get(`${this.#of(domain)}/reports/${seg(id)}`)
}

const DAY_MS = 86_400_000

/** The UTC dates of the last `days` days, oldest first, ending on the date of `now`. */
export function lastDays(days: number, now: number): string[] {
  return Array.from({ length: days }, (_, i) => new Date(now - (days - 1 - i) * DAY_MS).toISOString().slice(0, 10))
}

/** A report's period as dates: `2026-12-29`, or `2026-12-29 → 2026-12-31` when it spans days (it ends at the last second of its last day). */
export function periodText(begin: number, end: number): string {
  const first = new Date(begin).toISOString().slice(0, 10)
  const last = new Date(Math.max(begin, end - 1)).toISOString().slice(0, 10)
  return first === last ? first : `${first} → ${last}`
}

export interface ChartDay {
  readonly day: string
  readonly aligned: number
  readonly failing: number
  readonly unknown: number
}

/** One entry for each of the last `days` days; a day without reports is zero. */
export function chartDays(byDay: readonly DmarcDay[], days: number, now: number): ChartDay[] {
  const seen = new Map(byDay.map((d) => [d.day, d]))
  return lastDays(days, now).map((day) => {
    const d = seen.get(day)
    return d
      ? { day, aligned: d.aligned, failing: d.failing, unknown: Math.max(0, d.messages - d.aligned - d.failing) }
      : { day, aligned: 0, failing: 0, unknown: 0 }
  })
}

/** Share of the messages whose results are known (aligned or failing), in percent with one decimal; null for none. */
export function knownShare(count: number, s: Pick<DmarcSummary, 'aligned' | 'failing'>): number | null {
  const known = s.aligned + s.failing
  return known === 0 ? null : Math.round((count / known) * 1000) / 10
}

export type SourceSort = 'messages' | 'failing' | 'lastSeen'

/** The sources the list shows: only the failing ones when asked, sorted by the column (most first; ties by IP). */
export function listSources(items: readonly DmarcSource[], sort: SourceSort, failingOnly: boolean): DmarcSource[] {
  return items
    .filter((s) => !failingOnly || s.failing > 0)
    .toSorted((a, b) => b[sort] - a[sort] || b.messages - a.messages || (a.ip < b.ip ? -1 : a.ip > b.ip ? 1 : 0))
}

/** The `rua` addresses of a DMARC record, without the `!size` limit: `rua=mailto:a@x!10m,mailto:b@y` -> a@x, b@y. */
export function ruaAddresses(record: string): string[] {
  const tag = /(?:^|;)\s*rua\s*=\s*([^;]*)/i.exec(record)?.[1] ?? ''
  const out: string[] = []
  for (const uri of tag.split(',')) {
    const m = /^\s*mailto:([^!\s]+)/i.exec(uri)
    if (!m) continue
    try {
      out.push(decodeURIComponent(m[1] as string))
    } catch {
      out.push(m[1] as string)
    }
  }
  return out
}
