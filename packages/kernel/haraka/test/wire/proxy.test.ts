import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseProxy, PROXY_V1_MAX } from '../../src/wire/proxy.ts'

const SIG = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a])
const v2 = (verCmd: number, fam: number, body: Buffer) => {
  const len = Buffer.alloc(2)
  len.writeUInt16BE(body.length)
  return Buffer.concat([SIG, Buffer.from([verCmd, fam]), len, body])
}
const tlv = (type: number, value: Buffer) => {
  const len = Buffer.alloc(2)
  len.writeUInt16BE(value.length)
  return Buffer.concat([Buffer.from([type]), len, value])
}
const ports = (a: number, b: number) => {
  const p = Buffer.alloc(4)
  p.writeUInt16BE(a, 0)
  p.writeUInt16BE(b, 2)
  return p
}
const done = (bytes: Uint8Array, versions?: (1 | 2)[]) => {
  const r = parseProxy(bytes, versions)
  assert.equal(r.status, 'done', JSON.stringify(r))
  return r as Extract<typeof r, { status: 'done' }>
}
const err = (bytes: Uint8Array, versions?: (1 | 2)[]) => {
  const r = parseProxy(bytes, versions)
  assert.equal(r.status, 'error')
  return (r as { reason: string }).reason
}

describe('PROXY v1', () => {
  it('parses TCP4, TCP6 and UNKNOWN, leaving the rest', () => {
    const r = done(Buffer.from('PROXY TCP4 192.0.2.1 198.51.100.2 56324 25\r\nEHLO x\r\n'))
    assert.deepEqual(r.header, {
      version: 1,
      command: 'proxy',
      family: 'tcp4',
      source: { ip: '192.0.2.1', port: 56324 },
      destination: { ip: '198.51.100.2', port: 25 },
      tlvs: new Map(),
    })
    assert.equal(r.consumed, 44)
    assert.equal(done(Buffer.from('PROXY TCP6 2001:db8::1 ::1 1 2\r\n')).header.family, 'tcp6')
    assert.deepEqual(done(Buffer.from('PROXY UNKNOWN whatever\r\n')).header.source, null)
  })

  it('waits for more bytes and refuses malformed lines', () => {
    assert.equal(parseProxy(Buffer.from('PRO')).status, 'incomplete')
    assert.equal(parseProxy(Buffer.from('PROXY TCP4 1.2.3.4')).status, 'incomplete')
    assert.match(err(Buffer.from(`PROXY ${'x'.repeat(PROXY_V1_MAX)}`)), /too long/)
    assert.match(err(Buffer.from(`PROXY ${'x'.repeat(PROXY_V1_MAX)}\r\n`)), /too long/)
    assert.match(err(Buffer.from('PROXY TCP4 1.2.3.4 5.6.7.8 1 2\n')), /CRLF/)
    assert.match(err(Buffer.from('PROXY TCP4 1.2.3.4 5.6.7.8 1\r\n')), /6 fields/)
    assert.match(err(Buffer.from('PROXY UDP4 1.2.3.4 5.6.7.8 1 2\r\n')), /unknown protocol/)
    assert.match(err(Buffer.from('PROXY TCP4 ::1 5.6.7.8 1 2\r\n')), /bad address/)
    assert.match(err(Buffer.from('PROXY TCP6 ::1 1.2.3.4 1 2\r\n')), /bad address/)
    assert.match(err(Buffer.from('PROXY TCP4 1.2.3.4 5.6.7.8 01 2\r\n')), /bad port/)
    assert.match(err(Buffer.from('PROXY TCP4 1.2.3.4 5.6.7.8 1 65536\r\n')), /bad port/)
    assert.match(err(Buffer.from('PROXY TCP4 1.2.3.4 5.6.7.8 65536 1\r\n')), /bad port/)
    assert.match(err(Buffer.from('EHLO x\r\n')), /not a PROXY/)
  })

  it('honours the allowed versions', () => {
    assert.match(err(Buffer.from('PROXY UNKNOWN\r\n'), [2]), /not a PROXY/)
    assert.match(err(v2(0x21, 0x00, Buffer.alloc(0)), [1]), /not a PROXY/)
    assert.equal(parseProxy(new Uint8Array(0), []).status, 'incomplete')
  })
})

