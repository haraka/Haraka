import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { bounded, closedPort } from '@haraka/testing'
import {
  capabilitiesFor,
  expandTemplate,
  JmapClient,
  JmapError,
  setResponseError,
} from '../../src/webmail/jmap/client.ts'
import type { GetResponse, Mailbox, QueryResponse, StateChange } from '../../src/webmail/jmap/types.ts'
import { type Fixture, fixture } from './support/fixture.ts'

describe('JmapClient against the fake server', () => {
  let f: Fixture
  before(async () => {
    f = await fixture(30, { maxCallsInRequest: 3 })
  })
  after(() => f.close())

  test('session: urls resolved, templates kept, primary mail account', () => {
    assert.match(f.client.session.downloadUrl, /\{blobId\}/)
    assert.equal(f.client.accountId, f.fake.account().id)
    assert.equal(f.client.hasCapability('urn:ietf:params:jmap:mail'), true)
    assert.equal(f.client.core.maxCallsInRequest, 3)
  })

  test('calls in one tick share requests, split by maxCallsInRequest, each resolving its own result', async () => {
    const results = await Promise.all([1, 2, 3, 4, 5].map((n) => f.client.call<{ n: number }>('Core/echo', { n })))
    assert.deepEqual(
      results.map((r) => r.n),
      [1, 2, 3, 4, 5],
    )
  })

  test('a batch with a back-reference', async () => {
    const b = f.client.batch()
    const q = b.call<QueryResponse>('Email/query', { filter: { hasAttachment: true }, limit: 2 })
    const g = b.call<GetResponse<{ id: string; subject: string }>>('Email/get', {
      '#ids': q.ref('/ids'),
      properties: ['subject'],
    })
    await b.send()
    const ids = (await q.result).ids
    const got = await g.result
    assert.equal(ids.length, 2)
    assert.deepEqual(
      got.list.map((e) => e.id),
      ids,
    )
  })

  test('a method error rejects only that call', async () => {
    const ok = f.client.call<GetResponse<Mailbox>>('Mailbox/get', {})
    const bad = f.client.call('Nope/get', {})
    assert.ok((await ok).list.length >= 6)
    await assert.rejects(
      bad,
      (e: unknown) => e instanceof JmapError && e.type === 'unknownMethod' && e.method === 'Nope/get',
    )
  })

  test('a request-level problem rejects every call with its type', async () => {
    f.fake.failNext = 1
    await assert.rejects(
      f.client.call('Core/echo', {}),
      (e: unknown) => e instanceof JmapError && e.type === 'serverFail' && e.status === 500,
    )
  })

  test('upload then download round trip', async () => {
    const up = await f.client.upload(new Blob(['hello attachment'], { type: 'text/plain' }))
    assert.equal(up.size, 16)
    const blob = await f.client.download(up.blobId, 'a b.txt', 'text/plain')
    assert.equal(await blob.text(), 'hello attachment')
    assert.match(f.client.downloadUrl(up.blobId, 'a b.txt', 'text/plain'), /a%20b\.txt\?type=text%2Fplain$/)
  })

  test('a downloaded blob never carries a type that renders as a page or runs as a script', async () => {
    const up = await f.client.upload(new Blob(['<script>alert(1)</script>'], { type: 'text/html' }))
    for (const type of ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'text/xml', 'text/javascript', '']) {
      const blob = await f.client.download(up.blobId, 'x', type)
      assert.equal(blob.type, 'application/octet-stream', type)
      assert.match(f.client.downloadUrl(up.blobId, 'x', type), /type=application%2Foctet-stream$/)
    }
    for (const type of ['image/png', 'application/pdf', 'text/plain'])
      assert.equal((await f.client.download(up.blobId, 'x', `${type}; name=x`)).type, type)
  })

  test('push delivers a StateChange after a change and stops on abort', async () => {
    const ac = new AbortController()
    const seen: StateChange[] = []
    let opened!: () => void
    const open = new Promise<void>((r) => {
      opened = r
    })
    const done = f.client.push(
      (c) => {
        seen.push(c)
        ac.abort()
      },
      ac.signal,
      { onOpen: () => opened(), types: ['Email', 'Mailbox'] },
    )
    await bounded(open, 'the event source to open')
    f.fake.deliver('alice@example.com', {
      keywords: {},
      receivedAt: new Date().toISOString(),
      sentAt: new Date().toISOString(),
      messageId: ['push@x'],
      inReplyTo: null,
      references: null,
      from: [{ name: 'X', email: 'x@example.net' }],
      to: [{ name: null, email: 'alice@example.com' }],
      cc: [],
      bcc: [],
      replyTo: null,
      subject: 'pushed',
      text: 'hi',
      html: null,
      attachments: [],
    })
    await bounded(done, 'the pushed state change')
    assert.equal(seen.length, 1)
    assert.ok('Email' in (seen[0]?.changed[f.client.accountId] ?? {}))
  })

  test('push reconnects after the stream ends', async () => {
    const ac = new AbortController()
    let opens = 0
    await f.client.push(() => {}, ac.signal, {
      backoffMs: 5,
      onOpen: () => {
        opens += 1
        if (opens === 2) ac.abort()
        else f.fake.close()
      },
    })
    assert.equal(opens, 2)
  })
})

