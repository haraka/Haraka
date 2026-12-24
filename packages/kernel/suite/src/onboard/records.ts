import { createHash, X509Certificate } from 'node:crypto'
import { type ClientSettings, mtaStsId, mtaStsPolicy } from '#autoconfig'
import type { OnboardText } from '#admin-ui/onboard-text'
import type { OnboardConfig } from './config.ts'
import { type DkimKeyFile, dkimRecordValue } from './dkim.ts'
import { english, say } from './text.ts'

export type RecordType = 'MX' | 'TXT' | 'CNAME' | 'SRV' | 'TLSA' | 'A' | 'AAAA'

/** One record to publish, in presentation form (docs/reference/onboard-api.md). */
export interface DnsRecord {
  readonly id: string
  readonly type: RecordType
  readonly name: string
  readonly value: string
  readonly ttl: number
  /** One line for humans, in English; `purposeText` is the same sentence as a message code for the admin UI. */
  readonly purpose: string
  readonly purposeText: OnboardText
  readonly required: boolean
}

export interface RecordInputs {
  readonly domain: string
  readonly me: string
  readonly config: OnboardConfig
  readonly client: ClientSettings
  readonly dkim: readonly DkimKeyFile[]
  /** For the retired DKIM keys whose record must stay; default the clock. */
  readonly now?: number
  /** The certificate each MX host presents (PEM), for DANE. */
  readonly certificates?: ReadonlyMap<string, string>
}

export const mxHosts = (i: Pick<RecordInputs, 'config' | 'me'>): string[] =>
  (i.config.main.mx.length ? i.config.main.mx : [i.me]).map((h) => h.toLowerCase())

export const reportAddress = (i: Pick<RecordInputs, 'config' | 'domain'>): string =>
  i.config.main.report_address || `postmaster@${i.domain.toLowerCase()}`

export function spfValue(i: Pick<RecordInputs, 'config'>): string {
  const c = i.config
  return [
    'v=spf1',
    ...c.main.ipv4.map((ip) => `ip4:${ip}`),
    ...c.main.ipv6.map((ip) => `ip6:${ip}`),
    ...(c.main.ipv4.length || c.main.ipv6.length ? [] : ['mx']),
    ...c.spf.include.map((d) => `include:${d}`),
    c.spf.all,
  ].join(' ')
}

/** TLSA `3 1 1`: DANE-EE, SubjectPublicKeyInfo, SHA-256 (RFC 7671 §5.1 recommends it for SMTP). */
export function tlsaValue(certPem: string): string {
  const spki = new X509Certificate(certPem).publicKey.export({ type: 'spki', format: 'der' })
  return `3 1 1 ${createHash('sha256').update(spki).digest('hex')}`
}

/** Splits a long TXT value into quoted 255-byte strings, the zone-file form (RFC 1035 §3.3.14) DNS hosts expect. */
export function zoneTxt(value: string): string {
  const parts: string[] = []
  for (let i = 0; i < value.length; i += 255) parts.push(`"${value.slice(i, i + 255).replace(/["\\]/g, '\\$&')}"`)
  return parts.join(' ')
}

/** A host name in presentation form: absolute, unless it already is (SRV's "." target, RFC 2782 §2). */
const absolute = (name: string): string => (name.endsWith('.') ? name : `${name}.`)

/** One zone-file line per record. */
export function zoneFile(records: readonly DnsRecord[]): string {
  return records
    .map((r) => {
      const value =
        r.type === 'TXT'
          ? zoneTxt(r.value)
          : r.type === 'MX' || r.type === 'SRV' || r.type === 'CNAME'
            ? absolute(r.value)
            : r.value
      return `${r.name}. ${r.ttl} IN ${r.type} ${value}`
    })
    .join('\n')
}

/**
 * Every record a mail domain needs on this server: MX, SPF, DKIM (active and pending keys, retired ones until their
 * `keepUntil`), DMARC (RFC 9989),
 * MTA-STS (RFC 8461) and TLS-RPT (RFC 8460), client discovery (RFC 6186/8314 SRV, RFC 8620 JMAP SRV, RFC 6764
 * CalDAV/CardDAV SRV and TXT, autoconfig and autodiscover host names) and optional DANE TLSA (RFC 7672).
 */
