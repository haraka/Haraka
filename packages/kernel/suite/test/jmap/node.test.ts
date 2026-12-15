import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { connect } from 'node:net'
import { describe, it } from 'node:test'
import { writeResponse } from '../../src/jmap/node.ts'

describe('writeResponse', () => {
  it('stops and cancels the body when the client goes away while the socket is full', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      pull: (c) => c.enqueue(new Uint8Array(64 * 1024)),
      cancel: () => {
        cancelled = true
      },
    })
    let written: Promise<void> = Promise.resolve()
    const server = createServer((_req, res) => {
      written = writeResponse(res, new Response(body))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    try {
      const socket = connect((server.address() as AddressInfo).port, '127.0.0.1')
      socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n')
      // read nothing, so the server's writes back up, then leave
      socket.pause()
      await new Promise((r) => setTimeout(r, 200))
      socket.destroy()
      await written
      assert.equal(cancelled, true)
    } finally {
      server.closeAllConnections()
      await new Promise((r) => server.close(r))
    }
  })
})
