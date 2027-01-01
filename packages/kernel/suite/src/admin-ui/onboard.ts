import { currentLocale, formatDate, type Translator } from 'haraka/i18n'
import { ApiError, type ApiClient, seg } from './api.ts'
import type { DomainStatus } from './dns-status.ts'
import { adminDns } from './dns.i18n.ts'
import { onboard } from './onboard.i18n.ts'
import { type OnboardText, renderOnboard } from './onboard-text.ts'

/** The onboard admin API (docs/reference/onboard-api.md), mounted at `/api/v1/onboard`. */
export type RecordType = 'MX' | 'TXT' | 'CNAME' | 'SRV' | 'TLSA' | 'A' | 'AAAA'

export interface DnsRecord {
  readonly id: string
  readonly type: RecordType
  /** FQDN without the trailing dot. */
  readonly name: string
  /** Presentation form; TXT unquoted. */
  readonly value: string
  readonly ttl: number
  /** English; show `describeOnboard(purposeText)`. */
  readonly purpose: string
  readonly purposeText?: OnboardText
  readonly required: boolean
}

/**
 * `unknown`: a lookup failed, so the check could not tell. `error`: an HTTPS probe could not connect. A record the
 * zone's name servers have right is `ok` whatever resolver caches still hold.
 */
export type CheckStatus = 'ok' | 'missing' | 'wrong' | 'warn' | 'error' | 'unknown'

/** One source's view of a record: the zone's name servers or one resolver. */
export interface SourceView {
  readonly kind: 'authority' | 'resolver'
  /** The zone (authority) or the resolver's address; empty for the server's system resolvers. */
  readonly name: string
  /** A resolver on this machine, which keeps a cache of its own. */
  readonly local: boolean
  readonly sight: 'seen' | 'missing' | 'wrong' | 'unknown'
  readonly found: readonly string[]
  /** `seen` without a lookup showing it now: an independent resolver showed it earlier. */
  readonly memory?: { readonly by: string; readonly at: string }
  /** Seconds the resolver may still answer "no such record" from its cache. */
  readonly cachedFor?: number
  readonly failure?: { readonly lookup: string; readonly code: string; readonly message: string }
}

export interface DoctorCheck {
  readonly id: string
  readonly status: CheckStatus
  readonly expected?: DnsRecord
  readonly found: readonly string[]
  /** What is wrong, why it matters and what to set, in English; show `describeOnboard(text)` when there is one. */
  readonly message: string
  /** Absent for an `ok` check, and in reports saved by an older version. */
  readonly text?: OnboardText
  /** The exact value to set, when there is one. */
  readonly fix?: string
  /** A failing required check (or reverse DNS) fails the report; others are advice. */
  readonly required: boolean
  /** What each source saw, when they did not all see the record. */
  readonly sources?: readonly SourceView[]
  /** A record check: the name servers have it right and an independent resolver has shown it lately. */
  readonly visible?: boolean
  /** Resolvers still serve the old answer for about this many minutes. The check itself is right. */
  readonly propagation?: { readonly minutes: number }
}

export interface DoctorReport {
  readonly domain: string
  readonly checkedAt: string
  /** No required check failed or could not be checked. */
  readonly ok: boolean
  readonly checks: readonly DoctorCheck[]
  /** With a record not yet visible: how long resolvers may cache "no record" in the zone, in seconds. */
  readonly negativeTtl?: number
  /** With a record not yet visible: when the records were published through this server. */
  readonly publishedAt?: string
}

/** The certificate of a client host name (`mta-sts.`, `autoconfig.`, `autodiscover.`). */
export interface HostCertificate {
  readonly name: string
  readonly status: 'waiting' | 'ordering' | 'issued' | 'failed'
  /** The CA's text for the last failed order. */
  readonly error?: string
  /** The ACME error name of that failure (`dns`, `connection`, `rateLimited`, …). */
  readonly problem?: string
  /** When the server orders again by itself (ISO). */
  readonly retryAt?: string
}

export interface DnsHostProvider {
  readonly id: string
  readonly name: string
  readonly docs: string
  /** Onboard can publish the records through this host's API. */
  readonly publish: boolean
}

