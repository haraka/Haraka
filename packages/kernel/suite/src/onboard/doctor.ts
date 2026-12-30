import net, { isIP } from 'node:net'
import {
  type Cancellable,
  type DnsAnswer,
  type DnsRecordMap,
  type DnsRecordType,
  type DnsResolver,
  HarakaError,
} from 'haraka/core'
import { visibleToIndependent } from '#admin-ui/dns-visible'
import type { OnboardParam, OnboardText } from '#admin-ui/onboard-text'
import type { Authority, AuthorityFinder } from './authority.ts'
import { type CheckResolver, gate, LookupError, type LookupFailure, prober, type SourceView } from './lookup.ts'
import { mergeSpf } from './publish/plan.ts'
import { SeenMemory } from './seen.ts'
import type { DnsRecord } from './records.ts'
import { english, say } from './text.ts'
import { type PublicFetchOptions, publicFetch, readLimitedText } from 'haraka/core/public-net'

/**
 * A record the zone's name servers have right is `ok` whatever resolver caches still hold. `unknown`: a lookup failed on
 * every source, so the check could not tell; it is no failure by itself. `error`: an HTTPS probe could not connect.
 */
export type CheckStatus = 'ok' | 'missing' | 'wrong' | 'warn' | 'error' | 'unknown'

export interface DoctorCheck {
  readonly id: string
  readonly status: CheckStatus
  readonly expected?: DnsRecord
  readonly found: readonly string[]
  /** What is wrong, why it matters and what to set, in plain words. English, for API clients; `text` is the same sentence as a message code for the admin UI. */
  readonly message: string
  /** Absent when the check is ok. */
  readonly text?: OnboardText
  /** The exact value to set (a record's value, a merged SPF record, the PTR name). */
  readonly fix?: string
  /** A failure of a required record or of reverse DNS makes the report fail. */
  readonly required: boolean
  /** What each source saw, when they did not all see the record. */
  readonly sources?: readonly SourceView[]
  /** A record check: the name servers have it right and an independent resolver showed it within the last 15 minutes. */
  readonly visible?: boolean
  /** A right record some resolver still answers the old way for, for about this many minutes. Never a warning. */
  readonly propagation?: { readonly minutes: number }
}

export interface DoctorReport {
  readonly domain: string
  readonly checkedAt: string
  /** No required check fails or could not be checked. */
  readonly ok: boolean
  readonly checks: readonly DoctorCheck[]
  /** With a record not yet visible: how long resolvers may cache "no such record" in the zone, in seconds. */
  readonly negativeTtl?: number
  /** With a record not yet visible: when the records were published through this server (ISO). */
  readonly publishedAt?: string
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
  /** When this server published the records (ms); a record unseen for longer than caches can explain is a warning. */
  readonly publishedAt?: number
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
  /** The resolver for everything but the records' sight checks, and the one source of those when `resolvers` is absent. */
  readonly dns: DnsResolver
  /** The recursive resolvers that must show each record; default `dns` alone. */
  readonly resolvers?: readonly CheckResolver[]
  readonly fetchPolicy?: PolicyFetcher
  readonly fetchRedirect?: RedirectFetcher
  /** Each lookup, fetch and probe may take this long; a lookup that timed out is asked once more. */
  readonly timeoutMs?: number
  /** The pause before that second try. Default 250. */
  readonly retryPauseMs?: number
  readonly now?: () => number
  /** Whether this server can open an outbound SMTP connection (port 25); no `port25` check without it. */
  readonly probePort25?: (signal: Cancellable) => Promise<boolean>
  /** Asks the zone's own name servers about the records resolvers do not show. */
  readonly authority?: AuthorityFinder
  /** What independent resolvers showed in earlier checks; share one across checks, or each check starts with none. */
  readonly seen?: SeenMemory
}

export { visibleToIndependent }

const FAILING = new Set<CheckStatus>(['missing', 'wrong', 'error'])
const lower = (s: string) => s.toLowerCase().replace(/\.$/, '')

