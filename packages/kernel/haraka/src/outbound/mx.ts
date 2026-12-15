import net from 'node:net'
import os from 'node:os'
import type { Cancellable, DnsAnswer, DnsResolver, EnhancedStatus, MxRecord, Reply } from '#core'
import { unmapIpv4 } from '#core/public-net'
import type { MxHost } from '#queue'

/** A routing failure before any connection: a permanent one bounces, a temporary one defers. */
export interface RouteFailure {
  readonly permanent: boolean
  readonly reply: Reply
}

export type MxLookup =
  | { readonly ok: true; readonly hosts: readonly MxHost[]; readonly implicit: boolean }
  | { readonly ok: false; readonly failure: RouteFailure }

export type AddressPreference = 'prefer-ipv4' | 'prefer-ipv6' | 'ipv4' | 'ipv6'

export const routeFailure = (permanent: boolean, enhanced: EnhancedStatus, text: string): RouteFailure => ({
  permanent,
  reply: { code: permanent ? 550 : 451, enhanced, lines: [text] },
})

const mxHost = (exchange: string, priority: number, fromDns: boolean, port = 25): MxHost => ({
  exchange,
  priority,
  port,
  lmtp: false,
  fromDns,
})

/** `[192.0.2.1]` or `[IPv6:2001:db8::1]` (RFC 5321 §4.1.3), else null. */
export function addressLiteral(domain: string): string | null {
  const m = /^\[(?:IPv6:)?([^\]]+)\]$/i.exec(domain)
  if (!m) return null
  const ip = m[1] as string
  return net.isIP(ip) ? ip : null
}

/** RFC 5321 §5.1: lowest preference first; hosts of equal preference in random order. */
export function sortMx(records: readonly MxRecord[], random: () => number = Math.random): MxRecord[] {
  return records
    .map((r) => ({ r, k: random() }))
    .sort((a, b) => a.r.priority - b.r.priority || a.k - b.k)
    .map(({ r }) => r)
}

const isNullMx = (r: MxRecord) => r.exchange === '' || r.exchange === '.'

const temporary = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && 'temporary' in err ? Boolean(err.temporary) : true

const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/**
 * The MX list for a domain. Never throws: every DNS error becomes a failure (#3516, where a Null MX crashed v3).
 * - NXDOMAIN bounces (5.1.2); any other lookup error defers (4.4.3);
 * - a Null MX (RFC 7505) bounces with 556 5.1.10; `.` entries next to real ones are ignored;
 * - no MX records means the implicit MX: the domain itself at preference 0 (RFC 5321 §5.1).
 */
export async function resolveMx(
  domain: string,
  dns: DnsResolver,
  signal?: Cancellable,
  random: () => number = Math.random,
): Promise<MxLookup> {
  const literal = addressLiteral(domain)
  if (literal) return { ok: true, hosts: [mxHost(literal, 0, false)], implicit: false }
  let answer: DnsAnswer<MxRecord>
  try {
    answer = await dns.resolve(domain, 'MX', signal)
  } catch (err) {
    return { ok: false, failure: routeFailure(false, '4.4.3', `DNS MX lookup for ${domain} failed: ${describe(err)}`) }
  }
  if (answer.nxdomain) {
    return { ok: false, failure: routeFailure(true, '5.1.2', `domain ${domain} does not exist`) }
  }
  if (answer.records.length === 0) return { ok: true, hosts: [mxHost(domain, 0, true)], implicit: true }
  const real = answer.records.filter((r) => !isNullMx(r))
  if (real.length === 0) {
    return {
      ok: false,
      failure: {
        permanent: true,
        reply: { code: 556, enhanced: '5.1.10', lines: [`${domain} does not accept mail (null MX)`] },
      },
    }
  }
  const hosts = sortMx(real, random).map((r) => mxHost(r.exchange.replace(/\.$/, '').toLowerCase(), r.priority, true))
  return { ok: true, hosts, implicit: false }
}

export interface HostAddresses {
  readonly ips: readonly string[]
  /** A lookup failed in a way that may succeed later (SERVFAIL, timeout). */
  readonly temporary: boolean
  readonly error: string | null
}

async function lookup(
  host: string,
  type: 'A' | 'AAAA',
  dns: DnsResolver,
  signal?: Cancellable,
): Promise<HostAddresses> {
  try {
    const answer = await dns.resolve(host, type, signal)
    return { ips: answer.records, temporary: false, error: answer.records.length ? null : `no ${type} record` }
  } catch (err) {
    return { ips: [], temporary: temporary(err), error: `${type} lookup failed: ${describe(err)}` }
  }
}

/** The addresses of one MX host in the preferred family order. Never throws. */
export async function resolveHost(
  host: string,
  dns: DnsResolver,
  preference: AddressPreference = 'prefer-ipv4',
  signal?: Cancellable,
): Promise<HostAddresses> {
  if (net.isIP(host)) return { ips: [host], temporary: false, error: null }
  const v4 = preference === 'ipv6' ? null : lookup(host, 'A', dns, signal)
  const v6 = preference === 'ipv4' ? null : lookup(host, 'AAAA', dns, signal)
  const [a, aaaa] = await Promise.all([v4, v6])
  const parts = (preference === 'prefer-ipv6' ? [aaaa, a] : [a, aaaa]).filter((p) => p !== null)
  const ips = parts.flatMap((p) => p.ips)
  return {
    ips,
    temporary: ips.length === 0 && parts.some((p) => p.temporary),
    error: ips.length ? null : parts.map((p) => p.error).join('; '),
  }
}

/** Loopback, unspecified and link-local addresses: an MX there would loop or leak (RFC 5321 §5.1, "the local host"). */
export function isLocalAddress(ip: string): boolean {
  const pct = ip.indexOf('%')
  const clean = pct < 0 ? ip : ip.slice(0, pct)
  const v4 = unmapIpv4(clean)
  if (net.isIPv4(v4)) return /^(127\.|0\.|169\.254\.)/.test(v4)
  const v6 = clean.toLowerCase()
  return v6 === '::1' || v6 === '::' || /^fe[89ab]/.test(v6)
}

type Interfaces = ReturnType<typeof os.networkInterfaces>

/** Read again after this: an address added to an interface is seen within it, without a system call per MX. */
const INTERFACES_TTL_MS = 60_000
let interfaceCache: { readonly at: number; readonly list: Interfaces } | null = null

function localInterfaces(): Interfaces {
  const now = Date.now()
  if (interfaceCache === null || now - interfaceCache.at >= INTERFACES_TTL_MS)
    interfaceCache = { at: now, list: os.networkInterfaces() }
  return interfaceCache.list
}

/** This host: a local address, or one bound to one of its interfaces. */
export function isSelfAddress(ip: string, interfaces: Interfaces = localInterfaces()): boolean {
  if (isLocalAddress(ip)) return true
  const v4 = unmapIpv4(ip).toLowerCase()
  return Object.values(interfaces).some((list) => list?.some((a) => unmapIpv4(a.address).toLowerCase() === v4))
}
