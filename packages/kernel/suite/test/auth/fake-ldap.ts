import net from 'node:net'

/** A BER TLV: tag, content and where it ends in the buffer. */
interface Tlv {
  readonly tag: number
  readonly content: Buffer
  readonly end: number
}

function readTlv(buf: Buffer, at: number): Tlv | null {
  if (at + 2 > buf.length) return null
  const tag = buf[at] as number
  let length = buf[at + 1] as number
  let start = at + 2
  if (length & 0x80) {
    const bytes = length & 0x7f
    if (start + bytes > buf.length) return null
    length = 0
    for (let i = 0; i < bytes; i++) length = (length << 8) | (buf[start + i] as number)
    start += bytes
  }
  if (start + length > buf.length) return null
  return { tag, content: buf.subarray(start, start + length), end: start + length }
}

function children(content: Buffer): Tlv[] {
  const out: Tlv[] = []
  for (let at = 0; at < content.length; ) {
    const t = readTlv(content, at) as Tlv
    out.push(t)
    at = t.end
  }
  return out
}

function tlv(tag: number, content: Buffer): Buffer {
  const n = content.length
  const length =
    n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff])
  return Buffer.concat([Buffer.from([tag]), length, content])
}

const octets = (s: string) => tlv(0x04, Buffer.from(s))
const message = (id: Buffer, op: Buffer) => tlv(0x30, Buffer.concat([tlv(0x02, id), op]))
const result = (tag: number, code: number) =>
  tlv(tag, Buffer.concat([tlv(0x0a, Buffer.from([code])), octets(''), octets('')]))

/** RFC 2696 simple paged results. */
const PAGED = '1.2.840.113556.1.4.319'

const intOf = (content: Buffer) => {
  let n = 0
  for (const b of content) n = n * 256 + b
  return n
}

/** The page size and cookie of a request's paged-results control, or null without one. */
function pagedOf(controls: Tlv | undefined): { size: number; cookie: string } | null {
  for (const control of controls ? children(controls.content) : []) {
    const [type, ...rest] = children(control.content)
    const value = rest.find((t) => t.tag === 0x04)
    if (type?.content.toString() !== PAGED || !value) continue
    const [size, cookie] = children((readTlv(value.content, 0) as Tlv).content) as [Tlv, Tlv]
    return { size: intOf(size.content), cookie: cookie.content.toString() }
  }
  return null
}

const pagedControl = (cookie: string) =>
  tlv(
    0xa0,
    tlv(
      0x30,
      Buffer.concat([
        octets(PAGED),
        octets(tlv(0x30, Buffer.concat([tlv(0x02, Buffer.from([0])), octets(cookie)])).toString('latin1')),
      ]),
    ),
  )

export interface FakeEntry {
  readonly dn: string
  readonly password: string
  readonly attributes: Readonly<Record<string, string>>
}

export interface LdapOp {
  readonly conn: number
  readonly op: 'bind' | 'search' | 'unbind'
  readonly dn: string
  /** Search: the entries the server sent back. */
  readonly sent?: number
}

export interface FakeLdap {
  readonly url: string
  /** Every operation the server answered, in order. */
  readonly ops: LdapOp[]
  connections: number
  /** The most connections open at once. */
  peakConnections: number
  /** While set, a paged search's next page is refused (busy). */
  failPaged: boolean
  /** The most searches received and not yet answered at once (with `deferred`). */
  peakSearches: number
  close(): Promise<void>
}

/**
 * Just enough of an LDAP server (RFC 4511 BER) to count the work a client makes it do: simple binds, searches (with
 * RFC 2696 paged results unless `paging: false`, one paged search per connection as slapd keeps them) and
 * unbinds.
 * A search matches an entry when its base is the entry's DN (base scope) or when the filter's bytes contain
 * one of the entry's attribute values (subtree scope); filters naming `member` or `nsAccountLock` (group and disabled
 * checks) match nothing.
 */
