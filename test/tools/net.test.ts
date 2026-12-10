import assert from 'node:assert/strict'
import net from 'node:net'
import { describe, it } from 'node:test'
import { waitForGreeting } from '../../tools/lib/net.ts'

describe('waitForGreeting', () => {
  it('retries a listener that closes before greeting, then reads the greeting', async () => {
    let accepted = 0
    const server = net.createServer((s) => (++accepted < 3 ? s.destroy() : s.end('* OK ready\r\n')))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address() as net.AddressInfo
    await waitForGreeting(port, '* OK', 10_000)
    assert.equal(accepted, 3)
    server.close()
  })
})
