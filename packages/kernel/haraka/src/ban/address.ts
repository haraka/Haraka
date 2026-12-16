import { isIP } from 'node:net'

/** An address as 4 or 16 bytes. */
export interface Address {
  readonly family: 4 | 6
  readonly bytes: readonly number[]
}

export interface Cidr extends Address {
  readonly prefix: number
}

function parseV6(s: string): number[] | null {
  let text = s
  const tail: number[] = []
  const v4 = /(?<![\d.])(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (v4) {
    tail.push(...(v4[1] as string).split('.').map(Number))
    text = `${text.slice(0, v4.index)}0:0`
  }
  const [head = '', rest] = text.split('::')
  const left = head === '' ? [] : head.split(':')
  const right = rest === undefined || rest === '' ? [] : rest.split(':')
  const fill = rest === undefined ? [] : Array(8 - left.length - right.length).fill('0')
  const bytes = [...left, ...fill, ...right].flatMap((h) => {
    const n = Number.parseInt(h, 16)
    return [n >> 8, n & 0xff]
  })
  if (tail.length) bytes.splice(12, 4, ...tail)
  return bytes
}

/** Parses an address; strips `[...]` and a zone id, and turns IPv4-mapped IPv6 into IPv4. Null when unparsable. */
export function parseAddress(input: string): Address | null {
  const s = input.replace(/^\[(.*)\]$/, '$1').replace(/%[\s\S]*$/, '')
  const family = isIP(s)
  if (family === 4) return { family, bytes: s.split('.').map(Number) }
  if (family !== 6) return null
  const bytes = parseV6(s) as number[]
  const mapped = bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff
  return mapped ? { family: 4, bytes: bytes.slice(12) } : { family: 6, bytes }
}

/** `192.0.2.0/24`, or a bare address (one host). Null when unparsable. */
export function parseCidr(input: string): Cidr | null {
  const [ip = '', prefixText, ...extra] = input.split('/')
  const address = parseAddress(ip)
  if (address === null || extra.length) return null
  const max = address.family === 4 ? 32 : 128
  if (prefixText === undefined) return { ...address, prefix: max }
  if (!/^\d{1,3}$/.test(prefixText)) return null
  // An IPv4-mapped prefix (::ffff:192.0.2.0/120) counts from the start of the IPv4 part.
  const mappedFrom = ip.includes(':') && address.family === 4 ? 96 : 0
  const prefix = Number(prefixText) - mappedFrom
  return prefix < 0 || prefix > max ? null : { ...address, prefix }
}

export function contains(cidr: Cidr, address: Address): boolean {
  if (cidr.family !== address.family) return false
  for (let bit = 0; bit < cidr.prefix; bit += 8) {
    const mask = (0xff << (8 - Math.min(8, cidr.prefix - bit))) & 0xff
    if (((cidr.bytes[bit / 8] as number) & mask) !== ((address.bytes[bit / 8] as number) & mask)) return false
  }
  return true
}

/** RFC 5952 text, by way of the WHATWG URL serializer. */
function ipv6Text(bytes: readonly number[]): string {
  const groups = Array.from({ length: 8 }, (_, i) =>
    (((bytes[2 * i] as number) << 8) | (bytes[2 * i + 1] as number)).toString(16),
  )
  return new URL(`http://[${groups.join(':')}]`).hostname.slice(1, -1)
}

/**
 * The unit an address is counted and banned as: the IPv4 address, or its IPv6 /64 (one end site gets a /64, so
 * per-address counting would let it rotate through 2^64 addresses).
 */
export function banKey(address: Address): string {
  return address.family === 4 ? address.bytes.join('.') : cidrText({ ...address, prefix: 64 })
}

/**
 * The source an account lock is per: the IPv4 /24 or the IPv6 /56 (a home or a small site), so one network cannot lock
 * an account for everyone else and cannot dodge its own lock by hopping addresses within it.
 */
export function sourceKey(address: Address): string {
  return cidrText({ ...address, prefix: address.family === 4 ? 24 : 56 })
}

/** A canonical text form of a CIDR, the key a manual range ban is stored and unbanned under. */
export function cidrText(cidr: Cidr): string {
  const masked = cidr.bytes.map((b, i) => {
    const bits = Math.max(0, Math.min(8, cidr.prefix - 8 * i))
    return b & ((0xff << (8 - bits)) & 0xff)
  })
  const ip = cidr.family === 4 ? masked.join('.') : ipv6Text(masked)
  return `${ip}/${cidr.prefix}`
}

/** Whether a CIDR is one ban key: an IPv4 host, or an IPv6 prefix of /64 or longer. */
export const isSingleKey = (cidr: Cidr): boolean => (cidr.family === 4 ? cidr.prefix === 32 : cidr.prefix >= 64)
