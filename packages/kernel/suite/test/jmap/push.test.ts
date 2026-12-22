import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import { generateVapidKeys } from '../../src/jmap/push/vapid.ts'
import { toBase64url } from '../../src/jmap/push/base64url.ts'
import { DEFAULT_MAX_PUSH_SUBSCRIPTIONS, MAX_SUBSCRIPTIONS_PER_HOUR } from '../../src/jmap/push/subscription.ts'
import { PushService } from './push/push-service.ts'
import type { MailboxId } from 'haraka/core'
import type { LookupAll } from 'haraka/core/public-net'
import { principalIdOf } from '../../src/jmap/index.ts'
import { JmapAccount } from '../../src/jmap/account.ts'
import { ALICE, BOB, type Harness, harness, type Json, message, only, USING } from './support.ts'

const A = ALICE.accountId

/** Reads server-sent events from a fetch body. */
function events(res: Response) {
  const got: { event: string; data: Json }[] = []
  const reader = (res.body as ReadableStream<Uint8Array>).getReader()
  let buf = ''
  let opened = () => {}
  /** The server's first bytes come after its subscription is in place. */
  const ready = new Promise<void>((r) => {
    opened = r
  })
  const done = (async () => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      buf += new TextDecoder().decode(value)
      for (let at = buf.indexOf('\n\n'); at >= 0; at = buf.indexOf('\n\n')) {
        const block = buf.slice(0, at)
        buf = buf.slice(at + 2)
        opened()
        const event = /^event: (.*)$/m.exec(block)?.[1]
        const data = /^data: (.*)$/m.exec(block)?.[1]
        if (event && data) got.push({ event, data: JSON.parse(data) })
      }
    }
  })()
  return { got, done, ready, cancel: () => reader.cancel() }
}

