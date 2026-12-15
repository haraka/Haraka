import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { harness } from './support.ts'
import { encodeFrame, RawClient } from './push/ws-helpers.ts'

const auth = { Authorization: 'Bearer alice-token' }
const port = (url: string) => Number(new URL(url).port)
const echo = (id: string) =>
  JSON.stringify({
    '@type': 'Request',
    id,
    using: ['urn:ietf:params:jmap:core'],
    methodCalls: [['Core/echo', {}, 'c']],
  })

describe('JMAP over WebSocket limits (RFC 8887)', () => {
  it('answers messages past maxConcurrentRequests with a limit error instead of queueing them', async () => {
    const h = await harness({ server: { limits: { maxConcurrentRequests: 2 } } })
    try {
      const c = await RawClient.handshake(port(h.url), auth)
      c.socket.write(
        Buffer.concat(Array.from({ length: 6 }, (_, i) => encodeFrame({ opcode: 1, payload: echo(`r${i}`) }))),
      )
      const replies: { '@type': string; type?: string; limit?: string }[] = []
      while (replies.length < 6) {
        const f = await c.nextFrame()
        if (!f) break
        if (f.opcode === 1) replies.push(JSON.parse(f.payload.toString()))
      }
      const limited = replies.filter((r) => r['@type'] === 'RequestError')
      assert.equal(limited.length, 4)
      for (const r of limited)
        assert.deepEqual([r.type, r.limit], ['urn:ietf:params:jmap:error:limit', 'maxConcurrentRequests'])
      assert.equal(replies.filter((r) => r['@type'] === 'Response').length, 2)
      c.socket.destroy()
    } finally {
      await h.close()
    }
  })

  it('pings the peer and drops one that never answers', async () => {
    const h = await harness({ server: { webSocketPingMs: 30 } })
    try {
      const c = await RawClient.handshake(port(h.url), auth)
      const f = await c.nextFrame()
      assert.equal(f?.opcode, 9)
      await c.ended
    } finally {
      await h.close()
    }
  })
})
