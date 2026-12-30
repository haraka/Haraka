/** RFC 1035 message format, with the RFC 6891 OPT record and RFC 6698 TLSA; enough for a stub resolver and tests. */

import { dnsName } from '../../dns.ts'

export const DNS_TYPES = {
  A: 1,
  NS: 2,
  CNAME: 5,
  SOA: 6,
  PTR: 12,
  MX: 15,
  TXT: 16,
  AAAA: 28,
  SRV: 33,
  OPT: 41,
  TLSA: 52,
} as const
export type TypeName = keyof typeof DNS_TYPES
const NAMES = new Map<number, TypeName>(Object.entries(DNS_TYPES).map(([k, v]) => [v, k as TypeName]))

export const DNS_RCODE = { NOERROR: 0, FORMERR: 1, SERVFAIL: 2, NXDOMAIN: 3, NOTIMP: 4, REFUSED: 5 } as const

export interface WireFlags {
  readonly qr: boolean
  readonly aa: boolean
  readonly tc: boolean
  readonly rd: boolean
  readonly ra: boolean
  /** RFC 4035 §3.2.3: the resolver validated every answer and authority RRset. */
  readonly ad: boolean
  readonly cd: boolean
  readonly rcode: number
}

export type RData =
  | { readonly type: 'A' | 'AAAA'; readonly address: string }
  | { readonly type: 'NS' | 'CNAME' | 'PTR'; readonly name: string }
  | { readonly type: 'MX'; readonly priority: number; readonly exchange: string }
  | { readonly type: 'TXT'; readonly text: string }
  | {
      readonly type: 'SRV'
      readonly priority: number
      readonly weight: number
      readonly port: number
      readonly name: string
    }
  | {
      readonly type: 'SOA'
      readonly nsname: string
      readonly hostmaster: string
      readonly serial: number
      readonly minttl: number
    }
  | {
      readonly type: 'TLSA'
      readonly usage: number
      readonly selector: number
      readonly matchingType: number
      readonly data: Uint8Array
    }
  | { readonly type: 'OTHER'; readonly code: number; readonly raw: Uint8Array }

export interface WireRecord {
  readonly name: string
  readonly ttl: number
  readonly data: RData
}

export interface WireMessage {
  readonly id: number
  readonly flags: WireFlags
  readonly question: { readonly name: string; readonly type: number } | null
  readonly answers: readonly WireRecord[]
  readonly authority: readonly WireRecord[]
  /** The OPT record's DO bit (RFC 3225), when the message has one. */
  readonly dnssecOk: boolean
}

const lower = (s: string) => s.toLowerCase().replace(/\.$/, '')

function writeName(out: number[], name: string): void {
  for (const label of lower(dnsName(name)).split('.').filter(Boolean)) {
    const bytes = Buffer.from(label)
    if (bytes.length > 63) throw new Error(`label too long in ${name}`)
    out.push(bytes.length, ...bytes)
  }
  out.push(0)
}