/** A required record or the reverse DNS that is missing, wrong or unreachable. */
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
  const timeoutMs = opts.timeoutMs ?? 5000
  const now = opts.now ?? Date.now
  // each lookup, fetch and probe has its own deadline: one slow answer must not use up the time of those after it
  const within = (): Cancellable => {
    const deadline = AbortSignal.timeout(timeoutMs)
    return signal ? AbortSignal.any([signal as AbortSignal, deadline]) : deadline
  }
  const probe = (dns: DnsResolver, g = gate(MAX_IN_FLIGHT)) =>
    prober(dns, { timeoutMs, pauseMs: opts.retryPauseMs ?? 250, gate: g, ...(signal ? { signal } : {}) })
  const q: Query = probe(opts.dns).q
  const memory = opts.seen ?? new SeenMemory()
  const sources = (opts.resolvers ?? [{ name: '', dns: opts.dns, local: false }]).map((r) => ({
    ...r,
    gate: gate(MAX_IN_FLIGHT),
  }))
  const authorityGate = gate(MAX_IN_FLIGHT)
  let authorityFound: Promise<Authority | null> | undefined
  const authority = () =>
    (authorityFound ??= opts.authority
      ? opts.authority(inputs.domain, within()).catch(() => null)
      : Promise.resolve(null))
  /** Set when a record waits for caches: the report then tells when to look again. */
  let negativeTtl: number | undefined

  const sightOf = async (
    r: DnsRecord,
    where: Where,
    dns: DnsResolver,
    g: ReturnType<typeof gate>,
  ): Promise<Sighting> => {
    const p = probe(dns, g)
    try {
      const result = await checkRecord(r, p.q)
      const sight = result.status === 'missing' ? 'missing' : result.status === 'wrong' ? 'wrong' : 'seen'
      const cachedFor = sight === 'missing' && p.negative() > 0 ? { cachedFor: p.negative() } : {}
      return { result, view: { ...where, sight, found: result.found, ...cachedFor } }
    } catch (err) {
      if (!(err instanceof LookupError)) throw err
      return { result: null, view: { ...where, sight: 'unknown', found: [], failure: err.failure } }
    }
  }

  const decide = (r: DnsRecord, auth: Authority | null, a: Sighting | null, rs: Sighting[]): Result => {
    const at = now()
    // only an independent resolver makes a record visible; a failed one is no witness and never hands that to this
    // machine's own cache. Without name servers' answer, the resolvers that answered decide the status.
    const independent = rs.filter((s) => !s.view.local)
    const witnesses = independent.length ? independent : rs
    const seenNow = witnesses.filter((s) => s.view.sight === 'seen')
    const answered = witnesses.some((s) => s.result) ? witnesses.filter((s) => s.result) : rs.filter((s) => s.result)
    const seenBy = answered.filter((s) => s.view.sight === 'seen')
    const unseen = answered.find((s) => s.view.sight === 'wrong') ?? answered[0]
    const verdict =
      a?.result ??
      (seenBy.length
        ? (seenBy.find((s) => s.result?.status === 'warn') ?? (seenBy[0] as Sighting)).result
        : (unseen?.result ?? null))
    const listed = (views: readonly SourceView[]) =>
      views.some((v) => v.sight !== 'seen' || v.memory) ? { sources: views } : {}
    if (!verdict) {
      const views = [...(a ? [a.view] : []), ...rs.map((s) => s.view)]
      return { ...unknown(r, views), ...listed(views) }
    }
    if (verdict.status !== 'ok' && verdict.status !== 'warn') {
      memory.forget(inputs.domain, r.id)
      return { ...verdict, visible: false, ...listed([...(a ? [a.view] : []), ...rs.map((s) => s.view)]) }
    }
    const first = seenNow[0]
    if (first) memory.record(inputs.domain, r.id, r.value, { by: first.view.name, at })
    const earlier = first ? undefined : memory.get(inputs.domain, r.id, r.value, at)
    const views = rs.map((s) =>
      earlier && witnesses.includes(s) && (s.view.sight === 'missing' || s.view.sight === 'wrong')
        ? { ...s.view, sight: 'seen' as const, memory: { by: earlier.by, at: new Date(earlier.at).toISOString() } }
        : s.view,
    )
    const all = [...(a ? [a.view] : []), ...views]
    const visible = first !== undefined || earlier !== undefined
    const lacking = views.filter((v) => v.sight === 'missing' || v.sight === 'wrong')
    if (lacking.length === 0) return { ...verdict, visible, ...listed(all) }
    const limit = lacking.some((v) => v.sight === 'missing') ? (auth?.negativeTtl ?? r.ttl) : r.ttl
    const age = inputs.publishedAt === undefined ? undefined : (at - inputs.publishedAt) / 1000
    if (auth && !visible) negativeTtl = auth.negativeTtl
    if (auth && !visible && age !== undefined && age > limit + GRACE_S)
      return {
        status: 'warn',
        found: verdict.found,
        visible,
        ...note(say('check.stale', { zone: auth.zone, age: Math.floor(age / 60), count: Math.ceil(limit / 60) })),
        ...listed(all),
      }
    // while no independent resolver shows it, only they decide how long it takes
    const poolViews = new Set(witnesses.map((s) => s.view))
    const waited = visible ? lacking : lacking.filter((v) => poolViews.has(v))
    const cached = waited.reduce((most, v) => Math.max(most, v.cachedFor ?? 0), 0)
    return {
      ...verdict,
      visible,
      propagation: { minutes: Math.ceil((cached > 0 ? cached : limit) / 60) },
      ...listed(all),
    }
  }

  const check = async (r: DnsRecord): Promise<DoctorCheck> => {
    const base = { id: r.id, expected: r, required: r.required }
    const seen = await Promise.all(
      sources.map((s) => sightOf(r, { kind: 'resolver', name: s.name, local: s.local }, s.dns, s.gate)),
    )
    const answered = seen.filter((s) => s.result)
    let found: Authority | null = null
    let at: Sighting | null = null
    // the zone's name servers are asked only about a record some resolver does not show
    if (!(answered.length > 0 && answered.length === seen.length && answered.every((s) => s.view.sight === 'seen'))) {
      found = await authority()
      if (found && inZone(found.zone, r.name))
        at = await sightOf(r, { kind: 'authority', name: found.zone, local: false }, found.dns, authorityGate)
    }
    return { ...base, ...decide(r, found, at, seen) }
  }

  const ptr = async (ip: string): Promise<DoctorCheck> => {
    const base = { id: `ptr:${ip}`, required: true }
    try {
      const names = (await q(reverseName(ip), 'PTR')).records.map(lower)
      const mx = inputs.mxHosts[0] as string
      if (names.length === 0)
        return { ...base, status: 'missing', found: [], fix: mx, ...note(say('check.ptr.missing', { ip, mx })) }
      const ours = names.find((n) => inputs.mxHosts.includes(n))
      if (!ours) {
        const other = { ip, mx, names: names.join(', ') }
        const aws = names.some((n) => n.endsWith('.amazonaws.com'))
        const command = `aws ec2 modify-address-attribute --allocation-id <eipalloc-...> --domain-name ${mx}`
        return {
          ...base,
          status: 'wrong',
          found: names,
          fix: mx,
          ...note(aws ? say('check.ptr.other-name-aws', { ...other, command }) : say('check.ptr.other-name', other)),
        }
      }
      const forward = await q(ours, isIP(ip) === 4 ? 'A' : 'AAAA')
      if (!forward.records.includes(ip))
        return {
          ...base,
          status: 'wrong',
          found: names,
          fix: ip,
          ...note(say('check.ptr.no-forward', { name: ours, ip, type: isIP(ip) === 4 ? 'A' : 'AAAA' })),
        }
      return { ...base, status: 'ok', found: names, message: '' }
    } catch (err) {
      return { ...base, status: 'unknown', found: [], ...note(failedText(err, say('check.resolver.system'))) }
    }
  }

  const policy = async (): Promise<DoctorCheck> => {
    const base = { id: 'mta-sts-policy', required: false }
    const url = `https://mta-sts.${inputs.domain}/.well-known/mta-sts.txt`
    const got = await (opts.fetchPolicy ?? defaultFetchPolicy)(url, within())
    if (got === null) return { ...base, ...unreachable(url) }
    if (got.status !== 200)
      return {
        ...base,
        status: 'wrong',
        found: [],
        ...note(say('check.policy.status', { url, status: String(got.status) })),
      }
    if (got.body === null)
      return { ...base, status: 'wrong', found: [], ...note(say('check.policy.too-large', { url })) }
    if (normPolicy(got.body) !== normPolicy(inputs.mtaStsPolicy as string))
      return { ...base, status: 'wrong', found: [got.body], ...note(say('check.policy.different', { url })) }
    return { ...base, status: 'ok', found: [got.body], message: '' }
  }

  const wellKnown = async (kind: 'caldav' | 'carddav', davUrl: string): Promise<DoctorCheck> => {
    const base = { id: `well-known:${kind}`, required: false }
    const url = new URL(`/.well-known/${kind}`, davUrl).href
    const got = await (opts.fetchRedirect ?? defaultFetchRedirect)(url, within())
    if (got === null) return { ...base, ...unreachable(url) }
    const target = got.location === null ? null : new URL(got.location, url).href
    const found = target === null ? [] : [target]
    if (got.status < 300 || got.status > 399 || target === null)
      return {
        ...base,
        status: 'wrong',
        found,
        ...note(say('check.well-known.not-redirect', { url, status: String(got.status), expected: davUrl })),
      }
    if (target !== davUrl)
      return {
        ...base,
        status: 'wrong',
        found,
        ...note(say('check.well-known.wrong-target', { url, target, expected: davUrl })),
      }
    return { ...base, status: 'ok', found, message: '' }
  }

  const port25 = async (probe: NonNullable<DoctorOptions['probePort25']>): Promise<DoctorCheck> => {
    const open = await probe(within())
    return {
      id: 'port25',
      required: false,
      status: open ? 'ok' : 'warn',
      found: [],
      ...(open ? { message: '' } : note(say('check.port25.blocked'))),
    }
  }

  const unreachable = (url: string): Result => {
    // the fetch resolves the host through this server's own resolver: a name it cannot see yet is not a server fault
    const host = new URL(url).hostname
    const waiting = recordChecks.some(
      (c) =>
        c.expected?.name === host &&
        (c.status === 'unknown' || c.propagation || c.sources?.some((v) => v.local && v.sight !== 'seen')),
    )
    return waiting
      ? { status: 'unknown', found: [], ...note(say('check.https-waiting', { url })) }
      : { status: 'error', found: [], ...note(say('check.https-unreachable', { url })) }
  }

  const davUrl = inputs.davUrl ?? null
  const spf = inputs.records.find((r) => r.id === 'spf')
  const recordChecks = await Promise.all(inputs.records.map(check))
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
    checkedAt: new Date(now()).toISOString(),
    ok: !checks.some((c) => failing(c) || (c.required && c.status === 'unknown')),
    checks,
    ...(negativeTtl === undefined ? {} : { negativeTtl }),
    ...(negativeTtl === undefined || inputs.publishedAt === undefined
      ? {}
      : { publishedAt: new Date(inputs.publishedAt).toISOString() }),
  }
}