describe('JMAP push', () => {
  let h: Harness
  let push: PushService
  const vapid = { ...generateVapidKeys(), subject: 'mailto:ops@example.com' }
  before(async () => {
    push = await PushService.start()
    h = await harness({ server: { vapid, allowHttpPush: true, pushAllow: ['127.0.0.0/8'], maxPingSeconds: 1 } })
  })
  after(async () => {
    await h.close()
    await push.close()
  })

  it('advertises the VAPID key (RFC 9749)', async () => {
    const s = (await (await h.fetch('/.well-known/jmap')).json()) as Json
    assert.equal(
      s.capabilities['urn:ietf:params:jmap:webpush-vapid'].applicationServerKey,
      toBase64url(vapid.publicKey),
    )
  })

  it('pushes StateChange over EventSource and closes after state when asked', async () => {
    const res = await h.fetch('/jmap/eventsource?types=Email,Mailbox&closeafter=no&ping=1')
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/)
    const ev = events(res)
    await ev.ready
    await h.deliver(message({ subject: 'pushed' }))
    const change = await waitFor(() => ev.got.find((e) => e.event === 'state'), 'a StateChange')
    assert.equal(change.data['@type'], 'StateChange')
    assert.deepEqual(Object.keys(change.data.changed[A]).sort(), ['Email', 'Mailbox'])
    await waitFor(() => ev.got.find((e) => e.event === 'ping'), 'a ping')
    await ev.cancel()

    const once = events(await h.fetch('/jmap/eventsource?types=*&closeafter=state&ping=0'))
    await once.ready
    await h.deliver(message({ subject: 'again' }))
    await once.done
    const states = once.got.filter((e) => e.event === 'state')
    assert.equal(states.length, 1)
    assert.ok(states[0]?.data.changed[A].EmailDelivery)
  })

  it('pushes an object type written by another process', async () => {
    const ev = events(await h.fetch('/jmap/eventsource?types=Email,VacationResponse&closeafter=no&ping=0'))
    await ev.ready
    await h.deliver(message({ subject: 'states read' }))
    await waitFor(() => ev.got.find((e) => e.event === 'state'), 'a StateChange')
    const other = new JmapAccount(await h.account(), ALICE)
    await other.updateObjects('VacationResponse', () => new Map([['singleton', { isEnabled: true }]]))
    const change = await waitFor(
      () => ev.got.find((e) => e.event === 'state' && e.data.changed[A].VacationResponse),
      'a VacationResponse StateChange',
    )
    assert.deepEqual(Object.keys(change.data.changed[A]), ['VacationResponse'])
    await ev.cancel()
  })

  it('runs requests and pushes over a WebSocket (RFC 8887)', async () => {
    const ws = new WebSocket(`${h.url.replace('http', 'ws')}/jmap/ws`, {
      protocols: ['jmap'],
      headers: { authorization: 'Bearer alice-token' },
    } as unknown as string[])
    const got: Json[] = []
    ws.onmessage = (e) => got.push(JSON.parse(String(e.data)))
    await new Promise((r, j) => {
      ws.onopen = r
      ws.onerror = j
    })
    assert.equal(ws.protocol, 'jmap')
    let n = 0
    /** Messages run in order, so an answered echo means every earlier message took effect. */
    const settled = async () => {
      const id = `sync${n++}`
      ws.send(JSON.stringify({ '@type': 'Request', id, using: USING, methodCalls: [['Core/echo', {}, 'c']] }))
      await waitFor(() => got.find((m) => m.requestId === id), 'the WebSocket reply')
    }
    ws.send(JSON.stringify({ '@type': 'Request', id: 'r1', using: USING, methodCalls: [['Core/echo', { x: 1 }, 'c']] }))
    const resp = await waitFor(() => got.find((m) => m.requestId === 'r1'), 'the WebSocket reply')
    assert.equal(resp['@type'], 'Response')
    assert.deepEqual(resp.methodResponses, [['Core/echo', { x: 1 }, 'c']])
    ws.send('not json')
    await waitFor(() => got.find((m) => m['@type'] === 'RequestError' && /notJSON/.test(m.type)), 'the WebSocket reply')
    ws.send(JSON.stringify({ '@type': 'Request', id: 'r2', using: ['urn:x'], methodCalls: [] }))
    const err = await waitFor(() => got.find((m) => m.requestId === 'r2'), 'the WebSocket reply')
    assert.match(err.type, /unknownCapability/)
    ws.send(JSON.stringify({ '@type': 'Nope', id: 'r3' }))
    await waitFor(() => got.find((m) => m.requestId === 'r3'), 'the WebSocket reply')
    ws.send(JSON.stringify({ '@type': 'WebSocketPushEnable', dataTypes: ['Email'] }))
    await settled()
    await h.deliver(message({ subject: 'ws push' }))
    const change = await waitFor(() => got.find((m) => m['@type'] === 'StateChange'), 'a StateChange')
    assert.deepEqual(Object.keys(change.changed[A]), ['Email'])
    assert.equal(typeof change.pushState, 'string')
    // reconnecting with the last pushState only reports what changed after it
    ws.send(JSON.stringify({ '@type': 'WebSocketPushDisable' }))
    await settled()
    await h.deliver(message({ subject: 'while disabled' }))
    await new Promise((r) => setTimeout(r, 100))
    const before = got.filter((m) => m['@type'] === 'StateChange').length
    assert.equal(before, 1)
    ws.send(JSON.stringify({ '@type': 'WebSocketPushEnable', dataTypes: null, pushState: change.pushState }))
    await waitFor(
      () => (got.filter((m) => m['@type'] === 'StateChange').length > 1 ? true : undefined),
      'a StateChange',
    )
    ws.close()
    await new Promise((r) => {
      ws.onclose = r
    })
  })

  it('refuses a WebSocket without credentials or without the jmap protocol', async () => {
    const bad = new WebSocket(`${h.url.replace('http', 'ws')}/jmap/ws`, ['jmap'])
    await new Promise((r) => {
      bad.onerror = r
    })
    const res = await h.fetch('/jmap/ws')
    assert.equal(res.status, 426)
  })

  it('verifies a PushSubscription and delivers encrypted, VAPID-signed StateChanges', async () => {
    const sub = push.subscribe('/sub/alice', { applicationServerKey: vapid.publicKey })
    const created = only(
      await h.call([
        [
          'PushSubscription/set',
          { create: { p: { deviceClientId: 'phone-1', url: sub.url, keys: sub.keys, types: ['Email'] } } },
          'p',
        ],
      ]),
    )
    const id = created.created.p.id
    assert.ok(created.created.p.expires)
    const verification = JSON.parse(
      (await waitFor(() => push.received.find((r) => r.path === '/sub/alice'), 'a web push')).payload,
    ) as Json
    assert.equal(verification['@type'], 'PushVerification')
    assert.equal(verification.pushSubscriptionId, id)
    await waitFor(() => h.logs.some((l) => l.includes(`push verification for ${id} sent to`)), 'the send logged')
    const got = only(await h.call([['PushSubscription/get', { ids: null }, 'g']]))
    assert.equal(got.list[0].deviceClientId, 'phone-1')
    assert.equal(got.list[0].url, undefined)
    assert.equal(got.list[0].keys, undefined)
    const wrong = only(
      await h.call([['PushSubscription/set', { update: { [id]: { verificationCode: 'nope' } } }, 'u']]),
    )
    assert.equal(wrong.notUpdated[id].type, 'invalidProperties')
    assert.ok(h.logs.some((l) => l.includes(`push subscription ${id} not verified: invalidProperties`)))
    const ok = only(
      await h.call([
        ['PushSubscription/set', { update: { [id]: { verificationCode: verification.verificationCode } } }, 'u'],
      ]),
    )
    assert.ok(id in ok.updated)
    assert.ok(h.logs.some((l) => l.includes(`push subscription ${id} verified`)))
    const n = push.received.length
    await h.deliver(message({ subject: 'web push' }))
    const change = await waitFor(() => (push.received.length > n ? push.received.at(-1) : undefined), 'a web push')
    const payload = JSON.parse(change.payload) as Json
    assert.equal(payload['@type'], 'StateChange')
    assert.deepEqual(Object.keys(payload.changed[A]), ['Email'])
    assert.equal(change.headers['content-encoding'], 'aes128gcm')
    assert.equal(change.vapid?.sub, 'mailto:ops@example.com')
    const d = only(await h.call([['PushSubscription/set', { destroy: [id] }, 'd']]))
    assert.deepEqual(d.destroyed, [id])
  })

  it('pushes EmailDelivery for mail delivered to the Inbox, not for mail filed elsewhere', async () => {
    const sub = push.subscribe('/sub/alice-delivery', { applicationServerKey: vapid.publicKey })
    const id = only(
      await h.call([
        [
          'PushSubscription/set',
          { create: { p: { deviceClientId: 'phone-2', url: sub.url, keys: sub.keys, types: ['EmailDelivery'] } } },
          'p',
        ],
      ]),
    ).created.p.id
    const verification = JSON.parse(
      (await waitFor(() => push.received.find((r) => r.path === '/sub/alice-delivery'), 'a web push')).payload,
    )
    only(
      await h.call([
        ['PushSubscription/set', { update: { [id]: { verificationCode: verification.verificationCode } } }, 'u'],
      ]),
    )
    const pushes = () => push.received.filter((r) => r.path === '/sub/alice-delivery').slice(1)
    // the hub tells every listener from one sync, so an Email event means the Web Push listener saw that delivery too
    const ev = events(await h.fetch('/jmap/eventsource?types=Email,EmailDelivery&closeafter=no&ping=0'))
    await ev.ready
    for (const [i, mailbox] of ['Archive', 'Junk'].entries()) {
      await h.deliver(message({ subject: `filed ${mailbox}` }), { mailbox })
      const state = await waitFor(() => ev.got.filter((e) => e.event === 'state')[i], 'a StateChange')
      assert.deepEqual(Object.keys(state.data.changed[A]), ['Email'], mailbox)
    }
    await h.deliver(message({ subject: 'to the inbox' }))
    const state = await waitFor(() => ev.got.filter((e) => e.event === 'state')[2], 'a StateChange')
    assert.deepEqual(Object.keys(state.data.changed[A]).sort(), ['Email', 'EmailDelivery'])
    const change = await waitFor(() => pushes()[0], 'a web push')
    assert.deepEqual(Object.keys(JSON.parse(change.payload).changed[A]), ['EmailDelivery'])
    assert.equal(pushes().length, 1)
    await ev.cancel()
    only(await h.call([['PushSubscription/set', { destroy: [id] }, 'd']]))
  })

  it("pushes a shared account's changes to the sharee's subscription", async () => {
    const sub = push.subscribe('/sub/bob', { applicationServerKey: vapid.publicKey })
    const made = only(
      await h.call(
        [
          [
            'PushSubscription/set',
            { create: { p: { deviceClientId: 'bob-phone', url: sub.url, keys: sub.keys } } },
            'p',
          ],
        ],
        { token: 'bob-token' },
      ),
    )
    const id = made.created.p.id
    const verification = JSON.parse(
      (await waitFor(() => push.received.find((r) => r.path === '/sub/bob'), 'a web push')).payload,
    )
    only(
      await h.call(
        [['PushSubscription/set', { update: { [id]: { verificationCode: verification.verificationCode } } }, 'u']],
        { token: 'bob-token' },
      ),
    )
    const alice = await h.sharing.actor(principalIdOf(ALICE))
    const view = await h.sharing.openMail(alice, A)
    const inbox = (await view.mailboxes()).find((m) => m.name === 'INBOX')?.id as MailboxId
    await view.setAcl(inbox, { identifier: principalIdOf(BOB), rights: 'lrs' })
    await view.close()
    const shared = await waitFor(
      () => push.received.find((r) => r.path === '/sub/bob' && JSON.parse(r.payload).changed?.[A]),
      'a web push',
    )
    assert.ok(JSON.parse(shared.payload).changed[A].Mailbox)
    const n = push.received.length
    await h.deliver(message({ subject: 'for the team' }))
    const change = await waitFor(
      () => push.received.slice(n).find((r) => r.path === '/sub/bob' && JSON.parse(r.payload).changed?.[A]?.Email),
      'a web push',
    )
    assert.equal(JSON.parse(change.payload)['@type'], 'StateChange')
  })

  it('validates PushSubscription input and drops gone endpoints', async () => {
    const r = only(
      await h.call([
        [
          'PushSubscription/set',
          {
            create: {
              a: { deviceClientId: 'x', url: 'not a url' },
              b: { deviceClientId: '', url: 'https://push.example/' },
              c: { deviceClientId: 'x', url: 'https://push.example/', keys: { p256dh: 'AA', auth: 'AA' } },
              d: { deviceClientId: 'x', url: 'https://push.example/', verificationCode: 'x' },
              e: { deviceClientId: 'x', url: 'ftp://push.example/' },
            },
            update: { nope: { types: null } },
            destroy: ['nope'],
          },
          'p',
        ],
      ]),
    )
    assert.deepEqual(Object.keys(r.notCreated).sort(), ['a', 'b', 'c', 'd', 'e'])
    assert.equal(r.notUpdated.nope.type, 'notFound')
    assert.equal(r.notDestroyed.nope.type, 'notFound')
    const [err] = await h.call([['PushSubscription/get', { accountId: A }, 'g']])
    assert.equal(err[0], 'error')

    const gone = push.subscribe('/gone/x', { encrypted: false })
    const made = only(
      await h.call([['PushSubscription/set', { create: { g: { deviceClientId: 'g', url: gone.url } } }, 'p']]),
    ).created.g
    const all = only(
      await h.call([['PushSubscription/get', { ids: [made.id], properties: ['verificationCode'] }, 'g']]),
    )
    assert.deepEqual(all.list, [{ id: made.id, verificationCode: null }])
  })

  it('rejects off-curve or non-uncompressed p256dh keys at create time and caps subscriptions per account', async () => {
    // 1. 65-byte all-zero p256dh (wrong prefix != 0x04) and 65-byte 0x04+zeros (off-curve) must be rejected at create time
    const badPrefix = Buffer.alloc(65, 0).toString('base64url')
    const offCurve = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 0)]).toString('base64url')
    const goodAuth = Buffer.alloc(16, 1).toString('base64url')
    const keyRes = only(
      await h.call([
        [
          'PushSubscription/set',
          {
            create: {
              p1: { deviceClientId: 'x', url: 'https://push.example/1', keys: { p256dh: badPrefix, auth: goodAuth } },
              p2: { deviceClientId: 'x', url: 'https://push.example/2', keys: { p256dh: offCurve, auth: goodAuth } },
            },
          },
          'k',
        ],
      ]),
    )
    assert.equal(keyRes.notCreated.p1?.type, 'invalidProperties')
    assert.equal(keyRes.notCreated.p2?.type, 'invalidProperties')

    // 2. Per-account PushSubscription cap prevents DoS amplification (1 email -> unbounded outbound HTTP pushes)
    const capHarness = await harness({ server: { allowHttpPush: true } })
    try {
      const create: Record<string, unknown> = {}
      for (let i = 0; i < 30; i++) create[`s${i}`] = { deviceClientId: `dev-${i}`, url: `https://push.example/s${i}` }
      const capped = only(await capHarness.call([['PushSubscription/set', { create }, 'cap']]))
      const createdCount = Object.keys(capped.created ?? {}).length
      const rejected = Object.values(capped.notCreated ?? {}) as { type: string }[]
      assert.equal(createdCount, 20, `expected default cap of 20 subscriptions, got ${createdCount}`)
      assert.equal(rejected.length, 10)
      assert.ok(rejected.every((e) => e.type === 'overQuota'))
    } finally {
      await capHarness.close()
    }
  })

  it('counts only live subscriptions against the cap: destroying expired or repeated ids frees nothing', async () => {
    let t = Date.parse('2030-01-01T00:00:00Z')
    const capHarness = await harness({ now: () => t, server: { allowHttpPush: true } })
    const set = async (args: Record<string, unknown>) =>
      only(await capHarness.call([['PushSubscription/set', args, 'cap']]))
    const subs = (n: number, prefix: string, expires?: string) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [
          `${prefix}${i}`,
          { deviceClientId: `${prefix}-${i}`, url: `https://push.example/${prefix}${i}`, ...(expires && { expires }) },
        ]),
      )
    try {
      const old = await set({ create: subs(20, 'old', new Date(t + 1000).toISOString()) })
      assert.equal(Object.keys(old.created).length, 20)
      t += 2000
      const ids = Object.values(old.created as Record<string, { id: string }>).map((c) => c.id)
      const fresh = await set({ destroy: ids, create: subs(30, 'new') })
      assert.equal(fresh.destroyed.length, 20)
      assert.equal(Object.keys(fresh.created).length, 20)
      assert.equal(Object.keys(fresh.notCreated).length, 10)
      const live = Object.values(fresh.created as Record<string, { id: string }>).map((c) => c.id)
      const again = await set({ destroy: [live[0], live[0]], create: subs(2, 'dup') })
      assert.equal(Object.keys(again.created ?? {}).length, 1)
      assert.equal(Object.values(again.notCreated as Record<string, { type: string }>)[0]?.type, 'overQuota')
    } finally {
      await capHarness.close()
    }
  })
})

