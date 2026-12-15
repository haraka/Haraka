import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { createLogger, textSink } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import {
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
  type StoreService,
} from '#store'
import { waitFor } from '@haraka/testing'
import { createJmapServer, type JmapPrincipal, serveJmap, tokenAuthenticator } from '../../src/jmap/index.ts'
import { PushService } from './push/push-service.ts'
import { type Harness, harness, type Json, message, only, track, USING } from './support.ts'

const NOBODY: JmapPrincipal = { username: 'nobody', accountId: 'acc-n' as AccountId, name: 'n', emails: [] }

function memoryStore(): StoreService {
  return createStoreService({
    driver: createMemoryDriver(),
    blobs: createMemoryBlobStore(),
    notifier: createInProcessNotifier(),
    indexer: messageIndexer,
  })
}

async function serve(store: StoreService, principal: JmapPrincipal) {
  const logs: string[] = []
  const jmap = createJmapServer({
    store,
    authenticate: tokenAuthenticator(new Map([['t', principal]])),
    log: createLogger({ sinks: [textSink((l) => logs.push(l))] }, { scope: 'boot' }),
  })
  const http = serveJmap(jmap)
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
  const call = async (calls: unknown[][]) =>
    (
      (await (
        await fetch(`${url}/jmap/api`, {
          method: 'POST',
          headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
          body: JSON.stringify({ using: USING, methodCalls: calls }),
        })
      ).json()) as Json
    ).methodResponses as Json[]
  return {
    url,
    logs,
    call,
    jmap,
    close: track(async () => {
      await jmap.close()
      http.closeAllConnections()
      await new Promise((r) => http.close(r))
    }),
  }
}

describe('a server with only the required options', () => {
  it('names the account by username and refuses to submit without a queue', async () => {
    const store = memoryStore()
    const s = await serve(store, NOBODY)
    const session = (await (
      await fetch(`${s.url}/jmap/session`, { headers: { authorization: 'Bearer t' } })
    ).json()) as Json
    assert.equal(session.accounts['acc-n'].name, 'nobody')
    const boxes = only(await s.call([['Mailbox/get', { accountId: 'acc-n' }, 'm']])).list as Json[]
    const drafts = boxes.find((b) => b.role === 'drafts').id
    const ids = only(await s.call([['Identity/get', { accountId: 'acc-n' }, 'i']]))
    assert.deepEqual(ids.list, [])
    const [, sub] = await s.call([
      [
        'Email/set',
        {
          accountId: 'acc-n',
          create: {
            d: {
              mailboxIds: { [drafts]: true },
              subject: 'x',
              textBody: [{ partId: 't' }],
              bodyValues: { t: { value: 'x' } },
            },
          },
        },
        'e',
      ],
      ['EmailSubmission/set', { accountId: 'acc-n', create: { s: { identityId: 'x', emailId: '#d' } } }, 's'],
    ])
    assert.equal(sub[1].notCreated.s.type, 'forbiddenToSend')
    await s.close()
    await store.close()
  })

  it('answers 500 and serverFail when the store fails', async () => {
    const broken = {
      ...memoryStore(),
      ensureAccount: async () => Promise.reject(new Error('disk on fire')),
    } as StoreService
    const s = await serve(broken, NOBODY)
    const [r] = await s.call([['Mailbox/get', { accountId: 'acc-n' }, 'm']])
    assert.equal(r[1].type, 'serverFail')
    const res = await fetch(`${s.url}/jmap/download/acc-n/abc/x`, { headers: { authorization: 'Bearer t' } })
    assert.equal(res.status, 500)
    const es = await fetch(`${s.url}/jmap/eventsource`, { headers: { authorization: 'Bearer t' } })
    assert.equal(es.status, 500)
    await s.close()
    assert.ok(s.logs.some((l) => /Mailbox\/get failed/.test(l)))
  })
})