type Where = Pick<SourceView, 'kind' | 'name' | 'local'>

interface Sighting {
  readonly view: SourceView
  /** Null when the lookup failed. */
  readonly result: Result | null
}

const MAX_IN_FLIGHT = 8
/** Past the cache time, a name server's write may still take this long to reach all of them. */
const GRACE_S = 60

const inZone = (zone: string, name: string) => name === zone || name.endsWith(`.${zone}`)

const reasonText = (f: LookupFailure): OnboardText => {
  switch (f.code) {
    case 'DNS_TIMEOUT':
      return say('check.reason.timeout')
    case 'DNS_SERVFAIL':
      return say('check.reason.servfail')
    case 'DNS_REFUSED':
      return say('check.reason.refused')
    case 'DNS_ABORTED':
      return say('check.reason.aborted')
    default:
      return say('check.reason.other', { detail: f.message })
  }
}

const failedLookup = (f: LookupFailure, resolver: OnboardParam): OnboardText =>
  say('check.lookup-failed', { lookup: f.lookup, resolver, reason: reasonText(f) })

const resolverOf = (v: SourceView): OnboardParam =>
  v.kind === 'authority' ? say('check.resolver.authority', { zone: v.name }) : v.name || say('check.resolver.system')

/** The sentence for a lookup error from the check's own resolver. */
function failedText(err: unknown, resolver: OnboardParam): OnboardText {
  if (err instanceof LookupError) return failedLookup(err.failure, resolver)
  return failedLookup({ lookup: '', code: 'DNS_FAILED', message: (err as Error).message }, resolver)
}

