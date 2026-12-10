import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import net from 'node:net'
import { describe, it } from 'node:test'
import { startDnsServer } from '../../conformance/outbound/dns-server.ts'

const listenTcp = (server: net.Server, port: number) =>
  new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })

const bindUdp = (socket: dgram.Socket, port: number) =>
  new Promise<void>((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(port, '127.0.0.1', () => {
      socket.off('error', reject)
      resolve()
    })
  })

/** A port whose TCP side is free and whose UDP side this test holds: another process may hold either half. */
async function heldUdpPort(): Promise<{ port: number; held: dgram.Socket }> {
  for (let i = 0; i < 20; i++) {
    const tcp = net.createServer()
    await listenTcp(tcp, 0)
    const port = (tcp.address() as net.AddressInfo).port
    const held = dgram.createSocket('udp4')
    const ok = await bindUdp(held, port).then(
      () => true,
      () => false,
    )
    await new Promise((r) => tcp.close(r))
    if (ok) return { port, held }
    held.close()
  }
  throw new Error('no port with a free TCP side and a bindable UDP side')
}

describe('outbound DNS server fixture', () => {
  it('rejects, leaving nothing listening, when the UDP twin of its port is taken', async () => {
    const { port, held } = await heldUdpPort()
    try {
      await assert.rejects(startDnsServer({}, { port }), { code: 'EADDRINUSE' })
      const probe = net.createServer()
      await listenTcp(probe, port)
      await new Promise((r) => probe.close(r))
    } finally {
      await new Promise<void>((r) => held.close(r))
    }
  })
})