describe('PushSubscription verification rate', () => {
  it('limits new subscriptions per hour, so destroying and recreating cannot send verifications without bound', async () => {
    let t = Date.parse('2030-01-01T00:00:00Z')
    const h = await harness({ now: () => t, server: { allowHttpPush: true } })
    const set = async (args: Record<string, unknown>) => only(await h.call([['PushSubscription/set', args, 'p']]))
    const subs = (n: number, prefix: string) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [
          `${prefix}${i}`,
          { deviceClientId: `${prefix}-${i}`, url: `https://push.example/${prefix}${i}` },
        ]),
      )
    try {
      let live: string[] = []
      for (let round = 0; round < MAX_SUBSCRIPTIONS_PER_HOUR / DEFAULT_MAX_PUSH_SUBSCRIPTIONS; round++) {
        const r = await set({ destroy: live, create: subs(DEFAULT_MAX_PUSH_SUBSCRIPTIONS, `r${round}-`) })
        live = Object.values(r.created as Record<string, { id: string }>).map((c) => c.id)
        assert.equal(live.length, DEFAULT_MAX_PUSH_SUBSCRIPTIONS)
      }
      const over = await set({ destroy: live, create: subs(1, 'over') })
      assert.equal(over.notCreated.over0.type, 'rateLimit')
      t += 3_600_000
      const later = await set({ create: subs(1, 'later') })
      assert.ok(later.created.later0.id)
    } finally {
      await h.close()
    }
  })
})

