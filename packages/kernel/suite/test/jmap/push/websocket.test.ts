import assert from 'node:assert/strict'
import { once } from 'node:events'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { Duplex } from 'node:stream'
import { acceptKey, handshakeHeaders, WebSocketConnection } from '../../../src/jmap/push/websocket.ts'
import { closed, closePayload, encodeFrame, type Harness, KEY, RawClient, request, startServer } from './ws-helpers.ts'

const TEXT = 0x1
const BINARY = 0x2
const CLOSE = 0x8
const PING = 0x9
const PONG = 0xa

describe('RFC 6455 handshake', () => {
  it('computes the §1.3 Sec-WebSocket-Accept example', () => {
    assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=')
  })

  const base = {
    host: 'example.com',
    upgrade: 'WebSocket',
    connection: 'keep-alive, Upgrade',
    'sec-websocket-key': KEY,
    'sec-websocket-version': '13',
  }

  it('picks the first subprotocol the client offered that the server supports', () => {
    const hs = handshakeHeaders(
      'GET',
      { ...base, 'sec-websocket-protocol': 'chat, jmap, x' },
      { protocols: ['x', 'jmap'] },
    )
    assert.deepEqual(hs, {
      ok: true,
      protocol: 'jmap',
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Accept': 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=',
        'Sec-WebSocket-Protocol': 'jmap',
      },
    })
    const arr = handshakeHeaders('GET', { ...base, 'sec-websocket-protocol': ['a', 'x'] } as never, {
      protocols: ['x'],
    })
    assert.equal(arr.ok && arr.protocol, 'x')
  })

  it('omits the subprotocol header when none matches and none is required', () => {
    const hs = handshakeHeaders('GET', base, { protocols: ['jmap'] })
    assert.ok(hs.ok)
    assert.equal(hs.protocol, '')
    assert.equal('Sec-WebSocket-Protocol' in hs.headers, false)
  })

  it('refuses invalid requests', () => {
    const cases: [string, Record<string, string | undefined>, number, RegExp][] = [
      ['POST', base, 400, /GET/],
      ['GET', { ...base, host: undefined }, 400, /Host/],
      ['GET', { ...base, upgrade: 'h2c' }, 400, /Upgrade/],
      ['GET', { ...base, upgrade: undefined }, 400, /Upgrade/],
      ['GET', { ...base, connection: 'keep-alive' }, 400, /Connection/],
      ['GET', { ...base, 'sec-websocket-version': '8' }, 426, /version/],
      ['GET', { ...base, 'sec-websocket-key': 'c2hvcnQ=' }, 400, /Key/],
      ['GET', { ...base, 'sec-websocket-key': undefined }, 400, /Key/],
      ['GET', { ...base, 'sec-websocket-protocol': 'chat' }, 400, /subprotocol/],
    ]
    for (const [method, headers, status, reason] of cases) {
      const hs = handshakeHeaders(method, headers, { protocols: ['jmap'], requireProtocol: true })
      assert.equal(hs.ok, false)
      assert.ok(!hs.ok)
      assert.equal(hs.status, status)
      assert.match(hs.reason, reason)
    }
    const v = handshakeHeaders('GET', { ...base, 'sec-websocket-version': '8' }, { protocols: [] })
    assert.deepEqual(!v.ok && v.headers, { 'Sec-WebSocket-Version': '13' })
  })
})

