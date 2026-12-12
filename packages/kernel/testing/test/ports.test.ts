import assert from 'node:assert/strict'
import net from 'node:net'
import { it } from 'node:test'

import { closedPort } from '../src/index.ts'

const refusal = (port: number) =>
  new Promise<string | undefined>((resolve) => {
    const socket = net.connect(port, '127.0.0.1')
    socket.once('error', (e: NodeJS.ErrnoException) => resolve(e.code))
    socket.once('connect', () => {
      socket.destroy()
      resolve(undefined)
    })
  })

it('closedPort: a connection to the port is refused', async () => {
  assert.equal(await refusal(await closedPort()), 'ECONNREFUSED')
})

it('closedPort: listeners on OS-chosen ports never take it, so it stays refused', async () => {
  // Enough ports that a released one is taken with near certainty (the ephemeral range holds 16-28k ports).
  const n = 500
  const held = new Set<number>()
  for (let i = 0; i < n; i++) held.add(await closedPort())
  const listeners = Array.from({ length: n }, () => net.createServer())
  try {
    await Promise.all(listeners.map((l) => new Promise<void>((r) => l.listen(0, r))))
    const taken = listeners.map((l) => (l.address() as net.AddressInfo).port).filter((p) => held.has(p))
    assert.deepEqual(taken, [])
    for (const port of [...held].slice(0, 20)) assert.equal(await refusal(port), 'ECONNREFUSED')
  } finally {
    await Promise.all(listeners.map((l) => new Promise((r) => l.close(r))))
  }
})