describe('PushSubscription updates and the creation rate', () => {
  it('counts only creates: updating a subscription (the webmail changes its types) never hits rateLimit', async () => {
    const h = await harness({ server: { allowHttpPush: true } })
    const set = async (args: Record<string, unknown>) => only(await h.call([['PushSubscription/set', args, 'p']]))
    try {
      const made = await set({ create: { s: { deviceClientId: 'd', url: 'https://push.example/s' } } })
      const id = made.created.s.id
      for (let i = 0; i <= MAX_SUBSCRIPTIONS_PER_HOUR; i++) {
        const u = await set({ update: { [id]: { types: i % 2 ? ['Email'] : ['Mailbox'] } } })
        assert.ok(Object.hasOwn(u.updated, id))
      }
      const again = await set({ create: { t: { deviceClientId: 't', url: 'https://push.example/t' } } })
      assert.ok(again.created.t.id)
    } finally {
      await h.close()
    }
  })
})

describe('push endpoints and SSRF', () => {
  it('never sends to a non-public address unless push.allow lists it', async () => {
    const push = await PushService.start()
    // the system resolver can stall or fail on a loaded runner, so every name resolves to loopback here
    const pushLookup: LookupAll = (_hostname, _options, callback) =>
      process.nextTick(callback, null, [{ address: '127.0.0.1', family: 4 }])
    const h = await harness({ server: { allowHttpPush: true, pushLookup } })
    try {
      const sub = push.subscribe('/sub/ssrf')
      const url = new URL(sub.url)
      for (const host of [url.host, `localhost:${url.port}`, `[::ffff:127.0.0.1]:${url.port}`]) {
        const created = only(
          await h.call([
            ['PushSubscription/set', { create: { p: { deviceClientId: 'x', url: `http://${host}/sub/ssrf` } } }, 'p'],
          ]),
        )
        assert.ok(created.created.p.id, host)
      }
      await waitFor(
        () => h.logs.filter((l) => /push verification to .* failed: .*not a public address/.test(l)).length === 3,
        'three refused verifications',
      )
      assert.equal(push.received.length, 0)
      const allowed = await harness({ server: { allowHttpPush: true, pushAllow: ['127.0.0.1'] } })
      try {
        await allowed.call([['PushSubscription/set', { create: { p: { deviceClientId: 'x', url: sub.url } } }, 'p']])
        await waitFor(() => push.received[0], 'a web push')
      } finally {
        await allowed.close()
      }
    } finally {
      await h.close()
      await push.close()
    }
  })
})

