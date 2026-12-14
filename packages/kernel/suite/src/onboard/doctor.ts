import net, { isIP } from 'node:net'
import {
  type Cancellable,
  type DnsAnswer,
  type DnsRecordMap,
  type DnsRecordType,
  type DnsResolver,
  HarakaError,
} from 'haraka/core'
import type { AuthorityFinder } from './authority.ts'
import { mergeSpf } from './publish/plan.ts'
import type { DnsRecord } from './records.ts'
import { type PublicFetchOptions, publicFetch, readLimitedText } from 'haraka/core/public-net'

/** `pending`: the zone's name servers have the record, but resolvers still answer from a cached copy without it. */
export type CheckStatus = 'ok' | 'pending' | 'missing' | 'wrong' | 'warn' | 'error'

export interface DoctorCheck {
  readonly id: string
  readonly status: CheckStatus
  readonly expected?: DnsRecord
  readonly found: readonly string[]
  /** What is wrong, why it matters and what to set, in plain words. */
  readonly message: string
  /** The exact value to set (a record's value, a merged SPF record, the PTR name). */
  readonly fix?: string
  /** A failure of a required record or of reverse DNS makes the report fail. */
  readonly required: boolean
}

export interface DoctorReport {
  readonly domain: string
  readonly checkedAt: string
  /** No required check fails or is pending. */
  readonly ok: boolean
  readonly checks: readonly DoctorCheck[]
  /** With a pending check: how long resolvers may cache "no such record" in the zone, in seconds. */
  readonly negativeTtl?: number
}

export interface DoctorInputs {
  readonly domain: string
  readonly records: readonly DnsRecord[]
  /** The MX host names that are this server, for reverse DNS. */
  readonly mxHosts: readonly string[]
  readonly addresses: readonly string[]
  /** The MTA-STS policy this server serves; null when MTA-STS is off. */
  readonly mtaStsPolicy: string | null
  /** The CalDAV/CardDAV context URL; its host's `/.well-known/caldav|carddav` must redirect there (RFC 6764 §5). */
  readonly davUrl?: string | null
}

/**
 * Fetches `https://mta-sts.<domain>/.well-known/mta-sts.txt`; null for any failure but an answer body. `body` is null
 * when the policy is larger than 64 KiB.
 */
export type PolicyFetcher = (
  url: string,
  signal: Cancellable,
) => Promise<{ status: number; body: string | null } | null>

/** Requests a URL without following redirects; null when there is no HTTPS answer. */
export type RedirectFetcher = (
  url: string,
  signal: Cancellable,
) => Promise<{ status: number; location: string | null } | null>

export interface DoctorOptions {
  readonly dns: DnsResolver
  readonly fetchPolicy?: PolicyFetcher
  readonly fetchRedirect?: RedirectFetcher
  readonly timeoutMs?: number
  readonly now?: () => number
  /** Whether this server can open an outbound SMTP connection (port 25); no `port25` check without it. */
  readonly probePort25?: (signal: Cancellable) => Promise<boolean>
  /** Asks the zone's own name servers about the records resolvers do not show: those they have are `pending`. */
  readonly authority?: AuthorityFinder
}

const FAILING = new Set<CheckStatus>(['missing', 'wrong', 'error'])
const lower = (s: string) => s.toLowerCase().replace(/\.$/, '')

/** A required record or the reverse DNS that is missing, wrong or could not be looked up; a `pending` one is not failing. */
export const failing = (c: DoctorCheck): boolean => c.required && FAILING.has(c.status)

/** `v=DKIM1; k=rsa; p=…` → tags; names lower-cased, values trimmed, whitespace inside `p=` removed. */
export function tags(txt: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const part of txt.split(';')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    const k = part.slice(0, eq).trim().toLowerCase()
    const v = part.slice(eq + 1).trim()
    out.set(k, k === 'p' ? v.replace(/\s+/g, '') : v)
  }
  return out
}

/** The PTR name of an address (RFC 1035 §3.5, RFC 3596 §2.5). */
export function reverseName(ip: string): string {
  if (isIP(ip) === 4) return `${ip.split('.').reverse().join('.')}.in-addr.arpa`
  const [head = '', tail = ''] = ip.split('::')
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  const groups = ip.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h
  return `${[...groups.map((g) => g.padStart(4, '0')).join('')].reverse().join('.')}.ip6.arpa`
}

const MAX_POLICY_BYTES = 65_536