describe('JmapClient errors', () => {
  test('401 calls onUnauthenticated and fails with unauthenticated; push stops', async () => {
    const f = await fixture(1)
    try {
      let signedOut = 0
      const client = new JmapClient({ sessionUrl: `${f.url}/.well-known/jmap`, onUnauthenticated: () => signedOut++ })
      await assert.rejects(client.connect(), (e: unknown) => e instanceof JmapError && e.type === 'unauthenticated')
      await client.push(() => {}, new AbortController().signal)
      assert.equal(signedOut, 2)
      assert.throws(() => client.session, /connect\(\) first/)
    } finally {
      await f.close()
    }
  })

  test('a missing CSRF token is refused (403 problem details)', async () => {
    const f = await fixture(1)
    try {
      const client = new JmapClient({ sessionUrl: `${f.url}/.well-known/jmap`, fetch: f.fetch })
      await client.connect()
      await assert.rejects(
        client.call('Core/echo', {}),
        (e: unknown) => e instanceof JmapError && e.type === 'forbidden' && e.status === 403,
      )
    } finally {
      await f.close()
    }
  })

  test('network failure and non-JSON error bodies', async () => {
    const down = new JmapClient({ sessionUrl: `http://127.0.0.1:${await closedPort()}/.well-known/jmap` })
    await assert.rejects(down.connect(), (e: unknown) => e instanceof JmapError && e.type === 'network')
    const teapot = new JmapClient({
      sessionUrl: 'http://x/s',
      fetch: async () => new Response('short and stout', { status: 418 }),
    })
    await assert.rejects(
      teapot.connect(),
      (e: unknown) => e instanceof JmapError && e.type === 'http' && /418: short/.test(e.message),
    )
    const ac = new AbortController()
    ac.abort()
    const aborted = new JmapClient({
      sessionUrl: 'http://x/s',
      fetch: async () => Promise.reject(new Error('aborted')),
    })
    await assert.rejects(aborted.connect(ac.signal), /aborted/)
  })

  test('a session without a mail account', async () => {
    const client = new JmapClient({
      sessionUrl: 'http://x/s',
      fetch: async () =>
        Response.json({
          capabilities: {},
          accounts: {},
          primaryAccounts: {},
          apiUrl: '/api',
          downloadUrl: '/d',
          uploadUrl: '/u',
          eventSourceUrl: '/e',
          state: '1',
          username: 'u',
        }),
    })
    await client.connect()
    assert.throws(
      () => client.accountId,
      (e: unknown) => e instanceof JmapError && e.type === 'noMailAccount',
    )
  })

  test('a response missing a call fails that call; a changed sessionState refetches the session', async () => {
    let sessions = 0
    const client = new JmapClient({
      sessionUrl: 'http://x/s',
      fetch: async (url) => {
        if (url === 'http://x/s') {
          sessions += 1
          return Response.json({
            capabilities: { 'urn:ietf:params:jmap:core': { maxCallsInRequest: 0 } },
            accounts: {},
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'A' },
            apiUrl: '/api',
            downloadUrl: '/d',
            uploadUrl: '/u',
            eventSourceUrl: '/e',
            state: 'one',
            username: 'u',
          })
        }
        return Response.json({ methodResponses: [['Other/x', {}, 'zzz']], sessionState: 'two' })
      },
    })
    await assert.rejects(
      client.call('Email/get', {}),
      (e: unknown) => e instanceof JmapError && e.type === 'serverFail',
    )
    // The refetch started before the call failed; connect() joins it.
    await client.connect()
    assert.equal(sessions, 2)
    await client.send([])
  })
})