/** Every source's lookup failed. A resolver without TLSA support is a warning, not a failure. */
function unknown(r: DnsRecord, views: readonly SourceView[]): Result {
  const failures = views.flatMap((v) => (v.failure ? [v] : []))
  if (r.type === 'TLSA' && failures.length && failures.every((v) => v.failure?.code === 'DNS_UNSUPPORTED'))
    return {
      status: 'warn',
      found: [],
      ...note(say('check.tlsa-unsupported', { detail: failures[0]?.failure?.message ?? '' })),
    }
  const first = failures[0] as SourceView
  return { status: 'unknown', found: [], ...note(failedLookup(first.failure as LookupFailure, resolverOf(first))) }
}

type Query = <K extends DnsRecordType>(name: string, type: K) => Promise<DnsAnswer<DnsRecordMap[K]>>

type Result = Pick<DoctorCheck, 'status' | 'found' | 'message' | 'text' | 'fix' | 'visible' | 'propagation' | 'sources'>

/** The English `message` and the `text` of a check from one sentence. */
const note = (text: OnboardText) => ({ text, message: english(text) })

/** The record a check tells the operator to set, as the placeholders of the sentences that say "Set …". */
const setOf = (r: DnsRecord, value = r.value) => ({ type: r.type, name: r.name, value })

