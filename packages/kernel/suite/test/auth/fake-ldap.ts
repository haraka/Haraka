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

export interface FakeEntry {
  readonly dn: string
  readonly password: string
  readonly attributes: Readonly<Record<string, string>>
}

export interface LdapOp {
  readonly conn: number
  readonly op: 'bind' | 'search' | 'unbind'
  readonly dn: string
}

export interface FakeLdap {
  readonly url: string
  /** Every operation the server answered, in order. */
  readonly ops: LdapOp[]
  connections: number
  close(): Promise<void>
}

/**
 * Just enough of an LDAP server (RFC 4511 BER) to count the work a client makes it do: simple binds, searches and
 * unbinds. A search matches an entry when its base is the entry's DN (base scope) or when the filter's bytes contain
 * one of the entry's attribute values (subtree scope); filters naming `member` or `nsAccountLock` (group and disabled
 * checks) match nothing.
 */
export async function startFakeLdap(entries: readonly FakeEntry[]): Promise<FakeLdap> {
  const state: FakeLdap = { url: '', ops: [], connections: 0, close: async () => {} }
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    const conn = ++state.connections
    let pending = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk])
      for (let msg = readTlv(pending, 0); msg; msg = readTlv(pending, 0)) {
        pending = pending.subarray(msg.end)
        const [id, op] = children(msg.content) as [Tlv, Tlv]
        if (op.tag === 0x60) {
          const [, name, auth] = children(op.content) as [Tlv, Tlv, Tlv]
          const dn = name.content.toString()
          state.ops.push({ conn, op: 'bind', dn })
          const ok = entries.some((e) => e.dn === dn && e.password === auth.content.toString())
          socket.write(message(id.content, result(0x61, ok ? 0 : 49)))
        } else if (op.tag === 0x63) {
          const [base, scope, , , , , filter] = children(op.content) as Tlv[]
          const dn = (base as Tlv).content.toString()
          state.ops.push({ conn, op: 'search', dn })
          const raw = (filter as Tlv).content.toString('latin1')
          const subtree = (scope as Tlv).content[0] === 2
          const matches = /member|nsAccountLock/.test(raw)
            ? []
            : entries.filter((e) =>
                subtree
                  ? Object.values(e.attributes).some((v) => raw.includes(v))
                  : e.dn.toLowerCase() === dn.toLowerCase(),
              )
          for (const e of matches) {
            const attrs = Object.entries(e.attributes).map(([k, v]) =>
              tlv(0x30, Buffer.concat([octets(k), tlv(0x31, octets(v))])),
            )
            socket.write(message(id.content, tlv(0x64, Buffer.concat([octets(e.dn), tlv(0x30, Buffer.concat(attrs))]))))
          }
          const missing = !subtree && matches.length === 0 && !entries.some((e) => e.dn === dn)
          socket.write(message(id.content, result(0x65, missing && !dn.startsWith('dc=') ? 32 : 0)))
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
