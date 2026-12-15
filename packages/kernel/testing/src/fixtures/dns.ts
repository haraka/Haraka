// biome-ignore-all lint/suspicious/noImplicitAnyLet: ported from haraka-test-fixtures 1.7.2 as written
// biome-ignore-all lint/suspicious/noAssignInExpressions: ported from haraka-test-fixtures 1.7.2 as written
// biome-ignore-all lint/suspicious/noExplicitAny: v3 compat objects and plugin APIs are untyped; plugins add expando properties
import dgram from 'node:dgram'
import { promises as dnsPromises } from 'node:dns'

import ipaddr from 'ipaddr.js'

const { Resolver } = dnsPromises

// QTYPE / RR TYPE codes
const TYPE = { A: 1, MX: 15, TXT: 16, AAAA: 28 }

// RCODEs (RFC 1035 §4.1.1 + RFC 6895)
const RCODE: Record<string, number> = { NOERROR: 0, FORMERR: 1, SERVFAIL: 2, NXDOMAIN: 3, NOTIMP: 4, REFUSED: 5 }

function normalizeName(name: any) {
  return String(name).toLowerCase().replace(/\.$/, '')
}

// Decode the (single, uncompressed) question. Queries never use name
// compression, so a plain label loop is sufficient.
function parseQuestion(msg: any) {
  const labels = []
  let off = 12
  for (;;) {
    const len = msg[off]
    if (len === undefined) throw new Error('truncated question')
    if (len === 0) {
      off += 1
      break
    }
    if (len & 0xc0) throw new Error('unexpected compression in question')
    labels.push(msg.toString('ascii', off + 1, off + 1 + len))
    off += 1 + len
  }
  const qtype = msg.readUInt16BE(off)
  const qclass = msg.readUInt16BE(off + 2)
  return { name: labels.join('.').toLowerCase(), qtype, qclass, qEnd: off + 4 }
}

// Encode a domain name as a sequence of length-prefixed labels (no
// compression). Resolvers accept uncompressed names inside RDATA.
function encodeName(name: any) {
  const bufs = []
  for (const label of normalizeName(name).split('.')) {
    const b = Buffer.from(label, 'ascii')
    if (b.length > 63) throw new Error(`label too long: ${label}`)
    bufs.push(Buffer.from([b.length]), b)
  }
  bufs.push(Buffer.from([0]))
  return Buffer.concat(bufs)
}

function ipBytes(addr: any) {
  return Buffer.from(ipaddr.parse(addr).toByteArray())
}

function mxRdata({ preference = 10, exchange }: { preference?: number; exchange: string }) {
  const pref = Buffer.alloc(2)
  pref.writeUInt16BE(preference, 0)
  return Buffer.concat([pref, encodeName(exchange)])
}

function txtRdata(txt: any) {
  const strings = Array.isArray(txt) ? txt : [txt]
  const bufs = []
  for (const s of strings) {
    const b = Buffer.from(String(s), 'utf8')
    if (b.length > 255) throw new Error('TXT string > 255 bytes')
    bufs.push(Buffer.from([b.length]), b)
  }
  return Buffer.concat(bufs)
}

// Resolve a zone definition + query type into { rcode, answers }.
function answerFor(zone: any, qtype: any) {
  if (!zone) return { rcode: RCODE.NXDOMAIN, answers: [] }
  if (zone.rcode) {
    const rc = RCODE[String(zone.rcode).toUpperCase()]
    if (rc === undefined) throw new Error(`unknown rcode: ${zone.rcode}`)
    return { rcode: rc, answers: [] }
  }

  const answers = []
  if (qtype === TYPE.A && zone.a) for (const ip of zone.a) answers.push({ type: TYPE.A, rdata: ipBytes(ip) })
  if (qtype === TYPE.AAAA && zone.aaaa)
    for (const ip of zone.aaaa) answers.push({ type: TYPE.AAAA, rdata: ipBytes(ip) })
  if (qtype === TYPE.MX && zone.mx) for (const mx of zone.mx) answers.push({ type: TYPE.MX, rdata: mxRdata(mx) })
  if (qtype === TYPE.TXT && zone.txt) answers.push({ type: TYPE.TXT, rdata: txtRdata(zone.txt) })

  // Name exists but has no record of this type: NOERROR / 0 answers,
  // which the resolver surfaces as ENODATA.
  return { rcode: RCODE.NOERROR, answers }
}