test('concurrent connects share one load; upload connects first; an empty event stream reconnects', async () => {
  let sessions = 0
  let streams = 0
  const ac = new AbortController()
  const client = new JmapClient({
    sessionUrl: 'http://x/s',
    fetch: async (url) => {
      if (url === 'http://x/s') {
        sessions += 1
        return Response.json({
          capabilities: { 'urn:ietf:params:jmap:core': { maxCallsInRequest: 4 } },
          accounts: {},
          primaryAccounts: { 'urn:ietf:params:jmap:mail': 'A' },
          apiUrl: '/api',
          downloadUrl: '/d',
          uploadUrl: '/u/{accountId}',
          eventSourceUrl: '/e',
          state: '1',
          username: 'u',
        })
      }
      if (url.startsWith('http://x/u/')) return Response.json({ accountId: 'A', blobId: 'B', type: 'x/y', size: 1 })
      streams += 1
      if (streams === 2) ac.abort()
      return new Response(null)
    },
  })
  const up = client.upload(new Blob(['x']))
  await Promise.all([client.connect(), client.connect()])
  assert.equal((await up).blobId, 'B')
  assert.equal(sessions, 1)
  await client.push(() => {}, ac.signal, { backoffMs: 1 })
  assert.equal(streams, 2)
})

/** A client whose event stream answers with `stream(n)` on the n-th connection (1-based). */
function streamingClient(stream: (n: number) => ReadableStream<Uint8Array> | null) {
  let streams = 0
  return new JmapClient({
    sessionUrl: 'http://x/s',
    fetch: async (url) => {
      if (url === 'http://x/s')
        return Response.json({
          capabilities: { 'urn:ietf:params:jmap:core': {} },
          accounts: {},
          primaryAccounts: { 'urn:ietf:params:jmap:mail': 'A' },
          apiUrl: '/api',
          downloadUrl: '/d',
          uploadUrl: '/u',
          eventSourceUrl: '/e',
          state: '1',
          username: 'u',
        })
      return new Response(stream(++streams))
    },
  })
}

const silent = () => new ReadableStream<Uint8Array>()
const pinged = () =>
  new ReadableStream<Uint8Array>({
    start: (c) => c.enqueue(new TextEncoder().encode('event: ping\ndata: {}\n\n')),
  })

test('push drops a silent stream after idleMs and reconnects without backing off', async () => {
  const ac = new AbortController()
  let opens = 0
  const client = streamingClient(silent)
  const onOpen = () => {
    if (++opens === 2) ac.abort()
  }
  await bounded(
    client.push(() => {}, ac.signal, { idleMs: 20, backoffMs: 60_000, onOpen }),
    'the reconnect',
  )
  assert.equal(opens, 2)
})

test('wakePush reconnects at once, with quietMs only a stream quiet that long', async () => {
  const ac = new AbortController()
  let opens = 0
  const client = streamingClient(pinged)
  client.wakePush()
  const onOpen = () => {
    if (++opens === 2) return ac.abort()
    client.wakePush(60_000)
    setTimeout(() => {
      assert.equal(opens, 1)
      client.wakePush()
    }, 20)
  }
  await bounded(
    client.push(() => {}, ac.signal, { backoffMs: 60_000, onOpen }),
    'the reconnect',
  )
  assert.equal(opens, 2)
})

test('wakePush cuts the backoff after an ended stream short', async () => {
  const ac = new AbortController()
  let opens = 0
  const client = streamingClient(() => null)
  const onOpen = () => {
    if (++opens === 2) return ac.abort()
    setTimeout(() => client.wakePush(), 20)
  }
  await bounded(
    client.push(() => {}, ac.signal, { backoffMs: 60_000, onOpen }),
    'the reconnect',
  )
  assert.equal(opens, 2)
})

test('problem details: title, bare status, empty body', async () => {
  const answer = (body: string) =>
    new JmapClient({ sessionUrl: 'http://x/s', fetch: async () => new Response(body, { status: 400 }) }).connect()
  await assert.rejects(answer('{"type":"urn:x","title":"Bad thing"}'), /Bad thing/)
  await assert.rejects(answer('{"type":"urn:x"}'), /HTTP 400/)
  await assert.rejects(answer(''), (e: unknown) => e instanceof JmapError && e.message === 'HTTP 400')
})