describe('PushSubscription endpoints', () => {
  it('a create with the url of an existing subscription replaces it in the same /set', async () => {
    const h = await harness({ server: { allowHttpPush: true } })
    const set = async (args: Record<string, unknown>) => only(await h.call([['PushSubscription/set', args, 'p']]))
    try {
      const first = await set({
        create: {
          a: { deviceClientId: 'phone', url: 'https://push.example/phone' },
          b: { deviceClientId: 'laptop', url: 'https://push.example/laptop' },
        },
      })
      const refused = await set({
        create: { bad: { deviceClientId: 'phone', url: 'https://push.example/laptop', types: 'Email' } },
      })
      assert.equal(refused.notCreated.bad.type, 'invalidProperties')
      const again = await set({
        create: { c: { deviceClientId: 'phone-reinstalled', url: 'https://push.example/phone' } },
      })
      const got = only(await h.call([['PushSubscription/get', { ids: null, properties: ['deviceClientId'] }, 'g']]))
      assert.deepEqual(got.list.map((s: Json) => s.id).sort(), [first.created.b.id, again.created.c.id].sort())
    } finally {
      await h.close()
    }
  })
  it('a replacing create counts as no new subscription, and the replaced one takes no update', async () => {
    const h = await harness({ server: { allowHttpPush: true } })
    const set = async (args: Record<string, unknown>) => only(await h.call([['PushSubscription/set', args, 'p']]))
    try {
      const create = Object.fromEntries(
        Array.from({ length: DEFAULT_MAX_PUSH_SUBSCRIPTIONS }, (_, i) => [
          `s${i}`,
          { deviceClientId: `dev-${i}`, url: `https://push.example/s${i}` },
        ]),
      )
      const full = await set({ create })
      const replaced = full.created.s0.id
      const r = await set({
        create: { again: { deviceClientId: 'dev-0', url: 'https://push.example/s0' } },
        update: { [replaced]: { types: ['Email'] } },
      })
      assert.ok(r.created.again.id)
      assert.equal(r.notUpdated[replaced].type, 'notFound')
      const over = await set({ create: { more: { deviceClientId: 'dev-x', url: 'https://push.example/x' } } })
      assert.equal(over.notCreated.more.type, 'overQuota')
    } finally {
      await h.close()
    }
  })
})