const ok = (found: readonly string[]): Result => ({ status: 'ok', found, message: '' })

/** What a missing record costs, by record kind (the id before `:`). */
function missingText(r: DnsRecord): OnboardText {
  const set = setOf(r)
  switch (r.id.split(':')[0]) {
    case 'mx':
      return say('check.missing.mx', set)
    case 'spf':
      return say('check.missing.spf', set)
    case 'dkim':
      return say('check.missing.dkim', set)
    case 'dmarc':
      return say('check.missing.dmarc', set)
    case 'a':
    case 'aaaa':
      return say('check.missing.address', set)
    default:
      return say('check.missing.other', { ...set, purpose: r.purposeText })
  }
}

const missing = (r: DnsRecord, found: readonly string[] = []): Result => ({
  status: 'missing',
  found,
  fix: r.value,
  ...note(missingText(r)),
})

type SetParams = ReturnType<typeof setOf>

/** `text` builds the sentence from the record to set; `fix` is the value it tells the operator to set. */
const wrong = (
  r: DnsRecord,
  found: readonly string[],
  text: (set: SetParams) => OnboardText = (set) => say('check.wrong.generic', { ...set, found: found.join(', ') }),
  fix = r.value,
): Result => ({ status: 'wrong', found, fix, ...note(text(setOf(r, fix))) })

async function checkRecord(r: DnsRecord, q: Query): Promise<Result> {
  switch (r.type) {
    case 'MX':
      return checkMx(r, (await q(r.name, 'MX')).records)
    case 'A':
    case 'AAAA': {
      const found = (await q(r.name, r.type)).records
      if (found.includes(r.value)) return ok(found)
      if (!found.length) return missing(r)
      return wrong(r, found, (set) => say('check.wrong.address', { ...set, found: found.join(', ') }))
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
      return answer.authenticated ? ok(found) : { status: 'warn', found, ...note(say('check.warn.tlsa-unsigned')) }
    }
  }
}

