import { isIPv4, isIPv6 } from 'node:net'

/** A PROXY protocol header (HAProxy proxy-protocol.txt, versions 1 and 2). */
export interface ProxyHeader {
  readonly version: 1 | 2
  /** `local`: a health check from the proxy itself; the connection's own addresses stay. */
  readonly command: 'proxy' | 'local'
  readonly family: 'tcp4' | 'tcp6' | 'udp4' | 'udp6' | 'unix-stream' | 'unix-dgram' | 'unknown'
  readonly source: { readonly ip: string; readonly port: number } | null
  readonly destination: { readonly ip: string; readonly port: number } | null
  /** v2 TLVs by type (0x01 ALPN, 0x02 authority, 0x05 unique id, 0x20 SSL, ...). */
  readonly tlvs: ReadonlyMap<number, Uint8Array>
}

export type ProxyParse =
  | { readonly status: 'incomplete' }
  | { readonly status: 'error'; readonly reason: string }
  | { readonly status: 'done'; readonly header: ProxyHeader; readonly consumed: number }

const V2_SIGNATURE = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a])
const V1_PREFIX = Buffer.from('PROXY ')
/** proxy-protocol.txt §2.1: a v1 line is at most 107 bytes including CRLF. */
export const PROXY_V1_MAX = 107
const NO_TLVS: ReadonlyMap<number, Uint8Array> = new Map()

const error = (reason: string): ProxyParse => ({ status: 'error', reason })
const INCOMPLETE: ProxyParse = { status: 'incomplete' }

/** True while `bytes` could still become `prefix` (or already starts with it). */
function startsLike(bytes: Uint8Array, prefix: Buffer): boolean {
  const n = Math.min(bytes.length, prefix.length)
  for (let i = 0; i < n; i++) if (bytes[i] !== prefix[i]) return false
  return true
}

const PORT = /^(?:0|[1-9]\d{0,4})$/

function parseV1(bytes: Buffer): ProxyParse {
  const nl = bytes.indexOf(0x0a)
  if (nl < 0) return bytes.length >= PROXY_V1_MAX ? error('v1 header too long') : INCOMPLETE
  if (nl + 1 > PROXY_V1_MAX) return error('v1 header too long')
  if (bytes[nl - 1] !== 0x0d) return error('v1 header must end with CRLF')
  const parts = bytes
    .subarray(0, nl - 1)
    .toString('latin1')
    .split(' ')
  const header = (
    family: ProxyHeader['family'],
    source: ProxyHeader['source'],
    destination: ProxyHeader['destination'],
  ) =>
    ({
      status: 'done',
      header: { version: 1, command: 'proxy', family, source, destination, tlvs: NO_TLVS },
      consumed: nl + 1,
    }) as const
  if (parts[1] === 'UNKNOWN') return header('unknown', null, null)
  if (parts.length !== 6) return error('v1 header needs 6 fields')
  const [, proto, src, dst, sport, dport] = parts as [string, string, string, string, string, string]
  const valid = proto === 'TCP4' ? isIPv4 : proto === 'TCP6' ? isIPv6 : null
  if (!valid) return error(`v1 unknown protocol ${proto}`)
  if (!valid(src) || !valid(dst)) return error('v1 bad address')
  if (!PORT.test(sport) || !PORT.test(dport) || Number(sport) > 65535 || Number(dport) > 65535) {
    return error('v1 bad port')
  }
  return header(proto === 'TCP4' ? 'tcp4' : 'tcp6', { ip: src, port: Number(sport) }, { ip: dst, port: Number(dport) })
}

const FAMILIES: Record<number, ProxyHeader['family']> = {
  0: 'unknown',
  17: 'tcp4',
  18: 'udp4',
  33: 'tcp6',
  34: 'udp6',
  49: 'unix-stream',
  50: 'unix-dgram',
}

function ipv6(b: Buffer, at: number): string {
  const groups: string[] = []
  for (let i = 0; i < 16; i += 2) groups.push(b.readUInt16BE(at + i).toString(16))
  // the WHATWG URL parser writes the RFC 5952 canonical form
  return new URL(`http://[${groups.join(':')}]`).hostname.slice(1, -1)
}

const unixPath = (b: Buffer, at: number): string => {
  const raw = b.subarray(at, at + 108)
  const end = raw.indexOf(0)
  return raw.subarray(0, end < 0 ? raw.length : end).toString('utf8')
}

function parseV2(bytes: Buffer): ProxyParse {
  if (bytes.length < 16) return INCOMPLETE
  const verCmd = bytes[12] as number
  if (verCmd >> 4 !== 2) return error('v2 bad version')
  const cmd = verCmd & 0x0f
  if (cmd > 1) return error('v2 bad command')
  const family = FAMILIES[bytes[13] as number]
  if (!family) return error('v2 bad address family')
  const length = bytes.readUInt16BE(14)
  if (bytes.length < 16 + length) return INCOMPLETE
  const body = bytes.subarray(16, 16 + length)
  let source: ProxyHeader['source'] = null
  let destination: ProxyHeader['destination'] = null
  let addrLen = 0
  if (family === 'tcp4' || family === 'udp4') {
    addrLen = 12
    if (length < addrLen) return error('v2 address block too short')
    source = { ip: body.subarray(0, 4).join('.'), port: body.readUInt16BE(8) }
    destination = { ip: body.subarray(4, 8).join('.'), port: body.readUInt16BE(10) }
  } else if (family === 'tcp6' || family === 'udp6') {
    addrLen = 36
    if (length < addrLen) return error('v2 address block too short')
    source = { ip: ipv6(body, 0), port: body.readUInt16BE(32) }
    destination = { ip: ipv6(body, 16), port: body.readUInt16BE(34) }
  } else if (family !== 'unknown') {
    addrLen = 216
    if (length < addrLen) return error('v2 address block too short')
    source = { ip: unixPath(body, 0), port: 0 }
    destination = { ip: unixPath(body, 108), port: 0 }
  }
  const tlvs = new Map<number, Uint8Array>()
  for (let at = addrLen; at < length; ) {
    if (at + 3 > length) return error('v2 truncated TLV')
    const len = body.readUInt16BE(at + 1)
    if (at + 3 + len > length) return error('v2 truncated TLV')
    tlvs.set(body[at] as number, Buffer.from(body.subarray(at + 3, at + 3 + len)))
    at += 3 + len
  }
  const local = cmd === 0
  return {
    status: 'done',
    header: {
      version: 2,
      command: local ? 'local' : 'proxy',
      family,
      source: local ? null : source,
      destination: local ? null : destination,
      tlvs,
    },
    consumed: 16 + length,
  }
}

/**
 * Parses a PROXY header at the start of `bytes`. Pure: the driver feeds what it has read so far and reads on while
 * the result is `incomplete`. `versions` limits what is accepted.
 */
export function parseProxy(bytes: Uint8Array, versions: readonly (1 | 2)[] = [1, 2]): ProxyParse {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (versions.includes(2) && startsLike(b, V2_SIGNATURE)) {
    return b.length < V2_SIGNATURE.length ? INCOMPLETE : parseV2(b)
  }
  if (versions.includes(1) && startsLike(b, V1_PREFIX)) {
    return b.length < V1_PREFIX.length ? INCOMPLETE : parseV1(b)
  }
  return b.length === 0 ? INCOMPLETE : error('not a PROXY header')
}
