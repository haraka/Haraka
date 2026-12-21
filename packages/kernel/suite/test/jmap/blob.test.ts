import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { createLogger, textSink } from 'haraka/core'
import { DEFAULT_LIMITS, messageIndexer } from '@haraka/message-index'
import { createInProcessNotifier, createMemoryBlobStore, createMemoryDriver, createStoreService } from '#store'
import { type CoreLimits, createJmapServer, serveJmap, tokenAuthenticator } from '../../src/jmap/index.ts'
import { ALICE, BOB, type Harness, harness, type Json, message, only, track, USING } from './support.ts'

const A = ALICE.accountId

/** A JMAP server for alice with its own core limits. */
async function limited(limits: Partial<CoreLimits>, blobs = createMemoryBlobStore()) {
  const store = createStoreService({
    driver: createMemoryDriver(),
    blobs,
    notifier: createInProcessNotifier(),
    indexer: messageIndexer,
  })
  const jmap = createJmapServer({
    store,
    authenticate: tokenAuthenticator(new Map([['alice-token', ALICE]])),
    log: createLogger({ sinks: [textSink(() => {})] }, { scope: 'boot' }),
    limits,
  })
  const http = serveJmap(jmap)
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
  const auth = { authorization: 'Bearer alice-token' }
  return {
    upload: (body: RequestInit['body'], extra: RequestInit = {}) =>
      fetch(`${url}/jmap/upload/${A}/`, { method: 'POST', body, headers: auth, ...extra }),
    api: async (calls: unknown[][]) =>
      (
        (await (
          await fetch(`${url}/jmap/api`, {
            method: 'POST',
            headers: { ...auth, 'content-type': 'application/json' },
            body: JSON.stringify({ using: USING, methodCalls: calls }),
          })
        ).json()) as Json
      ).methodResponses,
    close: track(async () => {
      await jmap.close()
      const closed = new Promise((r) => http.close(r))
      http.closeAllConnections()
      await closed
      await store.close()
    }),
  }
}

