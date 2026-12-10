import { type BlockList, isIP } from 'node:net'
import { addressList, inAddressList, unmapIpv4 } from '@haraka/core/public-net'
import type { HttpClient } from './service.ts'

/** http.ini `[main] trusted_proxies` and `proxy_header`. */
export interface ProxyTrust {
  readonly proxies: BlockList
  readonly header: 'x-forwarded-for' | 'forwarded'
}

/** `192.0.2.1`, `192.0.2.1:4711`, `[2001:db8::1]:4711` or `2001:db8::1` → the address; null for anything else. */
function nodeAddress(value: string): string | null {
  const v = value.trim().replace(/^"(.*)"$/, '$1')
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(v)
  const ip = bracketed ? (bracketed[1] as string) : /^\d+\.\d+\.\d+\.\d+:\d+$/.test(v) ? (v.split(':')[0] as string) : v
  return isIP(ip) ? unmapIpv4(ip) : null
}

/** Whether a socket peer is one of `trusted_proxies`. */
export const isTrustedProxy = (peer: string, trust: ProxyTrust | null): boolean =>
  trust !== null && inAddressList(trust.proxies, peer)

/** The CIDRs of `trusted_proxies`; null when empty (proxy headers are then never read). */
export function proxyTrust(cidrs: readonly string[], header: ProxyTrust['header']): ProxyTrust | null {
  if (cidrs.length === 0) return null
  return { proxies: addressList(cidrs), header }
}

/** One hop a proxy reported: the address it received from, and the scheme of that connection when it says. */
interface Hop {
  readonly from: string | null
  readonly proto: string | null
}

/** RFC 7239 §4: `for=` and `proto=` of each element, in order (client side first). */
function forwardedHops(values: readonly string[]): Hop[] {
  const hops: Hop[] = []
  for (const element of values.join(',').split(',')) {
    const params = new Map<string, string>()
    for (const pair of element.split(';')) {
      const eq = pair.indexOf('=')
      if (eq > 0) params.set(pair.slice(0, eq).trim().toLowerCase(), pair.slice(eq + 1).trim())
    }
    const proto =
      params
        .get('proto')
        ?.replace(/^"(.*)"$/, '$1')
        .toLowerCase() ?? null
    hops.push({ from: nodeAddress(params.get('for') ?? ''), proto })
  }
  return hops
}

/** X-Forwarded-For, with X-Forwarded-Proto lined up from the right; a single proto value speaks for every hop. */
function xffHops(forwardedFor: readonly string[], forwardedProto: readonly string[]): Hop[] {
  const addresses = forwardedFor.join(',').split(',')
  const protos = forwardedProto
    .join(',')
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p !== '')
  return addresses.map((a, i) => ({
    from: nodeAddress(a),
    proto: protos.length === 1 ? (protos[0] as string) : (protos[protos.length - (addresses.length - i)] ?? null),
  }))
}

type Headers = Readonly<Record<string, readonly string[] | undefined>>

/**
 * The client of an HTTP request: the socket peer, unless the peer is a trusted proxy. Then the proxy header is read
 * right to left (RFC 7239 §5.2; X-Forwarded-For the same way), one hop per trusted proxy: the first address that is
 * not a trusted proxy is the client, so entries a client wrote itself (left of the one its proxy added) are never
 * reached. A malformed or missing hop stops at the last trusted proxy. `secure` is the scheme the proxy that met the
 * client reports, else the socket's.
 */
export function clientAddress(
  peer: string,
  socketSecure: boolean,
  headers: Headers,
  trust: ProxyTrust | null,
): HttpClient {
  let ip = unmapIpv4(peer)
  if (!trust || !isTrustedProxy(ip, trust)) return { ip, secure: socketSecure }
  const hops =
    trust.header === 'forwarded'
      ? forwardedHops(headers.forwarded ?? [])
      : xffHops(headers['x-forwarded-for'] ?? [], headers['x-forwarded-proto'] ?? [])
  let secure = socketSecure
  for (let i = hops.length - 1; i >= 0 && inAddressList(trust.proxies, ip); i--) {
    const hop = hops[i] as Hop
    if (hop.from === null) break
    ip = hop.from
    secure = hop.proto === null ? secure : hop.proto === 'https' || hop.proto === 'wss'
  }
  return { ip, secure }
}