/**
 * The host is `mta-sts.<domain>` for a domain the request names: public addresses only, no redirects, 64 KiB cap.
 * `allow` adds non-public CIDRs (tests on loopback).
 */
export const policyFetcher =
  (allow: PublicFetchOptions = {}): PolicyFetcher =>
  async (url, signal) => {
    const res = await publicFetch(url, { signal: signal as AbortSignal }, allow).catch(() => null)
    if (res === null) return null
    try {
      return { status: res.status, body: await readLimitedText(res, MAX_POLICY_BYTES, signal) }
    } catch (err) {
      return err instanceof HarakaError && err.code === 'RESPONSE_TOO_LARGE' ? { status: res.status, body: null } : null
    }
  }

export const defaultFetchPolicy = policyFetcher()

export const defaultFetchRedirect: RedirectFetcher = async (url, signal) => {
  try {
    const res = await fetch(url, { redirect: 'manual', signal: signal as AbortSignal })
    await res.body?.cancel()
    return { status: res.status, location: res.headers.get('location') }
  } catch {
    return null
  }
}

/** Connects to `host:port` (a public MX); true once the TCP connection opens. */
export const port25Probe =
  (target: string) =>
  (signal: Cancellable): Promise<boolean> =>
    new Promise((resolve) => {
      const at = target.lastIndexOf(':')
      const socket = net.connect({ host: target.slice(0, at), port: Number(target.slice(at + 1)) })
      const done = (ok: boolean) => {
        signal?.removeEventListener('abort', abort)
        socket.destroy()
        resolve(ok)
      }
      const abort = () => done(false)
      if (signal?.aborted) return done(false)
      signal?.addEventListener('abort', abort, { once: true })
      socket.once('connect', () => done(true))
      socket.once('error', () => done(false))
    })

const normPolicy = (p: string) =>
  p
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/(?<!\s)\s*:\s*/, ': '))
    .filter(Boolean)
    .sort()
    .join('\n')