describe('blobs over HTTP (RFC 8620 §6)', () => {
  let h: Harness
  before(async () => {
    h = await harness()
  })
  after(() => h.close())

  const upload = async (body: RequestInit['body'], type?: string) => {
    const res = await h.fetch(`/jmap/upload/${A}/`, {
      method: 'POST',
      body,
      ...(type ? { headers: { 'content-type': type } } : {}),
    })
    assert.equal(res.status, 201)
    return (await res.json()) as Json
  }

  it('uploads and downloads with the given type, name and accept', async () => {
    const up = await upload('hello upload', 'text/plain')
    assert.deepEqual(up, { accountId: A, blobId: up.blobId, type: 'text/plain', size: 12 })
    const res = await h.fetch(`/jmap/download/${A}/${up.blobId}/Gr%C3%BC%C3%9Fe%20(1).txt?accept=application/x-test`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'application/x-test')
    assert.equal(res.headers.get('content-length'), '12')
    assert.equal(
      res.headers.get('content-disposition'),
      `attachment; filename="Gr__e (1).txt"; filename*=UTF-8''Gr%C3%BC%C3%9Fe%20%281%29.txt`,
    )
    assert.equal(await res.text(), 'hello upload')
    const plain = await h.fetch(`/jmap/download/${A}/${up.blobId}/x`)
    assert.equal(plain.headers.get('content-type'), 'text/plain')
    const untyped = await h.fetch(`/jmap/upload/${A}`, { method: 'POST', body: new Uint8Array([1, 2]) })
    assert.equal(((await untyped.json()) as Json).type, 'application/octet-stream')
  })

  it('never serves blob bytes as a script or an active document of this origin', async () => {
    const up = await upload('alert(document.cookie)', 'text/javascript')
    for (const type of ['text/javascript', 'application/javascript;charset=utf-8', 'TEXT/ECMASCRIPT', 'text/jscript']) {
      const res = await h.fetch(`/jmap/download/${A}/${up.blobId}/x.js?accept=${encodeURIComponent(type)}`)
      assert.equal(res.headers.get('content-type'), 'application/octet-stream', type)
    }
    assert.equal(
      (await h.fetch(`/jmap/download/${A}/${up.blobId}/x`)).headers.get('content-type'),
      'application/octet-stream',
    )
    const page = await h.fetch(`/jmap/download/${A}/${up.blobId}/x.html?accept=text/html`)
    assert.equal(page.headers.get('content-type'), 'text/html')
    assert.equal(page.headers.get('content-security-policy'), "default-src 'none'; sandbox")
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff')
  })

  it('refuses wrong methods and other accounts', async () => {
    assert.equal((await h.fetch(`/jmap/upload/${A}/`)).status, 405)
    assert.equal((await h.fetch(`/jmap/upload/${BOB.accountId}/`, { method: 'POST', body: 'x' })).status, 404)
    const up = await upload('alice only')
    assert.equal((await h.fetch(`/jmap/download/${A}/${up.blobId}/x`, { token: 'bob-token' })).status, 404)
    assert.equal((await h.fetch(`/jmap/download/${BOB.accountId}/${up.blobId}/x`, { token: 'bob-token' })).status, 404)
    const [bob] = await h.call([['Blob/get', { accountId: BOB.accountId, ids: [up.blobId] }, 'g']], {
      token: 'bob-token',
    })
    assert.deepEqual(bob?.[1].notFound, [up.blobId])
    assert.equal((await h.fetch(`/jmap/download/${A}/no-such-blob/x`)).status, 404)
    assert.equal((await h.fetch(`/jmap/download/${A}`)).status, 404)
  })

  it('downloads emails and their parts, decoded', async () => {
    await h.deliver(
      [
        'From: a@example.org',
        'Subject: with attachment',
        'Content-Type: multipart/mixed; boundary=b',
        '',
        '--b',
        'Content-Type: text/plain',
        '',
        'body',
        '--b',
        'Content-Type: application/pdf; name=x.pdf',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('%PDF-1.7 bytes').toString('base64'),
        '--b--',
        '',
      ].join('\n'),
    )
    const id = only(await h.call([['Email/query', { accountId: A, filter: { subject: 'with attachment' } }, 'q']]))
      .ids[0]
    const e = only(
      await h.call([['Email/get', { accountId: A, ids: [id], properties: ['blobId', 'attachments', 'size'] }, 'g']]),
    ).list[0]
    const whole = await h.fetch(`/jmap/download/${A}/${e.blobId}/m.eml`)
    assert.equal(whole.headers.get('content-type'), 'message/rfc822')
    assert.equal((await whole.arrayBuffer()).byteLength, e.size)
    const part = await h.fetch(`/jmap/download/${A}/${e.attachments[0].blobId}/x.pdf`)
    assert.equal(part.headers.get('content-type'), 'application/pdf')
    assert.equal(await part.text(), '%PDF-1.7 bytes')
    assert.equal((await h.fetch(`/jmap/download/${A}/${e.blobId}:9/x`)).status, 404)
    assert.equal((await h.fetch(`/jmap/download/${A}/unknown:1/x`)).status, 404)
  })

  it('serves the kept fields of a part over the header limits, and the whole header in the email blob', async () => {
    const filler = Array.from({ length: DEFAULT_LIMITS.maxFields }, (_, i) => `X-N: ${i}`)
    await h.deliver(
      [
        'From: a@example.org',
        'Subject: long part header',
        'Content-Type: multipart/mixed; boundary=b',
        '',
        '--b',
        ...filler,
        'X-Part: dropped from the index',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'body',
        '--b--',
        '',
      ].join('\n'),
    )
    const id = only(await h.call([['Email/query', { accountId: A, filter: { subject: 'long part header' } }, 'q']]))
      .ids[0]
    const e = only(
      await h.call([
        [
          'Email/get',
          {
            accountId: A,
            ids: [id],
            properties: ['blobId', 'bodyStructure'],
            bodyProperties: ['partId', 'type', 'headers', 'header:X-Part', 'header:Content-Type', 'subParts'],
          },
          'g',
        ],
      ]),
    ).list[0]
    const part = e.bodyStructure.subParts[0]
    assert.equal(part.type, 'text/plain')
    // the structure field counts toward the per-part cap, ahead of the others
    assert.equal(part.headers.length, DEFAULT_LIMITS.maxFields)
    assert.equal(part.headers.at(-1).name, 'Content-Type')
    assert.equal(part['header:X-Part'], null)
    assert.equal(part['header:Content-Type'], ' text/plain; charset=utf-8')
    const whole = await (await h.fetch(`/jmap/download/${A}/${e.blobId}/m.eml`)).text()
    assert.match(whole, /\r\nX-Part: dropped from the index\r\n/)
  })

  it('forgets uploads after the upload lifetime', async () => {
    let clock = Date.now()
    const past = await harness({ now: () => clock })
    try {
      const res = await past.fetch(`/jmap/upload/${A}/`, { method: 'POST', body: 'old' })
      const { blobId } = (await res.json()) as Json
      clock += 2 * 86_400_000
      const r = only(await past.call([['Blob/get', { accountId: A, ids: [blobId], properties: ['size'] }, 'g']]))
      assert.deepEqual(r.notFound, [blobId])
    } finally {
      await past.close()
    }
  })

  it('enforces maxSizeUpload and maxConcurrentUpload', async () => {
    const s = await limited({ maxSizeUpload: 10, maxConcurrentUpload: 1 })
    try {
      const big = await s.upload('x'.repeat(11))
      assert.equal(big.status, 413)
      assert.equal(((await big.json()) as Json).limit, 'maxSizeUpload')
      assert.equal((await s.upload('x'.repeat(10))).status, 201)
      let release = () => {}
      const stalled = s.upload(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('a'))
            release = () => c.close()
          },
        }),
        { duplex: 'half' } as RequestInit,
      )
      let busy: Response | null = null
      for (let i = 0; i < 50 && busy?.status !== 400; i++) busy = await s.upload('b')
      assert.equal(busy?.status, 400)
      assert.equal(((await (busy as Response).json()) as Json).limit, 'maxConcurrentUpload')
      release()
      assert.equal((await stalled).status, 201)
      const [r] = await s.api([
        ['Blob/upload', { accountId: A, create: { big: { data: [{ 'data:asText': 'x'.repeat(11) }] } } }, 'u'],
      ])
      assert.equal(r[1].notCreated.big.type, 'tooLarge')
    } finally {
      await s.close()
    }
  })
})

