/** Internal to Haraka's own packages; may change in any release. Plugins import from 'haraka'. */
import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net, { type LookupFunction } from 'node:net'
import { Readable } from 'node:stream'
import { HarakaError } from './errors.ts'

/**
 * Server-side requests to URLs that users, remote mail servers or DNS chose (OAuth client metadata, Web Push
 * endpoints, TLS-RPT report URIs, MTA-STS policies) may reach only public addresses. Without this, such a URL reaches
 * the loopback admin API, a cloud metadata service or a LAN host (SSRF).
 *
 * The check runs on the address the socket connects to (the `lookup` of node:net), so a name that resolves to a
 * public address when checked and a private one when used (DNS rebinding) cannot pass.
 */

/** IANA special-purpose address blocks (RFC 6890 and its registries) that are not globally reachable. */
const NON_PUBLIC_V4 = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
]

const NON_PUBLIC_V6 = [
  // unspecified, loopback and the deprecated IPv4-compatible block
  '::/96',
  // IPv4-translated (RFC 2765): not globally reachable
  '::ffff:0:0:0/96',
  '64:ff9b:1::/48',
  '100::/64',
  '2001::/23',
  '2001:db8::/32',
  // 6to4 embeds any IPv4 address, private ones included; the relays are deprecated (RFC 7526)
  '2002::/16',
  'fc00::/7',
  'fe80::/10',
  'fec0::/10',
  'ff00::/8',
]

/** A BlockList of CIDRs (`10.0.0.0/8`, `fd00::/8`) or single addresses. */
export function addressList(cidrs: readonly string[]): net.BlockList {
  const list = new net.BlockList()
  for (const cidr of cidrs) {
    const [address, bits] = cidr.trim().split('/') as [string, string | undefined]
    const type = net.isIPv6(address) ? 'ipv6' : 'ipv4'
    if (net.isIP(address) === 0) throw new HarakaError('CONFIG_INVALID', `${JSON.stringify(cidr)} is not a CIDR`)
    if (bits === undefined) list.addAddress(address, type)
    else list.addSubnet(address, Number(bits), type)
  }
  return list
}

/** Whether `ip` is in `list`. node:net matches an IPv4-mapped IPv6 address against IPv4 rules and the reverse. */
export const inAddressList = (list: net.BlockList, ip: string): boolean =>
  net.isIP(ip) !== 0 && list.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4')

const NON_PUBLIC = addressList([...NON_PUBLIC_V4, ...NON_PUBLIC_V6])

/** The eight 16-bit groups of an IPv6 address (`::` expanded, a trailing dotted IPv4 part split in two). */
function groups(ip: string): number[] {
  const pct = ip.indexOf('%')
  const clean = pct < 0 ? ip : ip.slice(0, pct)
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(clean)
  const text = dotted
    ? `${clean.slice(0, dotted.index)}${((Number(dotted[1]) << 8) | Number(dotted[2])).toString(16)}:${((Number(dotted[3]) << 8) | Number(dotted[4])).toString(16)}`
    : clean
  const [head, tail] = text.split('::') as [string, string | undefined]
  const part = (s: string | undefined) => (s ? s.split(':').map((g) => Number.parseInt(g, 16)) : [])
  const left = part(head)
  const right = part(tail)
  return [...left, ...Array(8 - left.length - right.length).fill(0), ...right]
}

const MAPPED = '0:0:0:0:0:65535'
const NAT64 = '100:65435:0:0:0:0'

/** The IPv4 address inside an IPv6 address whose first six groups are one of `prefixes`. */
function embeddedV4(ip: string, prefixes: readonly string[]): string | null {
  const g = groups(ip)
  if (!prefixes.includes(g.slice(0, 6).join(':'))) return null
  return [(g[6] as number) >> 8, (g[6] as number) & 255, (g[7] as number) >> 8, (g[7] as number) & 255].join('.')
}

/** `::ffff:192.0.2.1` or `::ffff:c000:201` → `192.0.2.1`, so one client has one address on either socket family. */
export const unmapIpv4 = (ip: string): string => (net.isIPv6(ip) ? (embeddedV4(ip, [MAPPED]) ?? ip) : ip)

/** True for a globally reachable unicast address; false for anything else, including text that is not an address. */
export function isPublicAddress(ip: string, allow?: net.BlockList): boolean {
  const v6 = net.isIPv6(ip)
  if (!v6 && !net.isIPv4(ip)) return false
  const v4 = v6 ? embeddedV4(ip, [MAPPED, NAT64]) : ip
  if (v4 !== null) return allow?.check(v4, 'ipv4') === true || !NON_PUBLIC.check(v4, 'ipv4')
  return allow?.check(ip, 'ipv6') === true || !NON_PUBLIC.check(ip, 'ipv6')
}

