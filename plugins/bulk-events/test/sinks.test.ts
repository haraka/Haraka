import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { createS3Client } from '@haraka/blob-s3'
import type { DeliveryEvent, EventBatch } from '@haraka/core'
import { addressList } from '@haraka/core/public-net'
import { eventId, fileSink, s3Sink, webhookSignature, webhookSink } from '../src/index.ts'
import { tempDir } from './support/index.ts'

const event = (n: number): DeliveryEvent => ({
  v: 1,
  id: eventId('delivered', 'Q1', 1, `r${n}@example.net`),
  time: '2026-12-08T12:00:00.000Z',
  type: 'delivered',
  queueId: 'Q1',
  messageId: null,
  traceId: 't',
  tenant: null,
  sender: 'a@example.org',
  recipient: `r${n}@example.net`,
  attempt: 1,
  destination: { domain: 'example.net', class: 'remote', mx: 'mx', ip: null, site: null },
  source: null,
  lane: null,
  campaign: null,
  pool: null,
  reply: { code: 250, enhanced: '2.0.0', text: 'ok' },
})
const batch = (...ns: number[]): EventBatch => {
  const events = ns.map(event)
  return { events, ndjson: events.map((e) => `${JSON.stringify(e)}\n`).join('') }
}

interface Received {
  readonly method: string
  readonly url: string
  readonly headers: http.IncomingHttpHeaders
  readonly raw: Buffer
  readonly body: string
}

/** An HTTP receiver on loopback answering `status()` (and `answer`) and keeping every request. */
async function receiver(status: () => number = () => 200, location?: string, answer = '') {
  const got: Received[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks)
      got.push({
        method: req.method as string,
        url: req.url as string,
        headers: req.headers,
        raw,
        body: raw.toString(),
      })
      res.writeHead(status(), location ? { location } : {}).end(answer)
    })
  })
  const sockets = new Set<string>()
  server.on('request', (req) => sockets.add(`${req.socket.remotePort}`))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    got,
    port,
    /** Client ports the requests came from: one per connection. */
    sockets,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

describe('webhook sink', () => {
  let r: Awaited<ReturnType<typeof receiver>>
  let status = 200
  before(async () => {
    r = await receiver(() => status)
  })
  after(() => r.close())
  const loopback = addressList(['127.0.0.0/8'])

  it('POSTs NDJSON with the event count and an HMAC signature over the time and body', async () => {
    status = 204
    const sink = webhookSink({
      name: 'webhook',
      url: `http://127.0.0.1:${r.port}/hook`,
      secret: 's3cret',
      timeoutMs: 5000,
      allow: loopback,
      now: () => 1_765_195_200_000,
    })
    const b = batch(1, 2)
    await sink.send(b, new AbortController().signal)
    const req = r.got.at(-1) as Received
    assert.deepEqual(
      [req.method, req.url, req.headers['content-type'], req.headers['x-haraka-event-count'], req.body],
      ['POST', '/hook', 'application/x-ndjson', '2', b.ndjson],
    )
    assert.equal(req.headers['x-haraka-signature'], webhookSignature('s3cret', 1_765_195_200, b.ndjson))
    assert.match(req.headers['x-haraka-signature'] as string, /^t=1765195200,v1=[0-9a-f]{64}$/)
  })

  it('gzip: sends the body gzipped with Content-Encoding, signed over the NDJSON', async () => {
    status = 200
    const sink = webhookSink({
      name: 'webhook',
      url: `http://127.0.0.1:${r.port}/hook`,
      secret: 's3cret',
      timeoutMs: 5000,
      allow: loopback,
      gzip: true,
      now: () => 1_765_195_200_000,
    })
    const b = batch(1, 2, 3)
    await sink.send(b, new AbortController().signal)
    const req = r.got.at(-1) as Received
    assert.equal(req.headers['content-encoding'], 'gzip')
    assert.equal(gunzipSync(req.raw).toString(), b.ndjson)
    assert.equal(req.headers['x-haraka-signature'], webhookSignature('s3cret', 1_765_195_200, b.ndjson))
  })

  it('sends no signature without a secret, and fails on a non-2xx answer', async () => {
    status = 503
    const sink = webhookSink({
      name: 'webhook',
      url: `http://127.0.0.1:${r.port}/`,
      secret: null,
      timeoutMs: 5000,
      allow: loopback,
    })
    await assert.rejects(sink.send(batch(1), new AbortController().signal), /webhook webhook answered 503/)
    assert.equal(r.got.at(-1)?.headers['x-haraka-signature'], undefined)
  })

  it('SSRF guard: a loopback, private or link-local target is refused before any request', async () => {
    const before = r.got.length
    for (const url of [
      `http://127.0.0.1:${r.port}/`,
      `http://localhost:${r.port}/`,
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/',
      'http://[::1]/',
    ]) {
      const sink = webhookSink({ name: 'webhook', url, secret: null, timeoutMs: 5000, gzip: true })
      await assert.rejects(sink.send(batch(1), new AbortController().signal), { code: 'NON_PUBLIC_ADDRESS' }, url)
    }
    assert.equal(r.got.length, before)
  })

  it('sends batch after batch over one kept-alive connection', async () => {
    const keep = await receiver(() => 200)
    try {
      const sink = webhookSink({
        name: 'webhook',
        url: `http://127.0.0.1:${keep.port}/`,
        secret: null,
        timeoutMs: 5000,
        allow: loopback,
      })
      for (const n of [1, 2, 3]) await sink.send(batch(n), new AbortController().signal)
      await sink.close?.()
      assert.deepEqual([keep.got.length, keep.sockets.size], [3, 1])
    } finally {
      await keep.close()
    }
  })

  it('reads a short answer to its end and drops a long one with its connection', async () => {
    for (const [answer, sockets] of [
      ['ok', 1],
      ['x'.repeat(1024 * 1024), 2],
    ] as const) {
      const keep = await receiver(() => 200, undefined, answer)
      try {
        const sink = webhookSink({
          name: 'webhook',
          url: `http://127.0.0.1:${keep.port}/`,
          secret: null,
          timeoutMs: 5000,
          allow: loopback,
        })
        for (const n of [1, 2]) await sink.send(batch(n), new AbortController().signal)
        await sink.close?.()
        assert.deepEqual([keep.got.length, keep.sockets.size], [2, sockets])
      } finally {
        await keep.close()
      }
    }
  })

  it('SSRF guard: a kept-alive connection is opened only to an allowed address', async () => {
    const keep = await receiver(() => 200)
    try {
      const sink = webhookSink({
        name: 'webhook',
        url: `http://localhost:${keep.port}/`,
        secret: null,
        timeoutMs: 5000,
      })
      for (const n of [1, 2])
        await assert.rejects(sink.send(batch(n), new AbortController().signal), { code: 'NON_PUBLIC_ADDRESS' })
      await sink.close?.()
      assert.equal(keep.got.length, 0)
    } finally {
      await keep.close()
    }
  })

  it('SSRF guard: a redirect is not followed and fails the batch', async () => {
    const redirect = await receiver(() => 307, 'http://169.254.169.254/')
    try {
      const sink = webhookSink({
        name: 'webhook',
        url: `http://127.0.0.1:${redirect.port}/`,
        secret: null,
        timeoutMs: 5000,
        allow: loopback,
      })
      await assert.rejects(sink.send(batch(1), new AbortController().signal), /answered 307/)
      assert.equal(redirect.got.length, 1)
    } finally {
      await redirect.close()
    }
  })
})