/** A memory blob store that serves 1 KiB chunks on demand and counts the octets read from it. */
function countingBlobs() {
  const blobs = createMemoryBlobStore()
  const counter = { served: 0 }
  const get: typeof blobs.get = async (id, range, signal) => {
    const reader = (await blobs.get(id, range, signal)).getReader()
    let pending: Uint8Array = new Uint8Array(0)
    return new ReadableStream<Uint8Array>(
      {
        async pull(c) {
          if (!pending.length) {
            const { done, value } = await reader.read()
            if (done) return c.close()
            pending = value
          }
          const piece = pending.subarray(0, 1024)
          pending = pending.subarray(1024)
          counter.served += piece.length
          c.enqueue(piece)
        },
        cancel: (reason) => reader.cancel(reason),
      },
      { highWaterMark: 0 },
    )
  }
  return { blobs: { ...blobs, get }, counter }
}

describe('Blob/upload data sources read only their ranges (RFC 9404 §4.1)', () => {
  it('reads each source range, never the whole blob, and stops at maxSizeUpload before reading', async () => {
    const { blobs, counter } = countingBlobs()
    const l = await limited({ maxSizeUpload: 1000 }, blobs)
    try {
      const up = (await (await l.upload(new Uint8Array(1000).fill(97))).json()) as Json
      counter.served = 0
      const tail = Array.from({ length: 10 }, () => ({ blobId: up.blobId, offset: 990, length: 10 }))
      const [ok] = await l.api([['Blob/upload', { accountId: A, create: { t: { data: tail } } }, 'u']])
      assert.equal(ok?.[1].created.t.size, 100)
      assert.equal(counter.served, 100)
      counter.served = 0
      const big = Array.from({ length: 3 }, () => ({ blobId: up.blobId, length: 600 }))
      const [over] = await l.api([['Blob/upload', { accountId: A, create: { b: { data: big } } }, 'u']])
      assert.equal(over?.[1].notCreated.b.type, 'tooLarge')
      assert.equal(counter.served, 600)
    } finally {
      await l.close()
    }
  })
  it('counts maxSizeUpload across every create of the request, refusing the rest before reading', async () => {
    const { blobs, counter } = countingBlobs()
    const l = await limited({ maxSizeUpload: 1000 }, blobs)
    try {
      const up = (await (await l.upload(new Uint8Array(600).fill(97))).json()) as Json
      counter.served = 0
      const create = Object.fromEntries(['a', 'b', 'c'].map((k) => [k, { data: [{ blobId: up.blobId }] }]))
      const [r] = await l.api([['Blob/upload', { accountId: A, create }, 'u']])
      assert.deepEqual(Object.keys(r?.[1].created), ['a'])
      assert.deepEqual(
        Object.values(r?.[1].notCreated).map((e) => (e as Json).type),
        ['tooLarge', 'tooLarge'],
      )
      assert.equal(counter.served, 600)
      counter.served = 0
      // the budget is the request's: further calls in the same request do not start a fresh one
      const call = (id: string) => [
        'Blob/upload',
        { accountId: A, create: { [id]: { data: [{ blobId: up.blobId }] } } },
        id,
      ]
      const [first, second] = await l.api([call('x'), call('y')])
      assert.ok(first?.[1].created.x)
      assert.equal(second?.[1].notCreated.y.type, 'tooLarge')
      assert.equal(counter.served, 600)
    } finally {
      await l.close()
    }
  })

  it('decodes a message part once for all the sources that take ranges of it, within maxSizeUpload', async () => {
    const { blobs, counter } = countingBlobs()
    const l = await limited({ maxSizeUpload: 30_000 }, blobs)
    try {
      const body = 'x'.repeat(20_000)
      const [boxes] = await l.api([['Mailbox/query', { accountId: A, filter: { role: 'inbox' } }, 'm']])
      const partOf = async (subject: string) => {
        const raw = (await (await l.upload(message({ subject, body }))).json()) as Json
        const [imp] = await l.api([
          [
            'Email/import',
            { accountId: A, emails: { e: { blobId: raw.blobId, mailboxIds: { [boxes?.[1].ids[0]]: true } } } },
            'i',
          ],
        ])
        const [got] = await l.api([
          ['Email/get', { accountId: A, ids: [imp?.[1].created.e.id], properties: ['blobId'] }, 'g'],
        ])
        return `${got?.[1].list[0].blobId}:1`
      }
      const first = await partOf('first')
      const second = await partOf('second')
      counter.served = 0
      const data = Array.from({ length: 20 }, (_, i) => ({ blobId: first, offset: 19_990 - i, length: 1 }))
      const [r] = await l.api([
        [
          'Blob/upload',
          { accountId: A, create: { p: { data }, q: { data: [{ blobId: second, offset: 0, length: 1 }] } } },
          'u',
        ],
      ])
      assert.equal(r?.[1].created.p.size, 20)
      // the part's octets are read once, not once per source
      assert.ok(counter.served < 2 * body.length, `served ${counter.served}`)
      counter.served = 0
      const again = (id: string) => ['Blob/upload', { accountId: A, create: { [id]: { data: data.slice(0, 1) } } }, id]
      const calls = await l.api([again('r1'), again('r2'), again('r3')])
      assert.deepEqual(
        calls.map((c: Json) => Object.keys(c[1].created ?? {})),
        [['r1'], ['r2'], ['r3']],
      )
      // and once per request, not once per Blob/upload call
      assert.ok(counter.served < 2 * body.length, `served ${counter.served}`)
      // decoding the second part too would pass maxSizeUpload
      assert.equal(r?.[1].notCreated.q.type, 'tooLarge')
    } finally {
      await l.close()
    }
  })
})