export function domainRecords(i: RecordInputs): DnsRecord[] {
  const d = i.domain.toLowerCase()
  const ttl = i.config.main.ttl
  const c = i.client
  const out: DnsRecord[] = []
  const add = (r: Omit<DnsRecord, 'ttl' | 'purpose' | 'purposeText'> & { readonly text: OnboardText }) => {
    const { text, ...record } = r
    out.push({ ...record, ttl, purpose: english(text), purposeText: text })
  }
  const mx = mxHosts(i)
  for (const [n, host] of mx.entries())
    add({
      id: n === 0 ? 'mx' : `mx:${host}`,
      type: 'MX',
      name: d,
      value: `${10 * (n + 1)} ${host}`,
      text: say('purpose.mx'),
      required: true,
    })
  const hosts = [...new Set([...mx, c.host])]
  for (const host of hosts) {
    for (const ip of i.config.main.ipv4)
      add({
        id: `a:${host}:${ip}`,
        type: 'A',
        name: host,
        value: ip,
        text: say('purpose.address', { host }),
        required: true,
      })
    for (const ip of i.config.main.ipv6)
      add({
        id: `aaaa:${host}:${ip}`,
        type: 'AAAA',
        name: host,
        value: ip,
        text: say('purpose.address-ipv6', { host }),
        required: true,
      })
  }
  add({
    id: 'spf',
    type: 'TXT',
    name: d,
    value: spfValue(i),
    text: say('purpose.spf'),
    required: true,
  })
  const now = i.now ?? Date.now()
  const dkimPurpose = (k: DkimKeyFile): OnboardText =>
    k.state === 'active'
      ? say('purpose.dkim.active')
      : k.state === 'pending'
        ? say('purpose.dkim.pending')
        : say('purpose.dkim.retired', { until: { date: new Date(k.keepUntil as number).toISOString() } })
  for (const k of i.dkim.filter((k) => k.state !== 'retired' || (k.keepUntil ?? 0) > now))
    add({
      id: `dkim:${k.selector}`,
      type: 'TXT',
      name: `${k.selector}._domainkey.${d}`,
      value: dkimRecordValue(k.algorithm, k.publicKey),
      text: dkimPurpose(k),
      required: k.state !== 'pending',
    })
  const rua = `mailto:${reportAddress(i)}`
  const dm = i.config.dmarc
  add({
    id: 'dmarc',
    type: 'TXT',
    name: `_dmarc.${d}`,
    value: `v=DMARC1; p=${dm.policy}; adkim=${dm.adkim}; aspf=${dm.aspf}; rua=${rua}`,
    text: say('purpose.dmarc'),
    required: true,
  })
  const policy = mtaStsPolicy(c.mtaSts)
  if (policy !== null) {
    add({
      id: 'mta-sts',
      type: 'TXT',
      name: `_mta-sts.${d}`,
      value: `v=STSv1; id=${mtaStsId(policy)}`,
      text: say('purpose.mta-sts'),
      required: false,
    })
    add({
      id: 'mta-sts-host',
      type: 'CNAME',
      name: `mta-sts.${d}`,
      value: c.host,
      text: say('purpose.mta-sts-host'),
      required: false,
    })
  }
  add({
    id: 'tls-rpt',
    type: 'TXT',
    name: `_smtp._tls.${d}`,
    value: `v=TLSRPTv1; rua=${rua}`,
    text: say('purpose.tls-rpt'),
    required: false,
  })
  const srv = (id: string, service: string, port: number, host: string, text: OnboardText) =>
    add({
      id: `srv:${id}`,
      type: 'SRV',
      name: `_${service}._tcp.${d}`,
      value: `0 1 ${port} ${host}`,
      text,
      required: false,
    })
  // RFC 6186 §4: target "." says the service is not offered; RFC 8314 §5.1 prefers implicit TLS
  const none = (id: string, service: string, text: OnboardText) =>
    add({ id: `srv:${id}`, type: 'SRV', name: `_${service}._tcp.${d}`, value: '0 0 0 .', text, required: false })
  const implicit = c.submission.find((e) => e.tls === 'implicit')
  const starttls = c.submission.find((e) => e.tls === 'starttls')
  if (implicit) srv('submissions', 'submissions', implicit.port, implicit.host, say('purpose.srv.submissions'))
  if (starttls) srv('submission', 'submission', starttls.port, starttls.host, say('purpose.srv.submission'))
  if (c.imap?.tls === 'implicit') {
    srv('imaps', 'imaps', c.imap.port, c.imap.host, say('purpose.srv.imaps'))
    none('imap', 'imap', say('purpose.srv.imap-none'))
  } else if (c.imap) srv('imap', 'imap', c.imap.port, c.imap.host, say('purpose.srv.imap'))
  if (c.pop3?.tls === 'implicit') {
    srv('pop3s', 'pop3s', c.pop3.port, c.pop3.host, say('purpose.srv.pop3s'))
    none('pop3', 'pop3', say('purpose.srv.pop3-none'))
  } else if (c.pop3) srv('pop3', 'pop3', c.pop3.port, c.pop3.host, say('purpose.srv.pop3'))
  if (c.jmap) {
    const u = new URL(c.jmap)
    srv('jmap', 'jmap', Number(u.port || 443), u.hostname, say('purpose.srv.jmap'))
  }
  if (c.dav) {
    // RFC 6764 §3–4: the SRV names the host and port, a TXT `path=` at the same name the context path
    const texts = {
      caldav: [say('purpose.dav.caldav'), say('purpose.dav.caldav-path'), say('purpose.dav.caldav-none')],
      carddav: [say('purpose.dav.carddav'), say('purpose.dav.carddav-path'), say('purpose.dav.carddav-none')],
    } as const
    for (const kind of ['caldav', 'carddav'] as const) {
      const [srvText, pathText, noneText] = texts[kind]
      const service = c.dav.secure ? `${kind}s` : kind
      srv(service, service, c.dav.port, c.dav.host, srvText)
      add({
        id: `txt:${service}`,
        type: 'TXT',
        name: `_${service}._tcp.${d}`,
        value: `path=${c.dav.path}`,
        text: pathText,
        required: false,
      })
      if (c.dav.secure) none(kind, kind, noneText)
    }
  }
  add({
    id: 'autoconfig',
    type: 'CNAME',
    name: `autoconfig.${d}`,
    value: c.host,
    text: say('purpose.autoconfig'),
    required: false,
  })
  add({
    id: 'autodiscover',
    type: 'CNAME',
    name: `autodiscover.${d}`,
    value: c.host,
    text: say('purpose.autodiscover'),
    required: false,
  })
  srv('autodiscover', 'autodiscover', c.httpsPort, c.host, say('purpose.autodiscover'))
  if (i.config.dane.enabled) {
    for (const host of mx) {
      const pem = i.certificates?.get(host)
      if (pem)
        add({
          id: `tlsa:${host}`,
          type: 'TLSA',
          name: `_25._tcp.${host}`,
          value: tlsaValue(pem),
          text: say('purpose.tlsa'),
          required: false,
        })
    }
  }
  return out
}