/** Resolves each record and the reverse DNS of this server, and says what is wrong and what to do. */
export async function runDoctor(
  inputs: DoctorInputs,
  opts: DoctorOptions,
  signal?: Cancellable,
): Promise<DoctorReport> {
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 5000)
  const sig = signal ? AbortSignal.any([signal as AbortSignal, timeout]) : timeout
  const q = <K extends DnsRecordType>(name: string, type: K): Promise<DnsAnswer<DnsRecordMap[K]>> =>
    opts.dns.resolve(name, type, sig)

  const check = async (r: DnsRecord): Promise<DoctorCheck> => {
    const base = { id: r.id, expected: r, required: r.required }
    try {
      return { ...base, ...(await checkRecord(r, q)) }
    } catch (err) {
      const e = err as Error & { code?: string }
      if (r.type === 'TLSA' && e.code === 'DNS_UNSUPPORTED')
        return { ...base, status: 'warn', found: [], message: `Cannot check TLSA here: ${e.message}` }
      return { ...base, status: 'error', found: [], message: `Lookup failed: ${e.message}` }
    }
  }

  const ptr = async (ip: string): Promise<DoctorCheck> => {
    const base = { id: `ptr:${ip}`, required: true }
    try {
      const names = (await q(reverseName(ip), 'PTR')).records.map(lower)
      const mx = inputs.mxHosts[0] as string
      const ask = `Ask your hosting provider (whoever gave you ${ip}) to set its PTR to ${mx}.`
      if (names.length === 0)
        return {
          ...base,
          status: 'missing',
          found: [],
          fix: mx,
          message: `${ip} has no reverse DNS (PTR): Gmail, Outlook and most receivers reject or junk mail from an address without one. ${ask}`,
        }
      const ours = names.find((n) => inputs.mxHosts.includes(n))
      if (!ours)
        return {
          ...base,
          status: 'wrong',
          found: names,
          fix: mx,
          message: `${ip} points back to ${names.join(', ')}, not ${mx}, the name this server greets with: receivers expect them to match. ${ask}${
            names.some((n) => n.endsWith('.amazonaws.com'))
              ? ` On AWS, set it on the Elastic IP: aws ec2 modify-address-attribute --allocation-id <eipalloc-...> --domain-name ${mx} (the A record of ${mx} must point to ${ip} first).`
              : ''
          }`,
        }
      const forward = await q(ours, isIP(ip) === 4 ? 'A' : 'AAAA')
      if (!forward.records.includes(ip))
        return {
          ...base,
          status: 'wrong',
          found: names,
          fix: ip,
          message: `${ours} does not resolve back to ${ip}: receivers check that reverse and forward DNS agree. Set ${isIP(ip) === 4 ? 'A' : 'AAAA'} ${ours} ${ip}.`,
        }
      return { ...base, status: 'ok', found: names, message: '' }
    } catch (err) {
      return { ...base, status: 'error', found: [], message: `Lookup failed: ${(err as Error).message}` }
    }
  }

  const policy = async (): Promise<DoctorCheck> => {
    const base = { id: 'mta-sts-policy', required: false }
    const url = `https://mta-sts.${inputs.domain}/.well-known/mta-sts.txt`
    const got = await (opts.fetchPolicy ?? defaultFetchPolicy)(url, sig)
    if (got === null)
      return { ...base, status: 'error', found: [], message: `${url} is not reachable over verified HTTPS` }
    if (got.status !== 200) return { ...base, status: 'wrong', found: [], message: `${url} answered ${got.status}` }
    if (got.body === null)
      return { ...base, status: 'wrong', found: [], message: `${url} serves a policy larger than 64 KiB` }
    if (normPolicy(got.body) !== normPolicy(inputs.mtaStsPolicy as string))
      return { ...base, status: 'wrong', found: [got.body], message: `${url} serves a different policy` }
    return { ...base, status: 'ok', found: [got.body], message: '' }
  }

  const wellKnown = async (kind: 'caldav' | 'carddav', davUrl: string): Promise<DoctorCheck> => {
    const base = { id: `well-known:${kind}`, required: false }
    const url = new URL(`/.well-known/${kind}`, davUrl).href
    const got = await (opts.fetchRedirect ?? defaultFetchRedirect)(url, sig)
    if (got === null)
      return { ...base, status: 'error', found: [], message: `${url} is not reachable over verified HTTPS` }
    const target = got.location === null ? null : new URL(got.location, url).href
    const found = target === null ? [] : [target]
    if (got.status < 300 || got.status > 399 || target === null)
      return {
        ...base,
        status: 'wrong',
        found,
        message: `${url} answered ${got.status}; it must redirect to ${davUrl}`,
      }
    if (target !== davUrl)
      return { ...base, status: 'wrong', found, message: `${url} redirects to ${target}; expected ${davUrl}` }
    return { ...base, status: 'ok', found, message: '' }
  }

  const port25 = async (probe: NonNullable<DoctorOptions['probePort25']>): Promise<DoctorCheck> => {
    const open = await probe(sig)
    return {
      id: 'port25',
      required: false,
      status: open ? 'ok' : 'warn',
      found: [],
      message: open
        ? ''
        : 'Outbound port 25 looks blocked: this server could not connect to a public mail server. Mail to other domains stays queued until it opens. Most clouds block it for new accounts (AWS: request removal of the email sending limitation; Google Cloud never opens it): ask your hosting provider.',
    }
  }

  /** Re-checks the unseen records on the zone's name servers; the ones published there wait only for caches. */
  const published = async (recordChecks: DoctorCheck[]): Promise<number | undefined> => {
    const unseen = recordChecks.flatMap((c, i) => (c.status === 'missing' || c.status === 'wrong' ? [i] : []))
    if (unseen.length === 0 || !opts.authority) return undefined
    const authority = await opts.authority(inputs.domain, sig).catch(() => null)
    if (!authority) return undefined
    const aq = <K extends DnsRecordType>(name: string, type: K) => authority.dns.resolve(name, type, sig)
    const inZone = (name: string) => name === authority.zone || name.endsWith(`.${authority.zone}`)
    let pending = false
    for (const i of unseen) {
      const r = inputs.records[i] as DnsRecord
      const c = recordChecks[i] as DoctorCheck
      if (!inZone(r.name)) continue
      const there = await checkRecord(r, aq).catch(() => null)
      if (there?.status !== 'ok' && there?.status !== 'warn') continue
      pending = true
      const wait = c.status === 'missing' ? authority.negativeTtl : r.ttl
      recordChecks[i] = {
        id: c.id,
        expected: r,
        required: c.required,
        status: 'pending',
        found: c.found,
        message: `Published on the ${authority.zone} name servers. DNS caches can hold the old answer for up to ${minutes(wait)}, so some receivers do not see it yet.`,
      }
    }
    return pending ? authority.negativeTtl : undefined
  }

  const davUrl = inputs.davUrl ?? null
  const spf = inputs.records.find((r) => r.id === 'spf')
  const recordChecks = await Promise.all(inputs.records.map(check))
  const negativeTtl = await published(recordChecks)
  const checks = await Promise.all([
    ...recordChecks,
    ...inputs.addresses.map(ptr),
    ...(inputs.mtaStsPolicy === null ? [] : [policy()]),
    ...(davUrl === null ? [] : [wellKnown('caldav', davUrl), wellKnown('carddav', davUrl)]),
    ...(opts.probePort25 ? [port25(opts.probePort25)] : []),
  ])
  const traps = await Promise.all([apexCname(inputs.domain, q), ...(spf ? [spfLookups(spf, q)] : [])])
  checks.push(...traps.filter((c): c is DoctorCheck => c !== null))
  const dmarcBeforeDkim = dmarcDkim(checks)
  if (dmarcBeforeDkim) checks.push(dmarcBeforeDkim)
  return {
    domain: inputs.domain,
    checkedAt: new Date((opts.now ?? Date.now)()).toISOString(),
    ok: !checks.some((c) => failing(c) || (c.required && c.status === 'pending')),
    checks,
    ...(negativeTtl === undefined ? {} : { negativeTtl }),
  }
}