describe('body values read only what maxBodyValueBytes keeps (RFC 8621 §4.2)', () => {
  it('reads a bounded prefix of the part, not the whole body', async () => {
    const { blobs, counter } = countingBlobs()
    const l = await limited({}, blobs)
    try {
      const raw = message({ subject: 'long', body: 'x'.repeat(50_000) })
      const up = (await (await l.upload(raw, { headers: { authorization: 'Bearer alice-token' } })).json()) as Json
      const [boxes] = await l.api([['Mailbox/query', { accountId: A, filter: { role: 'inbox' } }, 'm']])
      const inbox = boxes?.[1].ids[0]
      const [imp] = await l.api([
        ['Email/import', { accountId: A, emails: { e: { blobId: up.blobId, mailboxIds: { [inbox]: true } } } }, 'i'],
      ])
      counter.served = 0
      const [got] = await l.api([
        [
          'Email/get',
          {
            accountId: A,
            ids: [imp?.[1].created.e.id],
            properties: ['bodyValues'],
            fetchTextBodyValues: true,
            maxBodyValueBytes: 10,
          },
          'g',
        ],
      ])
      const [value] = Object.values(got?.[1].list[0].bodyValues) as Json[]
      assert.deepEqual(value, { value: 'xxxxxxxxxx', isEncodingProblem: false, isTruncated: true })
      assert.ok(counter.served < 5000, `served ${counter.served}`)
    } finally {
      await l.close()
    }
  })
})