// One answer RR. NAME is a compression pointer to the question name at
// offset 12 (0xC00C), which every resolver understands.
function encodeRR({ type, ttl = 300, rdata }: { type: number; ttl?: number; rdata: Buffer }) {
  const head = Buffer.alloc(12)
  head.writeUInt16BE(0xc00c, 0) // NAME -> pointer to question
  head.writeUInt16BE(type, 2) // TYPE
  head.writeUInt16BE(1, 4) // CLASS IN
  head.writeUInt32BE(ttl, 6) // TTL
  head.writeUInt16BE(rdata.length, 10) // RDLENGTH
  return Buffer.concat([head, rdata])
}

function buildResponse(query: any, qEnd: any, rcode: any, answers: any) {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(query.readUInt16BE(0), 0) // copy ID
  const rd = (query.readUInt16BE(2) >> 8) & 0x01 // copy RD bit
  // QR=1, Opcode=0, AA=1, TC=0, RD, RA=1, Z=0, RCODE
  const flags = 0x8000 | (1 << 10) | (rd << 8) | (1 << 7) | (rcode & 0x0f)
  header.writeUInt16BE(flags, 2)
  header.writeUInt16BE(query.readUInt16BE(4), 4) // QDCOUNT (echo)
  header.writeUInt16BE(answers.length, 6) // ANCOUNT
  // NSCOUNT / ARCOUNT remain 0
  const question = query.subarray(12, qEnd)
  return Buffer.concat([header, question, ...answers.map(encodeRR)])
}

// Point an existing thing at this test server.
//  - a node:dns promises Resolver  -> setServers()
//  - haraka-net-utils' dns_config  -> patch its cached singleton
// Returns a restore() function. Kept dependency-free: the caller passes
// the object (e.g. require('haraka-net-utils/lib/dns_config')).
function patch(target: any, port: any) {
  const servers = [`127.0.0.1:${port}`]
  if (target && typeof target.getDnsResolver === 'function') {
    const r = target.getDnsResolver()
    const prev = r.getServers()
    r.setServers(servers)
    return () => r.setServers(prev)
  }
  if (target && typeof target.setServers === 'function') {
    const prev = target.getServers()
    target.setServers(servers)
    return () => target.setServers(prev)
  }
  throw new Error('patch(): expected a node:dns Resolver or a dns_config module')
}

export function start(zones: Record<string, any> = {}, opts: { port?: number } = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const map = new Map()
    const setZone = (name: string, cfg: any) => map.set(normalizeName(name), cfg)
    for (const [name, cfg] of Object.entries(zones)) setZone(name, cfg)

    const sock = dgram.createSocket('udp4')
    const pending = new Set<NodeJS.Timeout>()

    sock.on('message', (msg, rinfo) => {
      let q
      try {
        q = parseQuestion(msg)
      } catch {
        return // malformed packet: stay silent
      }
      const zone = map.get(q.name)
      if (zone?.drop) return // simulate a black hole (-> ETIMEOUT)

      const send = () => {
        let resp
        try {
          const { rcode, answers } = answerFor(zone, q.qtype)
          resp = buildResponse(msg, q.qEnd, rcode, answers)
        } catch {
          resp = buildResponse(msg, q.qEnd, RCODE.SERVFAIL, [])
        }
        sock.send(resp, rinfo.port, rinfo.address)
      }

      if (!zone?.delayMs) return send()
      const timer = setTimeout(() => {
        pending.delete(timer)
        send()
      }, zone.delayMs)
      pending.add(timer)
    })

    sock.once('error', reject)
    sock.bind(opts.port || 0, '127.0.0.1', () => {
      const { port, address } = sock.address()
      resolve({
        port,
        address,
        setZone,
        clearZones: () => map.clear(),
        close: () => {
          for (const timer of pending) clearTimeout(timer)
          pending.clear()
          return new Promise<void>((r) => sock.close(() => r()))
        },
        // A fresh node:dns Resolver already pointed at this server. The default timeout is long: a loaded machine answers
        // late, and a test that wants a timeout passes its own.
        resolver: ({ timeout = 10_000, tries = 1 } = {}) => {
          const r = new Resolver({ timeout, tries })
          r.setServers([`127.0.0.1:${port}`])
          return r
        },
        // Point an existing Resolver / dns_config at this server.
        patch: (target: any) => patch(target, port),
      })
    })
  })
}

export { TYPE, RCODE }