const minutes = (seconds: number) => {
  const m = Math.ceil(seconds / 60)
  return `${m} minute${m === 1 ? '' : 's'}`
}

type Query = <K extends DnsRecordType>(name: string, type: K) => Promise<DnsAnswer<DnsRecordMap[K]>>

type Result = Pick<DoctorCheck, 'status' | 'found' | 'message' | 'fix'>

/** What a missing record costs, by record kind (the id before `:`). */
function why(r: DnsRecord): { what: string; why: string } {
  const kind = r.id.split(':')[0]
  switch (kind) {
    case 'mx':
      return { what: 'MX record', why: `mail for ${r.name} cannot reach this server` }
    case 'spf':
      return { what: 'SPF record', why: 'mail from this server will fail SPF' }
    case 'dkim':
      return {
        what: 'DKIM key record',
        why: "receivers cannot verify this server's signatures, so DKIM and DMARC fail",
      }
    case 'dmarc':
      return {
        what: 'DMARC record',
        why: "receivers apply no policy to mail forged in the domain's name and send no reports",
      }
    case 'a':
    case 'aaaa':
      return {
        what: `${r.type} record for ${r.name}`,
        why: `clients cannot connect, and the certificate for ${r.name} cannot be issued`,
      }
    default:
      return { what: `${r.type} record ${r.name}`, why: r.purpose }
  }
}

const set = (r: DnsRecord, value = r.value) => `Set ${r.type} ${r.name} ${value}`

const ok = (found: readonly string[]): Result => ({ status: 'ok', found, message: '' })
const missing = (r: DnsRecord, found: readonly string[] = []): Result => {
  const w = why(r)
  return { status: 'missing', found, fix: r.value, message: `No ${w.what}: ${w.why}. ${set(r)}` }
}

async function checkRecord(r: DnsRecord, q: Query): Promise<Result> {
  switch (r.type) {
    case 'MX':
      return checkMx(r, (await q(r.name, 'MX')).records)
    case 'A':
    case 'AAAA': {
      const found = (await q(r.name, r.type)).records
      if (found.includes(r.value)) return ok(found)
      if (!found.length) return missing(r)
      return wrong(r, found, `${r.name} resolves to ${found.join(', ')}, not ${r.value}: ${why(r).why}`)
    }
    case 'TXT':
      return checkTxt(r, (await q(r.name, 'TXT')).records)
    case 'CNAME':
      return checkCname(r, q)
    case 'SRV': {
      const found = (await q(r.name, 'SRV')).records.map(
        (s) => `${s.priority} ${s.weight} ${s.port} ${lower(s.name) || '.'}`,
      )
      const [, , port, target] = r.value.split(' ')
      return found.some((f) => f.endsWith(` ${port} ${target}`))
        ? ok(found)
        : found.length
          ? wrong(r, found)
          : missing(r)
    }
    case 'TLSA': {
      const answer = await q(r.name, 'TLSA')
      const found = answer.records.map(
        (t) => `${t.usage} ${t.selector} ${t.matchingType} ${Buffer.from(t.data).toString('hex')}`,
      )
      if (!found.includes(r.value)) return found.length ? wrong(r, found) : missing(r)
      return answer.authenticated
        ? ok(found)
        : { status: 'warn', found, message: 'Published, but the answer was not DNSSEC-validated; DANE needs DNSSEC' }
    }
  }
}