test('capabilitiesFor and expandTemplate', () => {
  assert.deepEqual(capabilitiesFor('Email/get'), ['urn:ietf:params:jmap:mail'])
  assert.deepEqual(capabilitiesFor('Frob/get'), [])
  assert.equal(
    expandTemplate('/d/{blobId}/{name}?t={type}', { blobId: 'b1', name: "it's (1)!", type: 'a/b' }),
    '/d/b1/it%27s%20%281%29%21?t=a%2Fb',
  )
  assert.equal(expandTemplate('/x/{missing}', {}), '/x/')
})

test('setResponseError: the first refusal of a /set, with the properties it names', () => {
  const base = { accountId: 'a', oldState: null, newState: '1' }
  assert.equal(setResponseError({ ...base, notCreated: {}, notUpdated: null }), null)
  const err = setResponseError({
    ...base,
    notUpdated: { x: { type: 'invalidProperties', description: 'bad', properties: ['name', 'color'] } },
    notDestroyed: { y: { type: 'notFound' } },
  })
  assert.ok(err instanceof JmapError)
  assert.deepEqual([err.type, err.message], ['invalidProperties', 'bad (name, color)'])
  assert.equal(setResponseError({ ...base, notDestroyed: { y: { type: 'notFound' } } })?.message, 'notFound')
})

test('a problem keeps the limit it names, as an upload refusal does', async () => {
  const client = new JmapClient({
    sessionUrl: 'http://x/s',
    fetch: async () =>
      Response.json(
        { type: 'urn:ietf:params:jmap:error:limit', limit: 'maxConcurrentUpload', detail: 'too many' },
        { status: 400 },
      ),
  })
  await assert.rejects(
    client.connect(),
    (e: unknown) =>
      e instanceof JmapError && e.type === 'urn:ietf:params:jmap:error:limit' && e.limit === 'maxConcurrentUpload',
  )
})

test('FileNode calls need the filenode capability in using', () => {
  assert.deepEqual(capabilitiesFor('FileNode/query'), ['urn:ietf:params:jmap:filenode'])
})

describe('upload with progress', () => {
  const session = {
    capabilities: { 'urn:ietf:params:jmap:core': {} },
    accounts: {},
    primaryAccounts: { 'urn:ietf:params:jmap:mail': 'A' },
    apiUrl: '/api',
    downloadUrl: '/d',
    uploadUrl: '/u/{accountId}/',
    eventSourceUrl: '/e',
    state: '1',
    username: 'u',
  }

  test('goes through progressFetch with the credentials headers, and reports what it sends', async () => {
    const seen: string[] = []
    const client = new JmapClient({
      sessionUrl: 'http://x/s',
      headers: () => ({ 'x-csrf-token': 'tok' }),
      accountId: 'Shared',
      fetch: async () => Response.json(session),
      progressFetch: async (url, init, onProgress) => {
        seen.push(url, String((init.headers as Record<string, string>)['x-csrf-token']))
        onProgress(5, 10)
        onProgress(10, 10)
        return Response.json({ accountId: 'Shared', blobId: 'B', type: 'text/plain', size: 10 }, { status: 201 })
      },
    })
    const steps: [number, number][] = []
    const up = await client.upload(new Blob(['0123456789'], { type: 'text/plain' }), undefined, (sent, total) =>
      steps.push([sent, total]),
    )
    assert.equal(up.blobId, 'B')
    assert.deepEqual(seen, ['http://x/u/Shared/', 'tok'])
    assert.deepEqual(steps, [
      [5, 10],
      [10, 10],
    ])
  })

  test('a refusal through progressFetch is a JmapError with the limit', async () => {
    const client = new JmapClient({
      sessionUrl: 'http://x/s',
      fetch: async () => Response.json(session),
      progressFetch: async () =>
        Response.json({ type: 'urn:ietf:params:jmap:error:limit', limit: 'maxSizeUpload' }, { status: 413 }),
    })
    await assert.rejects(
      client.upload(new Blob(['x']), undefined, () => {}),
      (e: unknown) => e instanceof JmapError && e.status === 413 && e.limit === 'maxSizeUpload',
    )
  })

  test('without a progress callback the plain fetch is used', async () => {
    const urls: string[] = []
    const client = new JmapClient({
      sessionUrl: 'http://x/s',
      fetch: async (url) => {
        urls.push(url)
        return url === 'http://x/s'
          ? Response.json(session)
          : Response.json({ accountId: 'A', blobId: 'P', type: 'x/y', size: 1 })
      },
      progressFetch: async () => {
        throw new Error('not for plain uploads')
      },
    })
    assert.equal((await client.upload(new Blob(['x']))).blobId, 'P')
  })
})