export interface DnsHost {
  readonly zone: string | null
  readonly primary: string | null
  readonly nameservers: readonly string[]
  readonly provider: DnsHostProvider | null
}

export type ChangeKind = 'create' | 'update' | 'unchanged' | 'conflict' | 'manual'

export interface RecordSet {
  readonly name: string
  readonly type: string
  readonly ttl: number
  readonly values: readonly string[]
}

/** One record of a publish preview; a `conflict` is written only when accepted. */
export interface PlannedChange {
  readonly id: string
  readonly kind: ChangeKind
  readonly record: DnsRecord
  readonly found: readonly string[]
  /** What is written: the record's value, or a merge (SPF). */
  readonly value: string
  readonly replaces: readonly string[]
  readonly removes: readonly RecordSet[]
  /** English; show `describeOnboard(text)` when there is one. */
  readonly reason: string
  readonly text?: OnboardText
}

export interface PublishInfo {
  readonly host: DnsHost
  /** Stored credentials, without secrets; null when none are stored. */
  readonly credentials: Readonly<Record<string, string>> | null
  /** Route 53's least-privilege IAM policy. */
  readonly policy: string | null
}

export interface PublishPreview {
  readonly zone: string
  readonly provider: 'route53' | 'cloudflare'
  readonly changes: readonly PlannedChange[]
}

export interface PublishResult extends PublishPreview {
  readonly applied: { readonly upserts: readonly RecordSet[]; readonly deletes: readonly RecordSet[] }
  readonly report: DoctorReport
}

export type ProviderCredentialsInput =
  | { provider: 'route53'; mode: 'keys'; accessKeyId: string; secretAccessKey: string; hostedZoneId?: string }
  | { provider: 'route53'; mode: 'role'; hostedZoneId?: string }
  | { provider: 'cloudflare'; token: string }

export type DkimAlgorithm = 'rsa-sha256' | 'ed25519-sha256'

export interface DkimKey {
  readonly selector: string
  readonly algorithm: DkimAlgorithm
  readonly bits?: number
  readonly state: 'active' | 'pending' | 'retired'
  readonly createdAt: string
  /** A retired key, and its record, stay until then (`onboard.ini [dkim] retire_after`). */
  readonly keepUntil?: string
  readonly record: DnsRecord
}

export interface Certificate {
  readonly names: readonly string[]
  readonly notAfter: string
  readonly issuer: string
  readonly source: 'acme' | 'file'
}

export interface AcmeOrder {
  readonly id: string
  readonly names: readonly string[]
  readonly status: 'pending' | 'ready' | 'valid' | 'invalid'
  readonly error?: string
  readonly createdAt: string
}

/** One sending address on one DNS blocklist (`/onboard/blocklists`). */
export interface BlocklistRow {
  readonly address: string
  readonly list: string
  /** `listed` and `clean` hold until a later answer says otherwise; `unknown`: never answered. */
  readonly status: 'listed' | 'clean' | 'unknown'
  readonly answers: readonly string[]
  /** What each answer means, where the list says. */
  readonly meanings: readonly (string | null)[]
  /** Why the latest check could not tell; null when it could. */
  readonly unchecked: string | null
  /** `unchecked` as a message code; null when it could tell, and for state saved by an older version. */
  readonly uncheckedText?: OnboardText | null
  /** `meanings` as message codes, by answer. */
  readonly meaningTexts?: readonly (OnboardText | null)[]
  readonly checkedAt: string
  readonly listedSince: string | null
  readonly mutedUntil: string | null
  readonly delist: string | null
}

export interface BlocklistStatus {
  /** `onboard.ini [dnsbl] enabled`. */
  readonly enabled: boolean
  /** A Spamhaus DQS key is set. */
  readonly dqs: boolean
  /** The single public sending addresses checked, at most 32. */
  readonly addresses: readonly string[]
  readonly skipped: readonly { readonly value: string; readonly reason: string }[]
  /** Configured addresses past the 32 checked. */
  readonly more: number
  readonly lists: readonly { zone: string; ipv4: boolean; ipv6: boolean; delist: string | null }[]
  readonly results: readonly BlocklistRow[]
  readonly checkedAt: string | null
}

export type MuteDays = 1 | 7 | 30

export class OnboardApi {
  readonly #api: ApiClient
  constructor(api: ApiClient) {
    this.#api = api
  }