const wrong = (r: DnsRecord, found: readonly string[], reason = '', fix = r.value): Result => ({
  status: 'wrong',
  found,
  fix,
  message: `${reason || `${r.name} has ${found.join(', ')}`}. ${set(r, fix)}`,
})

function checkMx(r: DnsRecord, records: readonly { exchange: string; priority: number }[]): Result {
  const found = records.map((m) => `${m.priority} ${lower(m.exchange)}`)
  const host = r.value.split(' ')[1] as string
  if (found.length === 0) return missing(r)
  // RFC 7505: a single MX with the root as exchange
  if (records.every((m) => lower(m.exchange) === ''))
    return {
      ...wrong(r, found),
      message: `${r.name} publishes a null MX: it accepts no mail. ${set(r)} (only when moving the domain's mail here).`,
    }
  if (!found.some((f) => f.endsWith(` ${host}`)))
    return {
      ...wrong(r, found, `Mail for ${r.name} goes to ${found.join(', ')}, not to this server`),
      message: `Mail for ${r.name} goes to ${found.join(', ')}, not to this server. ${set(r)} (only when moving the domain's mail here).`,
    }
  return ok(found)
}

async function checkCname(r: DnsRecord, q: Query): Promise<Result> {
  const cname = (await q(r.name, 'CNAME')).records.map(lower)
  if (cname.includes(lower(r.value))) return ok(cname)
  if (cname.length) return wrong(r, cname)
  // an A record with the same addresses as the target works as well as the CNAME
  const [own, target] = await Promise.all([q(r.name, 'A'), q(r.value, 'A')])
  if (own.records.length && own.records.every((a) => target.records.includes(a))) return ok(own.records)
  return own.records.length ? wrong(r, own.records) : missing(r)
}

function checkTxt(r: DnsRecord, records: readonly string[]): Result {
  if (r.value.startsWith('path=')) {
    const paths = records.filter((t) => t.trim().startsWith('path='))
    if (paths.length === 0) return missing(r, records)
    return paths.some((t) => t.trim() === r.value) ? ok(paths) : wrong(r, paths, 'The context path differs')
  }
  const kind = r.value.slice(0, r.value.indexOf(';') < 0 ? r.value.indexOf(' ') : r.value.indexOf(';')).trim()
  const prefix = kind.toLowerCase()
  const mine = records.filter((t) => t.trim().toLowerCase().startsWith(prefix))
  if (mine.length === 0) return missing(r, records)
  if (mine.length > 1) {
    if (prefix === 'v=spf1')
      return wrong(
        r,
        mine,
        `${mine.length} SPF records at ${r.name}: receivers treat that as a permanent error, so SPF fails for all mail (RFC 7208 §3.2). Merge them into one`,
        mergeSpf(mine, r.value),
      )
    return wrong(r, mine, `${mine.length} ${kind} records at ${r.name}: receivers treat that as an error; keep one`)
  }
  const txt = mine[0] as string
  if (prefix === 'v=spf1') return checkSpf(r, txt)
  const want = tags(r.value)
  const have = tags(txt)
  switch (prefix) {
    case 'v=dkim1':
      if (have.get('p') !== want.get('p')) return wrong(r, mine, 'The published DKIM key is a different key')
      if ((have.get('k') ?? 'rsa') !== want.get('k')) return wrong(r, mine, 'The published key type differs')
      return ok(mine)
    case 'v=dmarc1': {
      const p = have.get('p')
      if (!p || !['none', 'quarantine', 'reject'].includes(p)) return wrong(r, mine, 'DMARC record without a valid p=')
      if (p === 'none')
        return {
          status: 'warn',
          found: mine,
          message: 'p=none only monitors; raise it to quarantine once reports are clean',
        }
      return ok(mine)
    }
    case 'v=stsv1':
      return have.get('id') === want.get('id')
        ? ok(mine)
        : wrong(r, mine, 'The MTA-STS id is stale, so senders keep the old policy')
    default:
      return have.get('rua') ? ok(mine) : wrong(r, mine, 'No rua= report address')
  }
}