function checkMx(r: DnsRecord, records: readonly { exchange: string; priority: number }[]): Result {
  const found = records.map((m) => `${m.priority} ${lower(m.exchange)}`)
  const host = r.value.split(' ')[1] as string
  if (found.length === 0) return missing(r)
  // RFC 7505: a single MX with the root as exchange
  if (records.every((m) => lower(m.exchange) === '')) return wrong(r, found, (set) => say('check.wrong.mx-null', set))
  if (!found.some((f) => f.endsWith(` ${host}`)))
    return wrong(r, found, (set) => say('check.wrong.mx-elsewhere', { ...set, found: found.join(', ') }))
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
    return paths.some((t) => t.trim() === r.value) ? ok(paths) : wrong(r, paths, (set) => say('check.wrong.path', set))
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
        (set) => say('check.wrong.spf-duplicate', { ...set, count: mine.length }),
        mergeSpf(mine, r.value),
      )
    return wrong(r, mine, (set) => say('check.wrong.duplicate', { ...set, count: mine.length, kind }))
  }
  const txt = mine[0] as string
  if (prefix === 'v=spf1') return checkSpf(r, txt)
  const want = tags(r.value)
  const have = tags(txt)
  switch (prefix) {
    case 'v=dkim1':
      if (have.get('p') !== want.get('p')) return wrong(r, mine, (set) => say('check.wrong.dkim-key', set))
      if ((have.get('k') ?? 'rsa') !== want.get('k')) return wrong(r, mine, (set) => say('check.wrong.dkim-type', set))
      return ok(mine)
    case 'v=dmarc1': {
      const p = have.get('p')
      if (!p || !['none', 'quarantine', 'reject'].includes(p))
        return wrong(r, mine, (set) => say('check.wrong.dmarc-policy', set))
      if (p === 'none') return { status: 'warn', found: mine, ...note(say('check.warn.dmarc-none')) }
      return ok(mine)
    }
    case 'v=stsv1':
      return have.get('id') === want.get('id') ? ok(mine) : wrong(r, mine, (set) => say('check.wrong.mta-sts-id', set))
    default:
      return have.get('rua') ? ok(mine) : wrong(r, mine, (set) => say('check.wrong.no-rua', set))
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
    return wrong(r, found, (set) => say('check.wrong.spf-all', set), mergeSpf([rest], r.value))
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
      ...note(say('check.warn.spf-indirect', { absent: absent.join(' '), merged })),
    }
  return {
    status: 'wrong',
    found,
    fix: merged,
    ...note(say('check.wrong.spf-missing', { absent: absent.join(' '), merged })),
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
    ...note(say('check.wrong.spf-lookups', { max: MAX_SPF_LOOKUPS, count })),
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
    ...note(say('check.wrong.apex-cname', { domain, target: lower(target) })),
  }
}

/** DMARC quarantine/reject while the signing key does not verify: aligned DKIM is what saves forwarded mail. */
function dmarcDkim(checks: readonly DoctorCheck[]): DoctorCheck | null {
  const dmarc = checks.find((c) => c.id === 'dmarc')
  const p = dmarc?.found[0] ? tags(dmarc.found[0]).get('p') : undefined
  if (p !== 'quarantine' && p !== 'reject') return null
  const dkim = checks.find((c) => c.id.startsWith('dkim:') && c.required && !['ok', 'unknown'].includes(c.status))
  if (!dkim) return null
  const selector = dkim.id.slice('dkim:'.length)
  return {
    id: 'dmarc-dkim',
    required: true,
    status: 'wrong',
    found: dmarc?.found ?? [],
    ...note(say(p === 'reject' ? 'check.wrong.dmarc-dkim-reject' : 'check.wrong.dmarc-dkim-quarantine', { selector })),
  }
}