  #domain = (d: string) => `/onboard/domains/${seg(d)}`
  #running: Promise<boolean> | undefined

  /**
   * Without the service nothing serves `/api/v1/onboard`, so every route is a 404. `dns-status` answers every caller who
   * manages domains; `/readyz` names its checks to operators only. One probe per session: a failed one is asked again.
   */
  running = (): Promise<boolean> => {
    this.#running ??= this.dnsStatus().then(
      () => true,
      (err: unknown) => {
        if (err instanceof ApiError && err.status > 0) return err.status !== 404
        this.#running = undefined
        throw err
      },
    )
    return this.#running
  }

  records = async (domain: string): Promise<readonly DnsRecord[]> =>
    (await this.#api.get<{ records: DnsRecord[] }>(`${this.#domain(domain)}/records`)).records
  doctor = (domain: string): Promise<DoctorReport> => this.#api.get(`${this.#domain(domain)}/doctor`)
  /** The latest scheduled (or manual) check of every domain the caller may see. */
  dnsStatus = async (): Promise<readonly DomainStatus[]> =>
    (await this.#api.get<{ domains: DomainStatus[] }>('/onboard/dns-status')).domains
  /** `acme`: whether the server orders the client host names' certificates. */
  hostCertificates = (domain: string): Promise<{ acme: boolean; names: readonly HostCertificate[] }> =>
    this.#api.get(`${this.#domain(domain)}/certificates`)
  latestReport = async (domain: string): Promise<DoctorReport | null> =>
    (await this.#api.get<{ report: DoctorReport | null }>(`${this.#domain(domain)}/report`)).report
  publishInfo = (domain: string): Promise<PublishInfo> => this.#api.get(`${this.#domain(domain)}/publish`)
  /** Checked against the DNS host before they are stored; answers the summary. */
  saveCredentials = async (domain: string, c: ProviderCredentialsInput): Promise<Readonly<Record<string, string>>> =>
    (await this.#api.put<{ credentials: Record<string, string> }>(`${this.#domain(domain)}/publish/credentials`, c))
      .credentials
  removeCredentials = (domain: string): Promise<void> => this.#api.delete(`${this.#domain(domain)}/publish/credentials`)
  previewPublish = (domain: string): Promise<PublishPreview> =>
    this.#api.post(`${this.#domain(domain)}/publish/preview`)
  /** Writes the creates and updates and the `accept`ed conflicts, then runs the check. */
  publish = (domain: string, accept: readonly string[]): Promise<PublishResult> =>
    this.#api.post(`${this.#domain(domain)}/publish`, { accept })
  dkim = async (domain: string): Promise<readonly DkimKey[]> =>
    (await this.#api.get<{ keys: DkimKey[] }>(`${this.#domain(domain)}/dkim`)).keys
  generateDkim = (domain: string, algorithm: DkimAlgorithm = 'rsa-sha256', bits?: number): Promise<DkimKey> =>
    this.#api.post(`${this.#domain(domain)}/dkim`, { algorithm, ...(bits ? { bits } : {}) })
  /** 409 `dkim-not-published` unless the TXT record resolves, or `force`. */
  activateDkim = async (domain: string, selector: string, force = false): Promise<readonly DkimKey[]> =>
    (
      await this.#api.post<{ keys: DkimKey[] }>(`${this.#domain(domain)}/dkim/${seg(selector)}/activate`, {
        ...(force ? { force } : {}),
      })
    ).keys
  deleteDkim = (domain: string, selector: string): Promise<void> =>
    this.#api.delete(`${this.#domain(domain)}/dkim/${seg(selector)}`)

  /** The server's sending addresses on the DNS blocklists: operators only. */
  blocklists = (): Promise<BlocklistStatus> => this.#api.get('/onboard/blocklists')
  /** 429 `rate-limited` within a minute of the last. */
  checkBlocklists = (): Promise<BlocklistStatus> => this.#api.post('/onboard/blocklists/check')
  muteBlocklist = (address: string, list: string, days: MuteDays): Promise<BlocklistStatus> =>
    this.#api.put('/onboard/blocklists/mutes', { address, list, days })
  unmuteBlocklist = (address: string, list: string): Promise<void> =>
    this.#api.delete(`/onboard/blocklists/mutes/${seg(address)}/${seg(list)}`)

  certificates = (): Promise<{ certificates: readonly Certificate[]; orders: readonly AcmeOrder[] }> =>
    this.#api.get('/onboard/certificates')
  orderCertificate = (names: readonly string[]): Promise<AcmeOrder> =>
    this.#api.post('/onboard/certificates', { names })
  order = (id: string): Promise<AcmeOrder> => this.#api.get(`/onboard/certificates/orders/${seg(id)}`)
}

/** Records as zone-file lines (RFC 1035 §5.1), for pasting into a DNS host that takes a zone file. */
export function zoneFile(records: readonly DnsRecord[]): string {
  return records.map((r) => `${r.name}. ${r.ttl} IN ${r.type} ${zoneValue(r)}`).join('\n')
}

/** TXT values longer than 255 octets are split into quoted strings (RFC 7208 §3.3); MX/SRV/CNAME targets get a dot. */
export function zoneValue(r: DnsRecord): string {
  if (r.type === 'TXT') {
    const chunks = r.value.match(/[\s\S]{1,255}/g) ?? ['']
    return chunks.map((c) => `"${c.replace(/["\\]/g, (m) => `\\${m}`)}"`).join(' ')
  }
  if (r.type === 'MX' || r.type === 'SRV' || r.type === 'CNAME') return /\.$/.test(r.value) ? r.value : `${r.value}.`
  return r.value
}

/** DKIM keys in the order an operator rotates them: active, then pending, then retired; newest first within each. */
export function sortKeys(keys: readonly DkimKey[]): DkimKey[] {
  const rank = { active: 0, pending: 1, retired: 2 } as const
  return [...keys].sort((a, b) => rank[a.state] - rank[b.state] || b.createdAt.localeCompare(a.createdAt))
}

/** Protocol and product names: the same in every language. */
const RECORD_NAMES: Readonly<Record<string, string>> = {
  mx: 'MX',
  a: 'A',
  aaaa: 'AAAA',
  spf: 'SPF',
  dkim: 'DKIM',
  dmarc: 'DMARC',
  'mta-sts': 'MTA-STS',
  'tls-rpt': 'TLS-RPT',
  autoconfig: 'Autoconfig',
  autodiscover: 'Autodiscover',
  srv: 'SRV',
  tlsa: 'TLSA',
}

type RecordKey = Extract<keyof typeof adminDns.en, `record.${string}`>

const RECORD_TEXT: Readonly<Record<string, RecordKey>> = {
  'mta-sts-host': 'record.mta-sts-host',
  'mta-sts-policy': 'record.mta-sts-policy',
  ptr: 'record.ptr',
  'spf-lookups': 'record.spf-lookups',
  'dmarc-dkim': 'record.dmarc-dkim',
  'apex-cname': 'record.apex-cname',
  port25: 'record.port25',
  fcrdns: 'record.fcrdns',
}

/** The record's short label, e.g. `DKIM (s202611)` for `dkim:s202611`. */
export function recordLabel(id: string): string {
  const [kind = id, arg] = id.split(':')
  const key = RECORD_TEXT[kind]
  const label = key === undefined ? (RECORD_NAMES[kind] ?? kind) : adminDns.t(key)
  return arg === undefined ? label : `${label} (${arg})`
}

/**
 * The sentence for a message code the onboard API sent (`DoctorCheck.text`, `DnsRecord.purposeText`,
 * `PlannedChange.text`, `BlocklistRow.uncheckedText` and `meaningTexts`), in the language on screen. A component passes
 * its own `useT(onboard)` so it renders again when the language changes. Dates are in UTC, as the other admin times.
 */
export const describeOnboard = (item: OnboardText, t: Translator<typeof onboard.en>['t'] = onboard.t): string =>
  renderOnboard(item, t, (iso) => formatDate(currentLocale(), iso, { timeZone: 'UTC' }))

/** A check, purpose, reason or listing text: the message code the API sent, else its English. */
export const onboardText = (
  text: OnboardText | null | undefined,
  english: string,
  t: Translator<typeof onboard.en>['t'] = onboard.t,
): string => (text ? describeOnboard(text, t) : english)