describe('PROXY v2', () => {
  it('parses TCP4 with TLVs from a plain Uint8Array', () => {
    const body = Buffer.concat([
      Buffer.from([192, 0, 2, 1, 198, 51, 100, 2]),
      ports(1234, 465),
      tlv(0x05, Buffer.from('uid-1')),
      tlv(0x20, Buffer.from([1, 0, 0, 0, 0])),
    ])
    const bytes = Buffer.concat([v2(0x21, 0x11, body), Buffer.from('rest')])
    const r = done(new Uint8Array(bytes))
    assert.equal(r.consumed, bytes.length - 4)
    assert.deepEqual(r.header.source, { ip: '192.0.2.1', port: 1234 })
    assert.deepEqual(r.header.destination, { ip: '198.51.100.2', port: 465 })
    assert.equal(Buffer.from(r.header.tlvs.get(0x05) as Uint8Array).toString(), 'uid-1')
    assert.equal(r.header.tlvs.size, 2)
  })

  it('parses TCP6, UDP, unix, LOCAL and UNSPEC', () => {
    const a6 = Buffer.alloc(16)
    a6.writeUInt16BE(0x2001, 0)
    a6.writeUInt16BE(0x0db8, 2)
    a6[15] = 1
    const b6 = Buffer.alloc(16)
    b6[15] = 1
    const r6 = done(v2(0x21, 0x21, Buffer.concat([a6, b6, ports(1, 2)])))
    assert.deepEqual(r6.header.source, { ip: '2001:db8::1', port: 1 })
    assert.deepEqual(r6.header.destination, { ip: '::1', port: 2 })
    assert.equal(done(v2(0x21, 0x22, Buffer.concat([a6, b6, ports(1, 2)]))).header.family, 'udp6')
    assert.equal(done(v2(0x21, 0x12, Buffer.concat([Buffer.alloc(8), ports(1, 2)]))).header.family, 'udp4')
    const unix = Buffer.alloc(216)
    unix.write('/tmp/a.sock', 0)
    unix.fill(0x61, 108, 216)
    const ru = done(v2(0x21, 0x31, unix))
    assert.deepEqual(ru.header.source, { ip: '/tmp/a.sock', port: 0 })
    assert.equal(ru.header.destination?.ip, 'a'.repeat(108))
    assert.equal(done(v2(0x21, 0x32, unix)).header.family, 'unix-dgram')
    const local = done(v2(0x20, 0x11, Buffer.concat([Buffer.alloc(8), ports(1, 2)])))
    assert.equal(local.header.command, 'local')
    assert.equal(local.header.source, null)
    assert.equal(done(v2(0x21, 0x00, Buffer.alloc(0))).header.family, 'unknown')
  })

  it('waits for the whole header and refuses malformed ones', () => {
    assert.equal(parseProxy(SIG.subarray(0, 5)).status, 'incomplete')
    assert.equal(parseProxy(Buffer.concat([SIG, Buffer.from([0x21])])).status, 'incomplete')
    const full = v2(0x21, 0x11, Buffer.concat([Buffer.alloc(8), ports(1, 2)]))
    assert.equal(parseProxy(full.subarray(0, full.length - 1)).status, 'incomplete')
    assert.match(err(v2(0x11, 0x11, Buffer.alloc(12))), /bad version/)
    assert.match(err(v2(0x22, 0x11, Buffer.alloc(12))), /bad command/)
    assert.match(err(v2(0x21, 0x41, Buffer.alloc(12))), /bad address family/)
    assert.match(err(v2(0x21, 0x11, Buffer.alloc(4))), /too short/)
    assert.match(err(v2(0x21, 0x21, Buffer.alloc(12))), /too short/)
    assert.match(err(v2(0x21, 0x31, Buffer.alloc(12))), /too short/)
    assert.match(err(v2(0x21, 0x11, Buffer.concat([Buffer.alloc(12), Buffer.from([1, 0])]))), /truncated TLV/)
    assert.match(err(v2(0x21, 0x11, Buffer.concat([Buffer.alloc(12), Buffer.from([1, 0, 5, 1])]))), /truncated TLV/)
  })
})
