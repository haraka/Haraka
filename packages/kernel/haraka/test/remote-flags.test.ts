import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { remoteState, SmtpSession } from '../src/smtp/state.ts'

// v3.4.2 connection.js set('remote.ip'): is_local from net_utils.is_local_ip, is_private from is_private_ip or is_local.
// is_local_ip is also true for this host's interface addresses (macOS binds fe80::1 to lo0), so none is listed here.
const table: [ip: string, local: boolean, isPrivate: boolean][] = [
  ['127.0.0.1', true, true],
  ['127.1.2.3', true, true],
  ['0.0.0.0', true, true],
  ['::1', true, true],
  ['::', true, true],
  ['0:0:0:0:0:0:0:1', true, true],
  ['::ffff:127.0.0.1', true, true],
  ['10.1.2.3', false, true],
  ['172.16.0.1', false, true],
  ['172.31.255.1', false, true],
  ['192.168.1.1', false, true],
  ['169.254.1.1', false, true],
  ['192.0.2.1', false, true],
  ['198.51.100.1', false, true],
  ['203.0.113.1', false, true],
  ['fe80::db8:1', false, true],
  ['fe90::1', false, true],
  ['febf::1', false, true],
  ['fc00::1', false, true],
  ['fd12:3456::1', false, true],
  ['172.32.0.1', false, false],
  ['8.8.8.8', false, false],
  ['2001:4860::8888', false, false],
  ['fec0::1', false, false],
]

describe('remote is_local / is_private (v3 parity)', () => {
  for (const [ip, local, isPrivate] of table) {
    it(`${ip}: local ${local}, private ${isPrivate}`, () => {
      const r = remoteState(ip, 25)
      assert.equal(r.is_local, local)
      assert.equal(r.is_private, isPrivate)
      assert.equal(r.every_hop_local, local)
      // a second connection from the address takes the remembered answer
      assert.deepEqual([remoteState(ip, 26).is_local, remoteState(ip, 26).is_private], [local, isPrivate])
    })
  }
})

describe('GHSA-6v9h-wrxr-mxvm: a PROXY header cannot make a remote client local', () => {
  const session = (proxyIp: string, clientIp: string) =>
    new SmtpSession('S' as never, {
      protocol: 'smtp',
      listener: { name: 'mx' } as never,
      remote: { ip: clientIp, port: 40000 },
      local: { ip: '127.0.0.1', port: 25, host: 'mx.test' },
      proxy: { proxyIp, proxyPort: 1 } as never,
      tls: null,
      scope: {} as never,
      host: {} as never,
      server: {},
    })

  it('every hop must be local: the proxy and the client it names', () => {
    const spoofed = session('198.51.100.1', '127.0.0.1')
    assert.equal(spoofed.remote.isLocal, true)
    assert.equal(spoofed.remote.everyHopLocal, false)
    assert.equal(session('127.0.0.1', '198.51.100.1').remote.everyHopLocal, false)
    assert.equal(session('127.0.0.1', '127.0.0.1').remote.everyHopLocal, true)
  })
})