describe('push channel lifecycle', () => {
  let h: Harness
  let push: PushService
  before(async () => {
    push = await PushService.start()
    h = await harness({ server: { allowHttpPush: true, pushAllow: ['127.0.0.0/8'] } })
  })
  after(async () => {
    await push.close()
  })

  it('closes EventSource and WebSocket channels when the server closes', async () => {
    const res = await h.fetch('/jmap/eventsource')
    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    await reader.read()
    const ws = new WebSocket(`${h.url.replace('http', 'ws')}/jmap/ws`, {
      protocols: ['jmap'],
      headers: { authorization: 'Bearer alice-token' },
    } as unknown as string[])
    await new Promise((r) => {
      ws.onopen = r
    })
    ws.send(JSON.stringify({ '@type': 'WebSocketPushDisable' }))
    ws.send(JSON.stringify({ '@type': 'WebSocketPushEnable', dataTypes: null }))
    ws.send(JSON.stringify({ '@type': 'WebSocketPushEnable', dataTypes: ['Mailbox'], pushState: 'unknown' }))
    ws.send(JSON.stringify({ '@type': 'Request', using: USING, methodCalls: [['Core/echo', {}, 'c']] }))
    const reply = await new Promise<Json>((r) => {
      ws.onmessage = (e) => r(JSON.parse(String(e.data)))
    })
    assert.equal(reply.requestId, undefined)
    assert.equal(h.jmap.stats().channels, 2)
    const closed = new Promise<number>((r) => {
      ws.onclose = (e) => r(e.code)
    })
    await h.close()
    assert.equal(await closed, 1001)
    assert.equal((await reader.read()).done, true)
  })

  it('verifies, filters by type and drops gone endpoints', async () => {
    let gone = false
    const pushFetch: typeof fetch = async (input, init) =>
      gone ? new Response(null, { status: 410 }) : fetch(input as string, init)
    const h2 = await harness({ server: { allowHttpPush: true, pushFetch } })
    const sub = push.subscribe('/gone/alice', { encrypted: false })
    const other = push.subscribe('/sub/mailbox-only', { encrypted: false })
    const created = only(
      await h2.call([
        [
          'PushSubscription/set',
          {
            create: {
              g: { deviceClientId: 'g', url: sub.url, expires: '2999-01-01T00:00:00Z' },
              m: { deviceClientId: 'm', url: other.url, types: ['Mailbox'] },
            },
          },
          'p',
        ],
      ]),
    ).created
    const verification = await waitFor(
      () => push.received.find((x) => x.path === '/sub/mailbox-only'),
      'the PushVerification',
    )
    const code = JSON.parse(verification.payload).verificationCode
    // the gone endpoint answered 410 to its verification, so it cannot be verified from the payload: use the
    // stored code through a second subscription update path instead
    const upd = only(
      await h2.call([
        [
          'PushSubscription/set',
          {
            update: {
              [created.m.id]: { verificationCode: code, expires: '2998-01-01T00:00:00Z', types: ['Mailbox', 'Email'] },
              [created.g.id]: { colour: 1 },
            },
          },
          'u',
        ],
      ]),
    )
    assert.ok(Date.parse(upd.updated[created.m.id].expires) < Date.parse('2998-01-01T00:00:00Z'))
    assert.equal(upd.notUpdated[created.g.id].type, 'invalidProperties')
    const bad = only(
      await h2.call([
        [
          'PushSubscription/set',
          {
            update: { [created.m.id]: { expires: 'never' } },
            create: {
              t: { deviceClientId: 'x', url: other.url, types: 'Email' },
              k: { deviceClientId: 'x', url: other.url, keys: 'x' },
            },
          },
          'u',
        ],
      ]),
    )
    assert.equal(bad.notUpdated[created.m.id].type, 'invalidProperties')
    assert.equal(bad.notCreated.t.type, 'invalidProperties')
    assert.equal(bad.notCreated.k.type, 'invalidProperties')
    const [setErr, propErr] = await h2.call([
      ['PushSubscription/set', { accountId: 'x' }, 's'],
      ['PushSubscription/get', { properties: ['url'] }, 'g'],
    ])
    assert.equal(setErr[1].type, 'invalidArguments')
    assert.equal(propErr[1].type, 'invalidArguments')
    const missing = only(await h2.call([['PushSubscription/get', { ids: ['nope'] }, 'g']]))
    assert.deepEqual(missing.notFound, ['nope'])
    const stateChange = () =>
      push.received
        .filter((r) => r.path === '/sub/mailbox-only')
        .map((r) => JSON.parse(r.payload) as Json)
        .find((p) => p['@type'] === 'StateChange')
    await h2.deliver(message({ subject: 'to the mailbox-only device' }))
    const change = await waitFor(stateChange, 'a StateChange')
    assert.deepEqual(Object.keys(change.changed['acc-alice']).sort(), ['Email', 'Mailbox'])
    gone = true
    await h2.deliver(message({ subject: 'device gone' }))
    const left: Json[] = await waitFor(async () => {
      const list: Json[] = only(await h2.call([['PushSubscription/get', {}, 'g']])).list
      return !list.some((s) => s.id === created.m.id) && list
    }, 'the gone subscription to be destroyed')
    assert.deepEqual(
      left.map((s) => s.id),
      [created.g.id],
    )
    await h2.close()
  })
})

