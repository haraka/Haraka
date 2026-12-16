import { createHash, X509Certificate } from 'node:crypto'
import { type ClientSettings, mtaStsId, mtaStsPolicy } from '#autoconfig'
import type { OnboardConfig } from './config.ts'
import { type DkimKeyFile, dkimRecordValue } from './dkim.ts'

export type RecordType = 'MX' | 'TXT' | 'CNAME' | 'SRV' | 'TLSA' | 'A' | 'AAAA'

/** One record to publish, in presentation form (docs/reference/onboard-api.md). */
export interface DnsRecord {
  readonly id: string
  readonly type: RecordType
  readonly name: string
  readonly value: string
  readonly ttl: number
  readonly purpose: string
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
  const add = (r: Omit<DnsRecord, 'ttl'>) => out.push({ ...r, ttl })
  const mx = mxHosts(i)
  for (const [n, host] of mx.entries())
    add({
      id: n === 0 ? 'mx' : `mx:${host}`,
      type: 'MX',
      name: d,
      value: `${10 * (n + 1)} ${host}`,
      purpose: 'Delivers mail for the domain to this server',
      required: true,
    })
  const hosts = [...new Set([...mx, c.host])]
  for (const host of hosts) {
    for (const ip of i.config.main.ipv4)
      add({ id: `a:${host}:${ip}`, type: 'A', name: host, value: ip, purpose: `Address of ${host}`, required: true })
    for (const ip of i.config.main.ipv6)
      add({
        id: `aaaa:${host}:${ip}`,
        type: 'AAAA',
        name: host,
        value: ip,
        purpose: `IPv6 address of ${host}`,
        required: true,
      })
  }
  add({
    id: 'spf',
    type: 'TXT',
    name: d,
    value: spfValue(i),
    purpose: 'SPF: which hosts may send as the domain',
    required: true,
  })
  const now = i.now ?? Date.now()
  const purpose = (k: DkimKeyFile) =>
    k.state === 'active'
      ? 'DKIM public key of the signing key'
      : k.state === 'pending'
        ? 'DKIM public key of the next key (rotation)'
        : `DKIM public key of a retired key: mail signed with it is still being verified; keep it until ${new Date(k.keepUntil as number).toISOString()}`
  for (const k of i.dkim.filter((k) => k.state !== 'retired' || (k.keepUntil ?? 0) > now))
    add({
      id: `dkim:${k.selector}`,
      type: 'TXT',
      name: `${k.selector}._domainkey.${d}`,
      value: dkimRecordValue(k.algorithm, k.publicKey),
      purpose: purpose(k),
      required: k.state !== 'pending',
    })
  const rua = `mailto:${reportAddress(i)}`
  const dm = i.config.dmarc
  add({
    id: 'dmarc',
    type: 'TXT',
    name: `_dmarc.${d}`,
    value: `v=DMARC1; p=${dm.policy}; adkim=${dm.adkim}; aspf=${dm.aspf}; rua=${rua}`,
    purpose: 'DMARC: what receivers do with mail that fails SPF and DKIM alignment',
    required: true,
  })
  const policy = mtaStsPolicy(c.mtaSts)
  if (policy !== null) {
    add({
      id: 'mta-sts',
      type: 'TXT',
      name: `_mta-sts.${d}`,
      value: `v=STSv1; id=${mtaStsId(policy)}`,
      purpose: 'MTA-STS: senders must use verified TLS to the MX hosts',
      required: false,
    })
    add({
      id: 'mta-sts-host',
      type: 'CNAME',
      name: `mta-sts.${d}`,
      value: c.host,
      purpose: 'Serves the MTA-STS policy over HTTPS (the certificate must name this host)',
      required: false,
    })
  }
  add({
    id: 'tls-rpt',
    type: 'TXT',
    name: `_smtp._tls.${d}`,
    value: `v=TLSRPTv1; rua=${rua}`,
    purpose: 'TLS-RPT: where senders report TLS failures',
    required: false,
  })
  const srv = (id: string, service: string, port: number, host: string, purpose: string) =>
    add({
      id: `srv:${id}`,
      type: 'SRV',
      name: `_${service}._tcp.${d}`,
      value: `0 1 ${port} ${host}`,
      purpose,
      required: false,
    })
  // RFC 6186 §4: target "." says the service is not offered; RFC 8314 §5.1 prefers implicit TLS
  const none = (id: string, service: string, purpose: string) =>
    add({ id: `srv:${id}`, type: 'SRV', name: `_${service}._tcp.${d}`, value: '0 0 0 .', purpose, required: false })
  const implicit = c.submission.find((e) => e.tls === 'implicit')
  const starttls = c.submission.find((e) => e.tls === 'starttls')
  if (implicit) srv('submissions', 'submissions', implicit.port, implicit.host, 'Mail clients: submission over TLS')
  if (starttls) srv('submission', 'submission', starttls.port, starttls.host, 'Mail clients: submission with STARTTLS')
  if (c.imap?.tls === 'implicit') {
    srv('imaps', 'imaps', c.imap.port, c.imap.host, 'Mail clients: IMAP over TLS')
    none('imap', 'imap', 'Mail clients: no cleartext IMAP')
  } else if (c.imap) srv('imap', 'imap', c.imap.port, c.imap.host, 'Mail clients: IMAP with STARTTLS')
  if (c.pop3?.tls === 'implicit') {
    srv('pop3s', 'pop3s', c.pop3.port, c.pop3.host, 'Mail clients: POP3 over TLS')
    none('pop3', 'pop3', 'Mail clients: no cleartext POP3')
  } else if (c.pop3) srv('pop3', 'pop3', c.pop3.port, c.pop3.host, 'Mail clients: POP3 with STARTTLS')
  if (c.jmap) {
    const u = new URL(c.jmap)
    srv('jmap', 'jmap', Number(u.port || 443), u.hostname, 'JMAP clients (RFC 8620 §2.2)')
  }
  if (c.dav) {
    // RFC 6764 §3–4: the SRV names the host and port, a TXT `path=` at the same name the context path
    for (const [kind, what] of [
      ['caldav', 'Calendar clients (CalDAV)'],
      ['carddav', 'Contacts clients (CardDAV)'],
    ] as const) {
      const service = c.dav.secure ? `${kind}s` : kind
      srv(service, service, c.dav.port, c.dav.host, `${what}, RFC 6764`)
      add({
        id: `txt:${service}`,
        type: 'TXT',
        name: `_${service}._tcp.${d}`,
        value: `path=${c.dav.path}`,
        purpose: `${what}: the context path`,
        required: false,
      })
      if (c.dav.secure) none(kind, kind, `${what}: no cleartext ${kind === 'caldav' ? 'CalDAV' : 'CardDAV'}`)
    }
  }
  add({
    id: 'autoconfig',
    type: 'CNAME',
    name: `autoconfig.${d}`,
    value: c.host,
    purpose: 'Thunderbird autoconfiguration',
    required: false,
  })
  add({
    id: 'autodiscover',
    type: 'CNAME',
    name: `autodiscover.${d}`,
    value: c.host,
    purpose: 'Outlook Autodiscover',
    required: false,
  })
  srv('autodiscover', 'autodiscover', c.httpsPort, c.host, 'Outlook Autodiscover')
  if (i.config.dane.enabled) {
    for (const host of mx) {
      const pem = i.certificates?.get(host)
      if (pem)
        add({
          id: `tlsa:${host}`,
          type: 'TLSA',
          name: `_25._tcp.${host}`,
          value: tlsaValue(pem),
          purpose: 'DANE: the MX certificate key (needs DNSSEC; update before the key changes)',
          required: false,
        })
    }
  }
  return out
}