const refused = (host: string, address: string) =>
  new HarakaError('NON_PUBLIC_ADDRESS', `${host} is ${address}, which is not a public address`)

/** The public addresses (or ones in `allow`) among those `host` resolved to; throws `NON_PUBLIC_ADDRESS` for none. */
export function publicOnly<T extends { readonly address: string }>(
  host: string,
  found: readonly T[],
  allow?: net.BlockList,
): T[] {
  const usable = found.filter((a) => isPublicAddress(a.address, allow))
  if (usable.length === 0) throw refused(host, found[0]?.address ?? 'unresolved')
  return usable
}

/** The `all: true` form of `dns.lookup`. */
export type LookupAll = (
  hostname: string,
  options: dns.LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
) => void

/** A node:net `lookup` that resolves only to public addresses (or ones in `allow`), else fails the connection. */
export function publicLookup(allow?: net.BlockList, lookup: LookupAll = dns.lookup): LookupFunction {
  return (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, '', 0)
      let usable: dns.LookupAddress[]
      try {
        usable = publicOnly(hostname, addresses, allow)
      } catch (e) {
        return callback(e as Error, '', 0)
      }
      const first = usable[0] as dns.LookupAddress
      if (options.all) return (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, usable)
      callback(null, first.address, first.family)
    })
  }
}

export interface PublicFetchOptions {
  /** CIDRs reachable although not public (an operator's own push relay on the LAN, tests on loopback). */
  readonly allow?: net.BlockList
  /** A `publicAgent` to reuse connections; without one each request opens its own. */
  readonly agent?: http.Agent
  /** Resolves host names; default `dns.lookup`. Its answers still pass the public-address check. */
  readonly lookup?: LookupAll
}

/**
 * A keep-alive agent for repeated `publicFetch` calls to one URL's origin. Every connection it opens resolves through
 * `publicLookup`, so the check still runs on each address connected to; a reused connection is one already checked.
 */
export function publicAgent(url: string | URL, allow?: net.BlockList): http.Agent {
  const lib = new URL(url).protocol === 'https:' ? https : http
  return new lib.Agent({ keepAlive: true, lookup: publicLookup(allow) })
}

/** What the guarded sites send: a method, headers, a byte or text body, a signal. */
export interface PublicRequestInit {
  readonly method?: string
  readonly headers?: Record<string, string>
  readonly body?: string | Uint8Array
  readonly signal?: AbortSignal | null
}

const NO_BODY = new Set([101, 204, 205, 304])

/**
 * `fetch` for http(s) URLs to public addresses only. Redirects are returned, never followed: a redirect is another URL
 * to check, and none of the callers needs one (RFC 8461 §3.3 forbids them for MTA-STS).
 */
export function publicFetch(url: string | URL, init: PublicRequestInit = {}, opts: PublicFetchOptions = {}) {
  const target = new URL(url)
  return new Promise<Response>((resolve, reject) => {
    if (target.protocol !== 'https:' && target.protocol !== 'http:')
      return reject(new HarakaError('NON_PUBLIC_ADDRESS', `${target.protocol} URLs are not fetched`))
    // node:net does not call `lookup` for an address literal
    const literal = target.hostname.replace(/^\[|\]$/g, '')
    if (net.isIP(literal) !== 0 && !isPublicAddress(literal, opts.allow))
      return reject(refused(target.hostname, literal))
    const lib = target.protocol === 'https:' ? https : http
    const req = lib.request(
      target,
      {
        method: init.method ?? 'GET',
        headers: init.headers,
        lookup: publicLookup(opts.allow, opts.lookup),
        agent: opts.agent ?? false,
        ...(init.signal ? { signal: init.signal } : {}),
      },
      (res) => {
        const status = res.statusCode as number
        const headers = new Headers()
        for (const [name, values] of Object.entries(res.headersDistinct))
          for (const v of values as string[]) headers.append(name, v)
        const body = NO_BODY.has(status) ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>)
        if (body === null) res.resume()
        resolve(new Response(body, { status, statusText: res.statusMessage, headers }))
      },
    )
    req.once('error', reject)
    req.end(init.body)
  })
}

/**
 * Reads a `Response` body as UTF-8 up to `maxBytes`, aborting and throwing `RESPONSE_TOO_LARGE` as soon as the stream
 * passes the cap so a runaway peer cannot exhaust memory.
 */
export async function readLimitedText(res: Response, maxBytes: number, signal?: AbortSignal | null): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      signal?.throwIfAborted()
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new HarakaError('RESPONSE_TOO_LARGE', `response exceeded ${maxBytes} bytes`)
      }
      chunks.push(value)
    }
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    reader.releaseLock()
  }
}