describe('expired push subscriptions', () => {
  it('stop pushing once the last one expires, so the account can be dropped from memory', async () => {
    const push = await PushService.start()
    let clock = Date.parse('2030-01-01T00:00:00Z')
    const h = await harness({
      now: () => clock,
      server: { allowHttpPush: true, pushAllow: ['127.0.0.0/8'], accountIdleMs: 1000 },
    })
    try {
      const sub = push.subscribe('/expiring/alice', { encrypted: false })
      const expires = new Date(clock + 1000).toISOString().replace('.000Z', 'Z')
      const { id } = only(
        await h.call([
          ['PushSubscription/set', { create: { e: { deviceClientId: 'e', url: sub.url, expires } } }, 'p'],
        ]),
      ).created.e
      const verification = await waitFor(
        () => push.received.find((x) => x.path === '/expiring/alice'),
        'the PushVerification',
      )
      const { verificationCode } = JSON.parse(verification.payload)
      only(await h.call([['PushSubscription/set', { update: { [id]: { verificationCode } } }, 'u']]))
      await waitFor(async () => {
        clock += 5000
        await h.call([['Mailbox/get', { accountId: 'acc-bob' }, 'm']], { token: 'bob-token' })
        return h.jmap.stats().accounts === 1
      }, 'the expired subscriber account to be dropped')
    } finally {
      await h.close()
      await push.close()
    }
  })
})

describe('idle accounts', () => {
  it('are dropped from memory without waiting for another request', async () => {
    const h = await harness({ server: { accountIdleMs: 40 } })
    try {
      await h.call([['Mailbox/get', { accountId: 'acc-alice' }, 'm']])
      assert.equal(h.jmap.stats().accounts, 1)
      await waitFor(() => h.jmap.stats().accounts === 0, 'the idle account to be dropped')
    } finally {
      await h.close()
    }
  })

  it('are dropped from memory and reopened on the next request', async () => {
    let clock = 1_000_000
    const h = await harness({ now: () => clock, server: { accountIdleMs: 1000 } })
    await h.call([['Mailbox/get', { accountId: 'acc-alice' }, 'm']])
    assert.equal(h.jmap.stats().accounts, 1)
    clock += 5000
    await waitFor(() => h.jmap.stats().accounts === 0, 'the idle account to be dropped')
    await h.call([['Mailbox/get', { accountId: 'acc-bob' }, 'm']], { token: 'bob-token' })
    assert.equal(h.jmap.stats().accounts, 1)
    const again = only(await h.call([['Mailbox/get', { accountId: 'acc-alice' }, 'm']]))
    assert.ok(again.list.length > 0)
    assert.equal(h.jmap.stats().accounts, 2)
    await h.close()
  })
})

describe('messages arrive while nobody listens', () => {
  it('still counts them for the next session', async () => {
    const h = await harness()
    await h.deliver(message({ subject: 'early' }))
    const inbox = (only(await h.call([['Mailbox/get', { accountId: 'acc-alice' }, 'm']])).list as Json[]).find(
      (m) => m.role === 'inbox',
    )
    assert.equal(inbox.totalEmails, 1)
    await h.close()
  })
})