function checkSpf(r: DnsRecord, txt: string): Result {
  const terms = txt.toLowerCase().split(/\s+/).slice(1)
  const found = [txt]
  if (terms.some((t) => t === 'all' || t === '+all')) {
    const rest = txt
      .split(/\s+/)
      .filter((t) => !/^\+?all$/i.test(t))
      .join(' ')
    return wrong(r, found, `SPF allows every host (+all): anyone can send as ${r.name}`, mergeSpf([rest], r.value))
  }
  const wanted = r.value
    .toLowerCase()
    .split(/\s+/)
    .slice(1, -1)
    .filter((t) => !t.startsWith('include:'))
  const absent = wanted.filter((t) => !terms.includes(t))
  if (absent.length === 0) return ok(found)
  const merged = mergeSpf([txt], r.value)
  if (terms.some((t) => /^(?:include:|redirect=)/.test(t)))
    return {
      status: 'warn',
      found,
      fix: merged,
      message: `SPF does not list ${absent.join(' ')} itself, only through include/redirect: make sure those cover this server, or set: ${merged}`,
    }
  return {
    ...wrong(r, found, '', merged),
    message: `SPF doesn't include ${absent.join(' ')}: mail from this server will fail SPF. Set: ${merged}`,
  }
}

const MAX_SPF_LOOKUPS = 10
/** Bounds the include/redirect walk: a loop or a deep chain stops here. */
const MAX_SPF_RECORDS = 20

/** RFC 7208 §4.6.4: more than 10 DNS-querying terms (include, a, mx, ptr, exists, redirect) is a permanent error. */
async function spfLookups(r: DnsRecord, q: Query): Promise<DoctorCheck | null> {
  const spfOf = async (name: string) =>
    (await q(name, 'TXT').catch(() => ({ records: [] as string[] }))).records.find((t) =>
      t.trim().toLowerCase().startsWith('v=spf1'),
    )
  const first = await spfOf(r.name)
  if (!first) return null
  let count = 0
  const seen = new Set<string>()
  const queue = [first]
  while (queue.length && count <= MAX_SPF_LOOKUPS) {
    for (const term of (queue.shift() as string).toLowerCase().split(/\s+/).slice(1)) {
      const t = term.replace(/^[-~?+]/, '')
      const target = /^(?:include:|redirect=)(.+)$/.exec(t)?.[1]
      if (target) {
        count++
        if (seen.has(target) || seen.size >= MAX_SPF_RECORDS) continue
        seen.add(target)
        const next = await spfOf(target)
        if (next) queue.push(next)
      } else if (/^(?:a|mx|ptr|exists)(?:[:/]|$)/.test(t)) count++
    }
  }
  if (count <= MAX_SPF_LOOKUPS) return null
  return {
    id: 'spf-lookups',
    required: true,
    status: 'wrong',
    found: [first],
    message: `SPF needs more than ${MAX_SPF_LOOKUPS} DNS lookups (${count}); receivers stop at ${MAX_SPF_LOOKUPS} and SPF fails with a permanent error (RFC 7208 §4.6.4). Replace include: terms with ip4:/ip6: ranges, or drop senders the domain no longer uses.`,
  }
}

/** A CNAME at the zone apex: nothing else can live at that name, so MX and TXT are hidden (RFC 1034 §3.6.2). */
async function apexCname(domain: string, q: Query): Promise<DoctorCheck | null> {
  const target = (await q(domain, 'CNAME').catch(() => ({ records: [] as string[] }))).records[0]
  if (!target) return null
  return {
    id: 'apex-cname',
    required: true,
    status: 'wrong',
    found: [lower(target)],
    message: `${domain} is a CNAME to ${lower(target)}: a CNAME hides every other record at its name, so MX, SPF and DMARC cannot work. Remove it; for a web site at the domain use your DNS host's ALIAS or CNAME flattening.`,
  }
}

/** DMARC quarantine/reject while the signing key does not verify: aligned DKIM is what saves forwarded mail. */
function dmarcDkim(checks: readonly DoctorCheck[]): DoctorCheck | null {
  const dmarc = checks.find((c) => c.id === 'dmarc')
  const p = dmarc?.found[0] ? tags(dmarc.found[0]).get('p') : undefined
  if (p !== 'quarantine' && p !== 'reject') return null
  const dkim = checks.find((c) => c.id.startsWith('dkim:') && c.required && c.status !== 'ok' && c.status !== 'pending')
  if (!dkim) return null
  const selector = dkim.id.slice('dkim:'.length)
  return {
    id: 'dmarc-dkim',
    required: true,
    status: 'wrong',
    found: dmarc?.found ?? [],
    message: `DMARC p=${p} is published, but DKIM key ${selector} does not verify yet: receivers will ${p === 'reject' ? 'reject' : 'junk'} mail that fails SPF alignment, such as forwarded mail. Publish the DKIM key first, or set p=none until it verifies.`,
  }
}