describe('Blob/upload, Blob/get, Blob/lookup (RFC 9404)', () => {
  let h: Harness
  before(async () => {
    h = await harness()
  })
  after(() => h.close())

  it('concatenates data sources and ranges of other blobs (RFC 9404 §4.1.2)', async () => {
    const [s4, cat, g4]: Json = await h.call([
      [
        'Blob/upload',
        {
          accountId: A,
          create: { b4: { data: [{ 'data:asText': 'The quick brown fox jumped over the lazy dog.' }] } },
        },
        'S4',
      ],
      [
        'Blob/upload',
        {
          accountId: A,
          create: {
            cat: {
              data: [
                { 'data:asText': 'How' },
                { blobId: '#b4', length: 7, offset: 3 },
                { 'data:asText': 'was t' },
                { blobId: '#b4', length: 1, offset: 1 },
                { 'data:asBase64': 'YXQ/' },
                { blobId: '#b4', offset: 45, length: 0 },
              ],
              type: 'text/plain',
            },
          },
        },
        'CAT',
      ],
      ['Blob/get', { accountId: A, properties: ['data:asText', 'size'], ids: ['#cat'] }, 'G4'],
    ])
    assert.deepEqual(s4?.[1].created.b4.size, 45)
    assert.equal(s4?.[1].created.b4.type, 'application/octet-stream')
    assert.deepEqual(cat?.[1].created.cat.type, 'text/plain')
    assert.deepEqual(g4?.[1].list, [{ id: cat?.[1].created.cat.id, 'data:asText': 'How quick was that?', size: 19 }])
  })

  it('takes a range of a message part as a data source', async () => {
    await h.deliver(message({ subject: 'part source', body: 'Hi Alice, how are you?' }))
    const id = only(await h.call([['Email/query', { accountId: A, filter: { subject: 'part source' } }, 'q']])).ids[0]
    const e = only(await h.call([['Email/get', { accountId: A, ids: [id], properties: ['blobId'] }, 'g']])).list[0]
    const [up, got] = await h.call([
      [
        'Blob/upload',
        { accountId: A, create: { p: { data: [{ blobId: `${e.blobId}:1`, offset: 3, length: 5 }] } } },
        'u',
      ],
      ['Blob/get', { accountId: A, ids: ['#p'], properties: ['data:asText'] }, 'g'],
    ])
    assert.equal(up?.[1].created.p.size, 5)
    assert.equal(got?.[1].list[0]['data:asText'], 'Alice')
  })

  it('refuses invalid data sources', async () => {
    const base = only(
      await h.call([
        ['Blob/upload', { accountId: A, create: { b: { data: [{ 'data:asText': 'twelve bytes' }] } } }, 'u'],
      ]),
    ).created.b.id
    const bad: [unknown, string][] = [
      [5, 'invalidProperties'],
      [{ data: 'x' }, 'invalidProperties'],
      [{ data: [5] }, 'invalidProperties'],
      [{ data: [{}] }, 'invalidProperties'],
      [{ data: [{ 'data:asText': 'a', 'data:asBase64': 'YQ==' }] }, 'invalidProperties'],
      [{ data: [{ 'data:asText': 'lone \ud800 surrogate' }] }, 'invalidProperties'],
      [{ data: [{ 'data:asText': 5 }] }, 'invalidProperties'],
      [{ data: [{ 'data:asBase64': 'not base64!' }] }, 'invalidProperties'],
      [{ data: [{ 'data:asBase64': 'YWJjZ' }] }, 'invalidProperties'],
      [{ data: [{ blobId: 5 }] }, 'invalidProperties'],
      [{ data: [{ blobId: base, offset: -1 }] }, 'invalidProperties'],
      [{ data: [{ blobId: base, length: '3' }] }, 'invalidProperties'],
      [{ data: [{ blobId: base, offset: 13 }] }, 'invalidProperties'],
      [{ data: [{ blobId: base, offset: 10, length: 3 }] }, 'invalidProperties'],
      [{ data: [{ blobId: '#nope' }] }, 'blobNotFound'],
      [{ data: [{ blobId: 'no-such-blob' }] }, 'blobNotFound'],
    ]
    const create = Object.fromEntries(bad.map(([o], i) => [`c${i}`, o]))
    const r = only(await h.call([['Blob/upload', { accountId: A, create }, 'u']]))
    assert.equal(r.created, null)
    for (const [i, [, type]] of bad.entries()) assert.equal(r.notCreated[`c${i}`].type, type, JSON.stringify(bad[i]))
    assert.deepEqual(r.notCreated[`c${bad.length - 1}`].notFound, ['no-such-blob'])
    const [e] = await h.call([['Blob/upload', { accountId: A, create: [] }, 'u']])
    assert.deepEqual([e?.[0], e?.[1].type], ['error', 'invalidArguments'])
    const ok = only(
      await h.call([
        [
          'Blob/upload',
          {
            accountId: A,
            create: { n: { data: [{ blobId: base, offset: null, length: null }, { 'data:asBase64': 'YQ' }] } },
          },
          'u',
        ],
      ]),
    )
    assert.equal(ok.created.n.size, 13)
  })

  it('returns data, ranges, encoding problems and digests (RFC 9404 §4.2)', async () => {
    const res: Json = await h.call([
      [
        'Blob/upload',
        {
          accountId: A,
          create: {
            b1: { data: [{ 'data:asBase64': 'VGhlIHF1aWNrIGJyb3duIGZveCBqdW1wZWQgb3ZlciB0aGUggYEgZG9nLg==' }] },
            b2: { data: [{ 'data:asText': 'hello world' }], type: 'text/plain' },
            fox: { data: [{ 'data:asText': 'The quick brown fox jumped over the lazy dog.' }] },
            bom: { data: [{ 'data:asBase64': '77u/eA==' }] },
          },
        },
        'S1',
      ],
      ['Blob/get', { accountId: A, ids: ['#b1', '#b2'] }, 'G1'],
      ['Blob/get', { accountId: A, ids: ['#b1', '#b2'], properties: ['data:asText', 'size'] }, 'G2'],
      ['Blob/get', { accountId: A, ids: ['#b1', '#b2'], properties: ['data:asBase64', 'size'] }, 'G3'],
      ['Blob/get', { accountId: A, ids: ['#b1', '#b2'], offset: 0, length: 5 }, 'G4'],
      ['Blob/get', { accountId: A, ids: ['#b1', '#b2'], offset: 20, length: 100 }, 'G5'],
      [
        'Blob/get',
        { accountId: A, ids: ['#fox', 'not-a-blob', '#nope'], properties: ['data:asText', 'digest:sha', 'size'] },
        'R1',
      ],
      [
        'Blob/get',
        {
          accountId: A,
          ids: ['#fox'],
          properties: ['data:asText', 'digest:sha', 'digest:sha-256', 'size'],
          offset: 4,
          length: 9,
        },
        'R2',
      ],
      ['Blob/get', { accountId: A, ids: ['#b2'], offset: 99, properties: ['data'] }, 'R3'],
      ['Blob/get', { accountId: A, ids: ['#bom'], properties: ['data'] }, 'R4'],
    ])
    const ids = res[0]?.[1].created
    const list = (i: number) =>
      res[i]?.[1].list.map(({ id, ...rest }: Json) => [id === ids.b1.id ? 'b1' : id === ids.b2.id ? 'b2' : id, rest])
    const b1 = 'VGhlIHF1aWNrIGJyb3duIGZveCBqdW1wZWQgb3ZlciB0aGUggYEgZG9nLg=='
    assert.deepEqual(list(1), [
      ['b1', { isEncodingProblem: true, 'data:asBase64': b1, size: 43 }],
      ['b2', { 'data:asText': 'hello world', size: 11 }],
    ])
    assert.deepEqual(list(2), [
      ['b1', { isEncodingProblem: true, 'data:asText': null, size: 43 }],
      ['b2', { 'data:asText': 'hello world', size: 11 }],
    ])
    assert.deepEqual(list(3), [
      ['b1', { 'data:asBase64': b1, size: 43 }],
      ['b2', { 'data:asBase64': 'aGVsbG8gd29ybGQ=', size: 11 }],
    ])
    assert.deepEqual(list(4), [
      ['b1', { 'data:asText': 'The q', size: 43 }],
      ['b2', { 'data:asText': 'hello', size: 11 }],
    ])
    assert.deepEqual(list(5), [
      [
        'b1',
        { isTruncated: true, isEncodingProblem: true, 'data:asBase64': 'anVtcGVkIG92ZXIgdGhlIIGBIGRvZy4=', size: 43 },
      ],
      ['b2', { isTruncated: true, 'data:asText': '', size: 11 }],
    ])
    assert.deepEqual(res[6]?.[1].list[0], {
      id: ids.fox.id,
      'data:asText': 'The quick brown fox jumped over the lazy dog.',
      'digest:sha': 'wIVPufsDxBzOOALLDSIFKebu+U4=',
      size: 45,
    })
    assert.deepEqual(res[6]?.[1].notFound, ['not-a-blob', '#nope'])
    assert.deepEqual(res[7]?.[1].list[0], {
      id: ids.fox.id,
      'data:asText': 'quick bro',
      'digest:sha': 'QiRAPtfyX8K6tm1iOAtZ87Xj3Ww=',
      'digest:sha-256': 'gdg9INW7lwHK6OQ9u0dwDz2ZY/gubi0En0xlFpKt0OA=',
      size: 45,
    })
    assert.deepEqual(res[8]?.[1].list[0], { id: ids.b2.id, 'data:asText': '', isTruncated: true })
    assert.deepEqual(res[9]?.[1].list[0], { id: ids.bom.id, 'data:asText': '\ufeffx' })
  })

  it('refuses bad Blob/get arguments', async () => {
    const calls: [Json, string][] = [
      [{ accountId: A }, 'invalidArguments'],
      [{ accountId: A, ids: ['x'], properties: ['nope'] }, 'invalidArguments'],
      [{ accountId: A, ids: ['x'], properties: ['digest:md5'] }, 'invalidArguments'],
      [{ accountId: A, ids: ['x'], offset: -1 }, 'invalidArguments'],
      [{ accountId: A, ids: Array.from({ length: 501 }, (_, i) => `b${i}`) }, 'requestTooLarge'],
    ]
    for (const [args, type] of calls) {
      const [r] = await h.call([['Blob/get', args, 'g']])
      assert.deepEqual([r?.[0], r?.[1].type], ['error', type], JSON.stringify(args).slice(0, 80))
    }
  })

  it('looks blobs up in emails, threads and mailboxes (RFC 9404 §4.3)', async () => {
    await h.deliver(message({ subject: 'look me up' }))
    const id = only(await h.call([['Email/query', { accountId: A, filter: { subject: 'look me up' } }, 'q']])).ids[0]
    const e = only(
      await h.call([['Email/get', { accountId: A, ids: [id], properties: ['blobId', 'threadId', 'mailboxIds'] }, 'g']]),
    ).list[0]
    const up = only(
      await h.call([['Blob/upload', { accountId: A, create: { u: { data: [{ 'data:asText': 'loose' }] } } }, 'u']]),
    ).created.u.id
    const r = only(
      await h.call([
        [
          'Blob/lookup',
          {
            accountId: A,
            typeNames: ['Mailbox', 'Thread', 'Email'],
            ids: [e.blobId, `${e.blobId}:1`, `${e.blobId}:9`, up, 'not-a-blob', '#nope'],
          },
          'l',
        ],
      ]),
    )
    const matched = { Mailbox: Object.keys(e.mailboxIds), Thread: [e.threadId], Email: [id] }
    assert.deepEqual(r.list, [
      { id: e.blobId, matchedIds: matched },
      { id: `${e.blobId}:1`, matchedIds: matched },
      { id: up, matchedIds: { Mailbox: [], Thread: [], Email: [] } },
    ])
    assert.deepEqual(r.notFound, [`${e.blobId}:9`, 'not-a-blob', '#nope'])
    const [unknown] = await h.call([['Blob/lookup', { accountId: A, typeNames: ['Foo'], ids: [] }, 'l']])
    assert.deepEqual([unknown?.[0], unknown?.[1].type], ['error', 'unknownDataType'])
    const [noMail] = await h.call([['Blob/lookup', { accountId: A, typeNames: ['Email'], ids: [] }, 'l']], {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:blob'],
    })
    assert.deepEqual([noMail?.[0], noMail?.[1].type], ['error', 'unknownDataType'])
    const none = only(await h.call([['Blob/lookup', { accountId: A }, 'l']]))
    assert.deepEqual([none.list, none.notFound], [[], []])
  })

  it('answers a repeated blob id and type name once', async () => {
    await h.deliver(message({ subject: 'repeated lookup' }))
    const id = only(await h.call([['Email/query', { accountId: A, filter: { subject: 'repeated lookup' } }, 'q']]))
      .ids[0]
    const e = only(await h.call([['Email/get', { accountId: A, ids: [id], properties: ['blobId'] }, 'g']])).list[0]
    const r = only(
      await h.call([
        ['Blob/lookup', { accountId: A, typeNames: Array(200_000).fill('Email'), ids: Array(500).fill(e.blobId) }, 'l'],
      ]),
    )
    assert.deepEqual(r.list, [{ id: e.blobId, matchedIds: { Email: [id] } }])
  })

  it('finds every email of one blob, and none once they are gone', async () => {
    const blobId = only(
      await h.call([
        [
          'Blob/upload',
          { accountId: A, create: { m: { data: [{ 'data:asText': message({ subject: 'twice' }) }] } } },
          'u',
        ],
      ]),
    ).created.m.id
    const inbox = only(await h.call([['Mailbox/query', { accountId: A, filter: { role: 'inbox' } }, 'm']])).ids[0]
    const imported = only(
      await h.call([
        [
          'Email/import',
          {
            accountId: A,
            emails: Object.fromEntries(['a', 'b'].map((k) => [k, { blobId, mailboxIds: { [inbox]: true } }])),
          },
          'i',
        ],
      ]),
    ).created
    const lookup = async () =>
      only(await h.call([['Blob/lookup', { accountId: A, typeNames: ['Email'], ids: [blobId] }, 'l']]))
    const ids = [imported.a.id, imported.b.id]
    assert.deepEqual((await lookup()).list[0].matchedIds.Email.toSorted(), ids.toSorted())
    await h.call([['Email/set', { accountId: A, destroy: [ids[0]] }, 'd']])
    assert.deepEqual((await lookup()).list[0].matchedIds.Email, [ids[1]])
    await h.call([['Email/set', { accountId: A, destroy: [ids[1]] }, 'd']])
    // still an upload of this account, so found, but no email holds it
    assert.deepEqual((await lookup()).list, [{ id: blobId, matchedIds: { Email: [] } }])
  })
})