describe('RFC 6455 server over node:http', () => {
  let h: Harness
  beforeEach(async () => {
    h = await startServer({ maxMessageBytes: 1024, closeTimeoutMs: 200 })
  })
  afterEach(() => h.close())

  async function pair(extra?: Record<string, string>, first?: Buffer) {
    const client = await RawClient.handshake(h.port, extra, first)
    const ws = await h.next()
    return { client, ws, closing: closed(ws) }
  }

  it('answers 101 with the accept key and subprotocol', async () => {
    const { client, ws } = await pair({ 'Sec-WebSocket-Protocol': 'chat, jmap' })
    assert.equal(client.status, 'HTTP/1.1 101 Switching Protocols')
    assert.equal(client.headers.get('sec-websocket-accept'), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=')
    assert.equal(client.headers.get('sec-websocket-protocol'), 'jmap')
    assert.equal(ws.protocol, 'jmap')
    assert.equal(ws.closed, false)
  })

  it('writes 400 or 426 and closes the socket on a bad handshake', async () => {
    const bad = await RawClient.open(h.port, request({ 'Sec-WebSocket-Key': 'nope' }))
    assert.equal(bad.status, 'HTTP/1.1 400 Bad Request')
    assert.equal(bad.headers.get('connection'), 'close')
    await bad.ended
    const old = await RawClient.open(h.port, request({ 'Sec-WebSocket-Version': '8' }))
    assert.equal(old.status, 'HTTP/1.1 426 Upgrade Required')
    assert.equal(old.headers.get('sec-websocket-version'), '13')
    await old.ended
  })

  it('delivers text messages, including bytes that arrived with the handshake', async () => {
    const { client, ws } = await pair({}, encodeFrame({ opcode: TEXT, payload: 'early' }))
    const got = h.messages(ws)
    client.send({ opcode: TEXT, payload: '\uFEFF{"@type":"Request"}' })
    client.send({ opcode: TEXT, payload: 'x'.repeat(300) })
    while (got.length < 3) await once(ws, 'message')
    assert.deepEqual(got, ['early', '\uFEFF{"@type":"Request"}', 'x'.repeat(300)])
  })

  it('sends text frames with 7-, 16- and 64-bit lengths', async () => {
    const { client, ws } = await pair()
    for (const size of [5, 300, 70_000]) {
      ws.send('a'.repeat(size))
      const f = await client.nextFrame()
      assert.ok(f)
      assert.equal(f.fin, true)
      assert.equal(f.opcode, TEXT)
      assert.equal(f.payload.length, size)
    }
  })

  it('reassembles fragments, with control frames interleaved', async () => {
    const { client, ws } = await pair()
    client.send({ opcode: TEXT, payload: 'Hel', fin: false })
    client.send({ opcode: PING, payload: 'p' })
    client.send({ opcode: 0, payload: 'lo ', fin: false })
    client.send({ opcode: 0, payload: 'wörld' })
    const [text] = await once(ws, 'message')
    assert.equal(text, 'Hello wörld')
    const pong = await client.nextFrame()
    assert.deepEqual(pong, { fin: true, opcode: PONG, payload: Buffer.from('p') })
  })

  it('parses the same bytes fed one at a time', async () => {
    const { client, ws } = await pair()
    const got: string[] = []
    ws.on('message', (t) => got.push(t))
    const bytes = Buffer.concat([
      encodeFrame({ opcode: TEXT, payload: 'one' }),
      encodeFrame({ opcode: TEXT, payload: 'tw', fin: false }),
      encodeFrame({ opcode: 0, payload: 'o' }),
      encodeFrame({ opcode: TEXT, payload: 'y'.repeat(200) }),
    ])
    for (const b of bytes) {
      client.socket.write(Buffer.of(b))
      await new Promise((resolve) => setImmediate(resolve))
    }
    while (got.length < 3) await once(ws, 'message')
    assert.deepEqual(got, ['one', 'two', 'y'.repeat(200)])
  })

  it('ignores unsolicited pongs and answers pings with the same payload', async () => {
    const { client } = await pair()
    client.send({ opcode: PONG, payload: 'unsolicited' })
    client.send({ opcode: PING, payload: Buffer.alloc(125, 1) })
    assert.deepEqual(await client.nextFrame(), { fin: true, opcode: PONG, payload: Buffer.alloc(125, 1) })
  })

  it('echoes a client Close and closes TCP first (§7.1.1)', async () => {
    const { client, ws, closing } = await pair()
    client.send({ opcode: CLOSE, payload: closePayload(4000, 'bye') })
    assert.deepEqual(await client.nextFrame(), { fin: true, opcode: CLOSE, payload: closePayload(4000) })
    await client.ended
    assert.deepEqual(await closing, [4000, 'bye'])
    assert.equal(ws.closed, true)
  })

  it('echoes an empty Close and reports 1005', async () => {
    const { client, closing } = await pair()
    client.send({ opcode: CLOSE })
    assert.deepEqual(await client.nextFrame(), { fin: true, opcode: CLOSE, payload: Buffer.alloc(0) })
    assert.deepEqual(await closing, [1005, ''])
  })

  it('completes a server-initiated close and ignores data after it', async () => {
    const { client, ws, closing } = await pair()
    const got: string[] = []
    ws.on('message', (t) => got.push(t))
    ws.close(1001, 'restart')
    ws.close()
    ws.send('dropped')
    assert.equal(ws.closed, true)
    assert.deepEqual(await client.nextFrame(), { fin: true, opcode: CLOSE, payload: closePayload(1001, 'restart') })
    client.send({ opcode: TEXT, payload: 'late' })
    client.send({ opcode: PING })
    client.send({ opcode: CLOSE, payload: closePayload(1001) })
    assert.equal(await client.nextFrame(), undefined)
    assert.deepEqual(await closing, [1001, ''])
    assert.deepEqual(got, [])
  })

  it('destroys the socket when the peer never answers a Close', async () => {
    const { client, ws, closing } = await pair()
    ws.close(1000)
    assert.equal(await client.closeCode(), 1000)
    assert.deepEqual(await closing, [1000, ''])
  })

  it('destroys the socket when the peer sends Close but keeps TCP open', async () => {
    const { client, closing } = await pair()
    client.socket.allowHalfOpen = true
    client.send({ opcode: CLOSE, payload: closePayload(1000) })
    assert.deepEqual(await closing, [1000, ''])
  })

  it('validates close arguments', async () => {
    const { ws } = await pair()
    assert.throws(() => ws.close(1005), RangeError)
    assert.throws(() => ws.close(999), RangeError)
    assert.throws(() => ws.close(5000), RangeError)
    assert.throws(() => ws.close(1000, 'x'.repeat(124)), RangeError)
  })

  it('reports 1006 when TCP drops without a Close', async () => {
    const { client, closing } = await pair()
    client.socket.destroy()
    assert.deepEqual(await closing, [1006, ''])
  })

  it('reports 1006 on a reset connection', async () => {
    const { client, ws, closing } = await pair()
    client.socket.resetAndDestroy()
    await closing
    assert.equal(ws.closed, true)
    ws.send('after reset')
  })

  const failures: [string, Buffer[], number][] = [
    ['an unmasked frame', [encodeFrame({ opcode: TEXT, payload: 'hi', masked: false })], 1002],
    ['a reserved bit', [encodeFrame({ opcode: TEXT, payload: 'hi', rsv: 4 })], 1002],
    ['a reserved data opcode', [encodeFrame({ opcode: 0x3 })], 1002],
    ['a reserved control opcode', [encodeFrame({ opcode: 0xb })], 1002],
    ['a binary message (RFC 8887 §4.2)', [encodeFrame({ opcode: BINARY, payload: 'b' })], 1003],
    ['a fragmented ping', [encodeFrame({ opcode: PING, fin: false })], 1002],
    ['a ping over 125 bytes', [encodeFrame({ opcode: PING, payload: Buffer.alloc(126) })], 1002],
    ['a continuation with nothing to continue', [encodeFrame({ opcode: 0, payload: 'x' })], 1002],
    [
      'a new message inside a fragmented one',
      [encodeFrame({ opcode: TEXT, payload: 'a', fin: false }), encodeFrame({ opcode: TEXT, payload: 'b' })],
      1002,
    ],
    ['invalid UTF-8', [encodeFrame({ opcode: TEXT, payload: Buffer.of(0x68, 0xc3, 0x28) })], 1007],
    ['a frame over maxMessageBytes', [encodeFrame({ opcode: TEXT, payload: Buffer.alloc(1025, 97) })], 1009],
    ['a 64-bit length beyond the limit', [encodeFrame({ opcode: TEXT, length: 2n ** 63n })], 1009],
    [
      'fragments summing over maxMessageBytes',
      [
        encodeFrame({ opcode: TEXT, payload: Buffer.alloc(600, 97), fin: false }),
        encodeFrame({ opcode: 0, payload: Buffer.alloc(600, 97) }),
      ],
      1009,
    ],
    ['a one-byte Close body', [encodeFrame({ opcode: CLOSE, payload: Buffer.of(3) })], 1002],
    ['a Close with code 1005', [encodeFrame({ opcode: CLOSE, payload: closePayload(1005) })], 1002],
    ['a Close with an invalid UTF-8 reason', [encodeFrame({ opcode: CLOSE, payload: Buffer.of(3, 232, 0xff) })], 1007],
  ]
  for (const [what, frames, code] of failures) {
    it(`fails the connection with ${code} on ${what}`, async () => {
      const { client, closing } = await pair()
      for (const f of frames) client.send(f)
      client.send({ opcode: TEXT, payload: 'after the failure' })
      assert.equal(await client.closeCode(), code)
      await client.ended
      assert.equal((await closing)[0], code)
    })
  }

  it('waits for a split 64-bit length before judging it', async () => {
    const { client, closing } = await pair()
    const frame = encodeFrame({ opcode: TEXT, length: 2n ** 40n })
    client.send(frame.subarray(0, 6))
    await new Promise((resolve) => setTimeout(resolve, 20))
    client.send(frame.subarray(6))
    assert.equal((await closing)[0], 1009)
  })

  it('accepts a message exactly at maxMessageBytes', async () => {
    const { client, ws } = await pair()
    client.send({ opcode: TEXT, payload: Buffer.alloc(1024, 97) })
    const [text] = await once(ws, 'message')
    assert.equal(text.length, 1024)
  })

  it('pings on the real clock by default', async () => {
    await h.close()
    h = await startServer({ pingIntervalMs: 5 })
    const { client, closing } = await pair()
    assert.equal((await client.nextFrame())?.opcode, PING)
    // an unanswered ping may drop the peer before its Close arrives, so only the ping is checked
    client.send({ opcode: CLOSE, payload: closePayload(1000) })
    await closing
  })

  it('keeps a peer that answers pings and drops one that does not', async () => {
    await h.close()
    const ticks: (() => void)[] = []
    // a manual ping clock: each tick is one interval, so the test needs no real time
    h = await startServer({
      pingIntervalMs: 30,
      pingTimer: (tick) => {
        ticks.push(tick)
        return () => {}
      },
    })
    const tick = () => {
      for (const t of ticks) t()
    }
    const { client: live, closing: liveClosing, ws: liveWs } = await pair()
    const { client: dead, closing: deadClosing } = await pair()
    tick()
    assert.equal((await live.nextFrame())?.opcode, PING)
    assert.equal((await dead.nextFrame())?.opcode, PING)
    const ponged = once(liveWs, 'pong')
    live.send({ opcode: PONG, payload: Buffer.alloc(0) })
    await ponged
    tick()
    assert.deepEqual(await deadClosing, [1006, ''])
    assert.equal((await live.nextFrame())?.opcode, PING)
    live.send({ opcode: CLOSE, payload: closePayload(1000) })
    assert.deepEqual(await liveClosing, [1000, ''])
  })
})

describe('interop with the WHATWG WebSocket client', () => {
  let h: Harness
  beforeEach(async () => {
    h = await startServer({ requireProtocol: true })
  })
  afterEach(() => h.close())

  it('negotiates jmap, exchanges messages and closes from the client', async () => {
    const client = new WebSocket(`ws://127.0.0.1:${h.port}/jmap/ws`, ['jmap'])
    const ws = await h.next()
    const closing = closed(ws)
    ws.on('message', (t) => ws.send(`echo:${t}`))
    await once(client, 'open')
    assert.equal(client.protocol, 'jmap')
    const big = 'ü'.repeat(40_000)
    client.send('{"using":[]}')
    client.send(big)
    const replies: string[] = []
    while (replies.length < 2) {
      const [ev] = (await once(client, 'message')) as [MessageEvent]
      replies.push(ev.data as string)
    }
    assert.deepEqual(replies, ['echo:{"using":[]}', `echo:${big}`])
    client.close(4001, 'done')
    const [ev] = (await once(client, 'close')) as [CloseEvent]
    assert.equal(ev.code, 4001)
    assert.equal(ev.wasClean, true)
    assert.deepEqual(await closing, [4001, 'done'])
  })

  it('closes cleanly from the server', async () => {
    const client = new WebSocket(`ws://127.0.0.1:${h.port}/jmap/ws`, 'jmap')
    const ws = await h.next()
    await once(client, 'open')
    ws.close(1001, 'shutdown')
    const [ev] = (await once(client, 'close')) as [CloseEvent]
    assert.equal(ev.code, 1001)
    assert.equal(ev.reason, 'shutdown')
    assert.equal(ev.wasClean, true)
  })

  it('is refused when it offers no supported subprotocol', async () => {
    const client = new WebSocket(`ws://127.0.0.1:${h.port}/jmap/ws`, ['chat'])
    const [ev] = (await once(client, 'close')) as [CloseEvent]
    assert.equal(ev.wasClean, false)
  })
})

describe('write back-pressure', () => {
  it('fails the connection when the peer leaves more than maxBufferedBytes unread', () => {
    // a socket whose peer never reads: no write ever completes
    const socket = new Duplex({ read() {}, write() {} })
    const ws = new WebSocketConnection(socket, 'jmap', Buffer.alloc(0), { maxBufferedBytes: 1000 })
    ws.send('x'.repeat(600))
    assert.equal(ws.closed, false)
    for (let i = 0; i < 5; i++) ws.send('x'.repeat(600))
    assert.equal(ws.closed, true)
    socket.destroy()
  })
})