describe('s3 sink', () => {
  const client = (port: number) =>
    createS3Client({
      endpoint: `http://127.0.0.1:${port}`,
      bucket: 'ev',
      accessKeyId: 'k',
      secretAccessKey: 's',
      forcePathStyle: true,
    })

  it('PUTs one gzipped NDJSON object per batch under a key made from the batch, so a re-send overwrites it', async () => {
    const r = await receiver()
    try {
      const sink = s3Sink({ name: 's3', client: client(r.port), prefix: 'events/', gzip: true })
      const b = batch(1, 2, 3)
      await sink.send(b, new AbortController().signal)
      await sink.send(b, new AbortController().signal)
      await sink.send({ events: [], ndjson: '' }, new AbortController().signal)
      assert.equal(r.got.length, 2)
      assert.equal(r.got[0]?.url, r.got[1]?.url)
      const req = r.got[0] as Received
      assert.equal(req.url, `/ev/events/2026/12/08/${b.events[0]?.id}-3.ndjson.gz`)
      assert.deepEqual(
        [req.method, req.headers['content-type'], req.headers['content-encoding']],
        ['PUT', 'application/x-ndjson', 'gzip'],
      )
      assert.equal(gunzipSync(req.raw).toString(), b.ndjson)
    } finally {
      await r.close()
    }
  })

  it('without gzip, PUTs the NDJSON as it is', async () => {
    const r = await receiver()
    try {
      const sink = s3Sink({ name: 's3', client: client(r.port), prefix: 'events/', gzip: false })
      const b = batch(1)
      await sink.send(b, new AbortController().signal)
      const req = r.got[0] as Received
      assert.equal(req.url, `/ev/events/2026/12/08/${b.events[0]?.id}-1.ndjson`)
      assert.deepEqual([req.headers['content-encoding'], req.body], [undefined, b.ndjson])
    } finally {
      await r.close()
    }
  })
})

describe('file sink', () => {
  it('appends batches and rotates at rotateBytes', async () => {
    const t = await tempDir()
    try {
      const file = path.join(t.dir, 'log', 'events.ndjson')
      const one = batch(1).ndjson.length
      const sink = fileSink({ name: 'file', path: file, rotateBytes: one * 2, now: () => 42 })
      await sink.send(batch(1), new AbortController().signal)
      await sink.send(batch(2), new AbortController().signal)
      await sink.send(batch(3), new AbortController().signal)
      await sink.close?.()
      assert.equal(await fsp.readFile(`${file}.42`, 'utf8'), batch(1, 2).ndjson)
      assert.equal(await fsp.readFile(file, 'utf8'), batch(3).ndjson)
      const never = fileSink({ name: 'file', path: file, rotateBytes: 0 })
      await never.send(batch(4), new AbortController().signal)
      await never.close?.()
      await never.close?.()
      assert.equal(await fsp.readFile(file, 'utf8'), batch(3, 4).ndjson)
    } finally {
      await t.remove()
    }
  })

  it('gzip: a rotated file is compressed to <path>.<epoch ms>.gz', async () => {
    const t = await tempDir()
    try {
      const file = path.join(t.dir, 'events.ndjson')
      const one = batch(1).ndjson.length
      const sink = fileSink({ name: 'file', path: file, rotateBytes: one * 2, gzip: true, now: () => 42 })
      for (const n of [1, 2, 3]) await sink.send(batch(n), new AbortController().signal)
      await sink.close?.()
      assert.deepEqual((await fsp.readdir(t.dir)).sort(), ['events.ndjson', 'events.ndjson.42.gz'])
      assert.equal(gunzipSync(await fsp.readFile(`${file}.42.gz`)).toString(), batch(1, 2).ndjson)
      assert.equal(await fsp.readFile(file, 'utf8'), batch(3).ndjson)
    } finally {
      await t.remove()
    }
  })
})