export async function startFakeLdap(
  entries: readonly FakeEntry[],
  /** `deferred`: searches are answered on a later turn of the event loop, so a client's concurrent ones overlap. */
  options: { readonly paging?: boolean; readonly deferred?: boolean } = {},
): Promise<FakeLdap> {
  const state: FakeLdap = {
    url: '',
    ops: [],
    connections: 0,
    peakConnections: 0,
    peakSearches: 0,
    failPaged: false,
    close: async () => {},
  }
  let inFlight = 0
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    state.peakConnections = Math.max(state.peakConnections, sockets.size)
    socket.on('close', () => sockets.delete(socket))
    const conn = ++state.connections
    let pagedSearch = 0
    let pending = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk])
      for (let msg = readTlv(pending, 0); msg; msg = readTlv(pending, 0)) {
        pending = pending.subarray(msg.end)
        const [id, op, controls] = children(msg.content) as [Tlv, Tlv, Tlv | undefined]
        if (op.tag === 0x60) {
          const [, name, auth] = children(op.content) as [Tlv, Tlv, Tlv]
          const dn = name.content.toString()
          state.ops.push({ conn, op: 'bind', dn })
          const ok = entries.some((e) => e.dn === dn && e.password === auth.content.toString())
          socket.write(message(id.content, result(0x61, ok ? 0 : 49)))
        } else if (op.tag === 0x63) {
          const answer = () => {
            const [base, scope, , , , , filter] = children(op.content) as Tlv[]
            const dn = (base as Tlv).content.toString()
            const raw = (filter as Tlv).content.toString('latin1')
            const subtree = (scope as Tlv).content[0] === 2
            const matches = /member|nsAccountLock/.test(raw)
              ? []
              : entries.filter((e) =>
                  subtree
                    ? Object.values(e.attributes).some((v) => raw.includes(v))
                    : e.dn.toLowerCase() === dn.toLowerCase(),
                )
            const paged = options.paging === false ? null : pagedOf(controls)
            // like slapd: one paged-results state per connection, so a newer paged search ends an older cookie
            if (paged && !paged.cookie) pagedSearch++
            const [serial, offset] = (paged?.cookie || `${pagedSearch}:0`).split(':').map(Number) as [number, number]
            if (paged && (serial !== pagedSearch || (paged.cookie && state.failPaged))) {
              state.ops.push({ conn, op: 'search', dn, sent: 0 })
              socket.write(message(id.content, result(0x65, serial === pagedSearch ? 51 : 2)))
              return
            }
            const from = paged ? offset : 0
            const to = paged ? from + paged.size : matches.length
            const page = matches.slice(from, to)
            state.ops.push({ conn, op: 'search', dn, sent: page.length })
            for (const e of page) {
              const attrs = Object.entries(e.attributes).map(([k, v]) =>
                tlv(0x30, Buffer.concat([octets(k), tlv(0x31, octets(v))])),
              )
              socket.write(
                message(id.content, tlv(0x64, Buffer.concat([octets(e.dn), tlv(0x30, Buffer.concat(attrs))]))),
              )
            }
            const missing = !subtree && matches.length === 0 && !entries.some((e) => e.dn === dn)
            const done = result(0x65, missing && !dn.startsWith('dc=') ? 32 : 0)
            const more = paged ? pagedControl(to < matches.length ? `${serial}:${to}` : '') : Buffer.alloc(0)
            socket.write(tlv(0x30, Buffer.concat([tlv(0x02, id.content), done, more])))
          }
          if (!options.deferred) answer()
          else {
            state.peakSearches = Math.max(state.peakSearches, ++inFlight)
            setImmediate(() => {
              inFlight--
              if (!socket.destroyed) answer()
            })
          }
        } else if (op.tag === 0x42) {
          state.ops.push({ conn, op: 'unbind', dn: '' })
          socket.end()
        }
      }
    })
    socket.on('error', () => {})
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as net.AddressInfo
  return Object.assign(state, {
    url: `ldap://127.0.0.1:${port}`,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  })
}