const u16 = (out: number[], n: number) => out.push((n >> 8) & 0xff, n & 0xff)
const u32 = (out: number[], n: number) => out.push((n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff)

function flagBits(f: Partial<WireFlags>): number {
  return (
    (f.qr ? 0x8000 : 0) |
    (f.aa ? 0x0400 : 0) |
    (f.tc ? 0x0200 : 0) |
    (f.rd ? 0x0100 : 0) |
    (f.ra ? 0x0080 : 0) |
    (f.ad ? 0x0020 : 0) |
    (f.cd ? 0x0010 : 0) |
    ((f.rcode ?? 0) & 0x0f)
  )
}

/** A query with RD, AD (RFC 6840 §5.7: asks for the AD bit) and an OPT record with DO set. */
export function encodeQuery(id: number, name: string, type: TypeName): Buffer {
  const out: number[] = []
  u16(out, id)
  u16(out, flagBits({ rd: true, ad: true }))
  u16(out, 1)
  u16(out, 0)
  u16(out, 0)
  u16(out, 1)
  writeName(out, name)
  u16(out, DNS_TYPES[type])
  u16(out, 1)
  // OPT: root name, type 41, UDP size 1232, extended rcode 0, version 0, DO bit
  out.push(0)
  u16(out, DNS_TYPES.OPT)
  u16(out, 1232)
  u32(out, 0x8000)
  u16(out, 0)
  return Buffer.from(out)
}

function writeRData(out: number[], d: RData): number {
  const start = out.length
  switch (d.type) {
    case 'A':
      out.push(...d.address.split('.').map(Number))
      break
    case 'AAAA': {
      const [head = '', tail = ''] = d.address.split('::')
      const h = head ? head.split(':') : []
      const t = tail ? tail.split(':') : []
      const groups = d.address.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h
      for (const g of groups) u16(out, Number.parseInt(g, 16))
      break
    }
    case 'NS':
    case 'CNAME':
    case 'PTR':
      writeName(out, d.name)
      break
    case 'MX':
      u16(out, d.priority)
      writeName(out, d.exchange)
      break
    case 'TXT':
      for (let i = 0; i < d.text.length || i === 0; i += 255) {
        const part = Buffer.from(d.text.slice(i, i + 255))
        out.push(part.length, ...part)
      }
      break
    case 'SRV':
      u16(out, d.priority)
      u16(out, d.weight)
      u16(out, d.port)
      writeName(out, d.name)
      break
    case 'SOA':
      writeName(out, d.nsname)
      writeName(out, d.hostmaster)
      u32(out, d.serial)
      for (let i = 0; i < 3; i++) u32(out, 3600)
      u32(out, d.minttl)
      break
    case 'TLSA':
      out.push(d.usage, d.selector, d.matchingType, ...d.data)
      break
    case 'OTHER':
      out.push(...d.raw)
      break
  }
  return out.length - start
}

/**
 * A response, for test servers: the question echoed, the answers in order, no compression. `authority` carries the
 * zone's SOA of a negative answer, which makes it cacheable (RFC 2308 §5).
 */
export function encodeResponse(m: {
  readonly id: number
  readonly flags: Partial<WireFlags>
  readonly question: { readonly name: string; readonly type: number } | null
  readonly answers: readonly WireRecord[]
  readonly authority?: readonly WireRecord[]
}): Buffer {
  const authority = m.authority ?? []
  const out: number[] = []
  u16(out, m.id)
  u16(out, flagBits({ qr: true, ...m.flags }))
  u16(out, m.question ? 1 : 0)
  u16(out, m.answers.length)
  u16(out, authority.length)
  u16(out, 0)
  if (m.question) {
    writeName(out, m.question.name)
    u16(out, m.question.type)
    u16(out, 1)
  }
  for (const a of [...m.answers, ...authority]) {
    writeName(out, a.name)
    u16(out, a.data.type === 'OTHER' ? a.data.code : DNS_TYPES[a.data.type])
    u16(out, 1)
    u32(out, a.ttl)
    const lenAt = out.length
    u16(out, 0)
    const len = writeRData(out, a.data)
    out[lenAt] = (len >> 8) & 0xff
    out[lenAt + 1] = len & 0xff
  }
  return Buffer.from(out)
}

class Reader {
  readonly b: Buffer
  at = 0
  constructor(b: Buffer) {
    this.b = b
  }
  u8() {
    if (this.at >= this.b.length) throw new Error('truncated DNS message')
    return this.b[this.at++] as number
  }
  u16() {
    return (this.u8() << 8) | this.u8()
  }
  u32() {
    return ((this.u16() << 16) | this.u16()) >>> 0
  }
  bytes(n: number) {
    if (this.at + n > this.b.length) throw new Error('truncated DNS message')
    const out = this.b.subarray(this.at, this.at + n)
    this.at += n
    return out
  }
  name(): string {
    const labels: string[] = []
    let at = this.at
    let jumped = false
    for (let hops = 0; ; hops++) {
      if (hops > 64) throw new Error('DNS name compression loop')
      const len = this.b[at]
      if (len === undefined) throw new Error('truncated DNS message')
      if ((len & 0xc0) === 0xc0) {
        const ptr = (((len & 0x3f) << 8) | (this.b[at + 1] as number)) >>> 0
        if (!jumped) this.at = at + 2
        jumped = true
        at = ptr
        continue
      }
      if (len === 0) {
        if (!jumped) this.at = at + 1
        return labels.join('.').toLowerCase()
      }
      labels.push(this.b.subarray(at + 1, at + 1 + len).toString('latin1'))
      at += 1 + len
    }
  }
}

/** RFC 5952: the longest run of two or more zero groups becomes `::`. */
function compressV6(groups: readonly string[]): string {
  let best = -1
  let bestLen = 1
  for (let i = 0; i < groups.length; ) {
    let j = i
    while (j < groups.length && groups[j] === '0') j++
    if (j - i > bestLen) {
      best = i
      bestLen = j - i
    }
    i = j === i ? i + 1 : j
  }
  if (best < 0) return groups.join(':')
  return `${groups.slice(0, best).join(':')}::${groups.slice(best + bestLen).join(':')}`
}

function readRData(r: Reader, type: number, len: number): RData {
  const end = r.at + len
  const name = NAMES.get(type)
  let d: RData
  switch (name) {
    case 'A':
      d = { type: 'A', address: [...r.bytes(4)].join('.') }
      break
    case 'AAAA': {
      const parts: string[] = []
      for (let i = 0; i < 8; i++) parts.push(r.u16().toString(16))
      d = { type: 'AAAA', address: compressV6(parts) }
      break
    }
    case 'NS':
    case 'CNAME':
    case 'PTR':
      d = { type: name, name: r.name() }
      break
    case 'MX':
      d = { type: 'MX', priority: r.u16(), exchange: r.name() }
      break
    case 'TXT': {
      let text = ''
      while (r.at < end) text += r.bytes(r.u8()).toString('utf8')
      d = { type: 'TXT', text }
      break
    }
    case 'SRV':
      d = { type: 'SRV', priority: r.u16(), weight: r.u16(), port: r.u16(), name: r.name() }
      break
    case 'SOA': {
      const nsname = r.name()
      const hostmaster = r.name()
      const serial = r.u32()
      r.bytes(12)
      d = { type: 'SOA', nsname, hostmaster, serial, minttl: r.u32() }
      break
    }
    case 'TLSA':
      d = {
        type: 'TLSA',
        usage: r.u8(),
        selector: r.u8(),
        matchingType: r.u8(),
        data: Uint8Array.from(r.bytes(end - r.at - 0)),
      }
      break
    default:
      d = { type: 'OTHER', code: type, raw: Uint8Array.from(r.bytes(len)) }
  }
  r.at = end
  return d
}

export function decodeMessage(buf: Buffer): WireMessage {
  const r = new Reader(buf)
  const id = r.u16()
  const bits = r.u16()
  const qd = r.u16()
  const an = r.u16()
  const ns = r.u16()
  const ar = r.u16()
  const flags: WireFlags = {
    qr: (bits & 0x8000) !== 0,
    aa: (bits & 0x0400) !== 0,
    tc: (bits & 0x0200) !== 0,
    rd: (bits & 0x0100) !== 0,
    ra: (bits & 0x0080) !== 0,
    ad: (bits & 0x0020) !== 0,
    cd: (bits & 0x0010) !== 0,
    rcode: bits & 0x0f,
  }
  let question: WireMessage['question'] = null
  for (let i = 0; i < qd; i++) {
    const name = r.name()
    const type = r.u16()
    r.u16()
    question ??= { name, type }
  }
  const answers: WireRecord[] = []
  const authority: WireRecord[] = []
  let dnssecOk = false
  for (let i = 0; i < an + ns + ar; i++) {
    const name = r.name()
    const type = r.u16()
    r.u16()
    const ttl = r.u32()
    const len = r.u16()
    if (type === DNS_TYPES.OPT) {
      dnssecOk = (ttl & 0x8000) !== 0
      r.bytes(len)
      continue
    }
    const data = readRData(r, type, len)
    if (i < an) answers.push({ name, ttl, data })
    else if (i < an + ns) authority.push({ name, ttl, data })
  }
  return { id, flags, question, answers, authority, dnssecOk }
}

export const typeName = (code: number): TypeName | undefined => NAMES.get(code)