describe('Quota calls and files', () => {
  const session = (capabilities: Record<string, unknown>) => ({
    capabilities: { 'urn:ietf:params:jmap:core': { maxCallsInRequest: 4 }, ...capabilities },
    accounts: {},
    primaryAccounts: { 'urn:ietf:params:jmap:mail': 'A' },
    apiUrl: '/api',
    downloadUrl: '/d',
    uploadUrl: '/u',
    eventSourceUrl: '/e',
    state: '1',
    username: 'u',
  })
  const usingOf = async (capabilities: Record<string, unknown>): Promise<string[]> => {
    let using: string[] = []
    const client = new JmapClient({
      sessionUrl: 'http://x/s',
      fetch: async (url, init) => {
        if (url === 'http://x/s') return Response.json(session(capabilities))
        const body = JSON.parse(String(init?.body)) as { using: string[]; methodCalls: [string, object, string][] }
        using = body.using
        return Response.json({ methodResponses: body.methodCalls.map(([, , id]) => ['Quota/get', { list: [] }, id]) })
      },
    })
    await client.call('Quota/get', { ids: null })
    return using
  }

  test('a Quota request names the filenode capability when the server has it, so file quotas are answered', async () => {
    assert.ok(
      (await usingOf({ 'urn:ietf:params:jmap:filenode': {}, 'urn:ietf:params:jmap:quota': {} })).includes(
        'urn:ietf:params:jmap:filenode',
      ),
    )
  })

  test('and does not name it when the server has no files', async () => {
    assert.ok(!(await usingOf({ 'urn:ietf:params:jmap:quota': {} })).includes('urn:ietf:params:jmap:filenode'))
  })
})

describe('too many requests at once', () => {
  const session = {
    capabilities: { 'urn:ietf:params:jmap:core': { maxCallsInRequest: 4 } },
    accounts: {},
    primaryAccounts: { 'urn:ietf:params:jmap:mail': 'A' },
    apiUrl: '/api',
    downloadUrl: '/d',
    uploadUrl: '/u',
    eventSourceUrl: '/e',
    state: '1',
    username: 'u',
  }
  const busy = () =>
    Response.json(
      {
        type: 'urn:ietf:params:jmap:error:limit',
        limit: 'maxConcurrentRequests',
        detail: 'too many concurrent requests',
      },
      { status: 400 },
    )
  const clientAnswering = (refusals: number, other?: () => Response) => {
    let tries = 0
    const client = new JmapClient({
      sessionUrl: 'http://x/s',
      busyBackoffMs: 1,
      fetch: async (url, init) => {
        if (url === 'http://x/s') return Response.json(session)
        tries++
        if (other !== undefined) return other()
        if (tries <= refusals) return busy()
        const body = JSON.parse(String(init?.body)) as { methodCalls: [string, object, string][] }
        return Response.json({ methodResponses: body.methodCalls.map(([n, , id]) => [n, { ok: true }, id]) })
      },
    })
    return { client, tries: () => tries }
  }

  test('a request refused for that reason is asked again, and the caller sees only the answer', async () => {
    const { client, tries } = clientAnswering(2)
    assert.deepEqual(await client.call('Core/echo', {}), { ok: true })
    assert.equal(tries(), 3)
  })

  test("it gives up after a few tries, with the server's own error", async () => {
    const { client, tries } = clientAnswering(100)
    await assert.rejects(
      client.call('Core/echo', {}),
      (e: unknown) => e instanceof JmapError && e.limit === 'maxConcurrentRequests',
    )
    assert.equal(tries(), 5)
  })

  test('another refusal is not asked again', async () => {
    const { client, tries } = clientAnswering(0, () => Response.json({ type: 'urn:x', detail: 'no' }, { status: 400 }))
    await assert.rejects(client.call('Core/echo', {}), /no/)
    assert.equal(tries(), 1)
  })
})
