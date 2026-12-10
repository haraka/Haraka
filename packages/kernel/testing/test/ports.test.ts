import assert from 'node:assert/strict'
import net from 'node:net'
import { it } from 'node:test'

import { closedPort } from '../src/index.ts'

it('closedPort: a connection to the port is refused', async () => {
  const port = await closedPort()
  const socket = net.connect(port, '127.0.0.1')
  const [err] = (await new Promise((resolve) => socket.once('error', (e) => resolve([e])))) as [NodeJS.ErrnoException]
  assert.equal(err.code, 'ECONNREFUSED')
})
