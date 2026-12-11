import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'

import { generateVapidKeys } from '../../../src/jmap/push/vapid.ts'
import { sendPush } from '../../../src/jmap/push/webpush.ts'
import { PushService } from './push-service.ts'
import { addressList } from 'haraka/core/public-net'

const vapid = { ...generateVapidKeys(), subject: 'mailto:postmaster@example.com' }
/** The local push service is on loopback, which only an allow list opens. */
const push: typeof sendPush = (target, payload, opts = {}) =>
  sendPush(target, payload, { allow: addressList(['127.0.0.1']), ...opts })
const stateChange = JSON.stringify({ '@type': 'StateChange', changed: { a1: { Email: 'd35ecb040aab' } } })

describe('RFC 8030 sendPush against a local push service', () => {
  let service: PushService
  before(async () => {
    service = await PushService.start()
  })
  after(() => service.close())

  it('delivers an encrypted message with VAPID, TTL, Urgency and Topic', async () => {
    const sub = service.subscribe('/push/enc', { applicationServerKey: vapid.publicKey })
    const res = await push(sub, stateChange, { vapid, ttl: 60, urgency: 'high', topic: 'jmap-state' })
    assert.deepEqual(res, { status: 201, ok: true, gone: false })
    const got = service.received.at(-1)
    assert.ok(got)
    assert.equal(got.payload, stateChange)
    assert.equal(got.headers['content-encoding'], 'aes128gcm')
    assert.equal(got.headers['content-type'], 'application/octet-stream')
    assert.equal(got.headers.ttl, '60')
    assert.equal(got.headers.urgency, 'high')
    assert.equal(got.headers.topic, 'jmap-state')
    assert.equal(got.vapid?.sub, vapid.subject)
    assert.equal(got.vapid?.aud, new URL(sub.url).origin)
  })

  it('sends plain JSON to a subscription without keys, with the default TTL', async () => {
    const sub = service.subscribe('/push/plain', { encrypted: false })
    const res = await push(sub, new TextEncoder().encode(stateChange))
    assert.equal(res.status, 201)
    const got = service.received.at(-1)
    assert.ok(got)
    assert.equal(got.payload, stateChange)
    assert.equal(got.headers['content-type'], 'application/json; charset=utf-8')
    assert.equal(got.headers['content-encoding'], undefined)
    assert.equal(got.headers.ttl, '43200')
    assert.equal(got.headers.authorization, undefined)
    assert.equal(got.vapid, undefined)
  })

  it('is refused when the VAPID key is not the one the subscription was restricted to', async () => {
    const sub = service.subscribe('/push/restricted', { applicationServerKey: vapid.publicKey })
    const other = { ...generateVapidKeys(), subject: vapid.subject }
    assert.equal((await push(sub, stateChange, { vapid: other })).status, 403)
    assert.equal((await push(sub, stateChange)).status, 403)
  })

  it('is refused when the VAPID token has expired at the push service', async () => {
    const sub = service.subscribe('/push/stale')
    const res = await push(sub, stateChange, { vapid, now: () => Date.now() - 13 * 3600_000 })
    assert.deepEqual(res, { status: 401, ok: false, gone: false })
  })

  it('reports 404 and 410 as gone', async () => {
    for (const path of ['/gone/x', '/missing/x']) {
      const res = await push(service.subscribe(path), stateChange, { vapid })
      assert.equal(res.gone, true, path)
      assert.equal(res.ok, false)
    }
  })

  it('reports Retry-After as delta-seconds or an HTTP-date', async () => {
    const sub = service.subscribe('/busy/x')
    service.retryAfter = '30'
    assert.deepEqual(await push(sub, stateChange), { status: 429, ok: false, gone: false, retryAfter: 30 })
    const now = Date.parse('2026-11-29T12:00:00Z')
    service.retryAfter = 'Sun, 29 Nov 2026 12:01:30 GMT'
    assert.equal((await push(sub, stateChange, { now: () => now })).retryAfter, 90)
    service.retryAfter = 'Sun, 29 Nov 2026 11:00:00 GMT'
    assert.equal((await push(sub, stateChange, { now: () => now })).retryAfter, 0)
    service.retryAfter = 'soon'
    assert.equal('retryAfter' in (await push(sub, stateChange)), false)
  })

  it('refuses a loopback push service without the allow list', async () => {
    await assert.rejects(sendPush(service.subscribe('/push/denied'), stateChange), { code: 'NON_PUBLIC_ADDRESS' })
    assert.equal(
      service.received.some((r) => r.path === '/push/denied'),
      false,
    )
  })

  it('passes the abort signal to fetch', async () => {
    const sub = service.subscribe('/push/abort')
    await assert.rejects(push(sub, stateChange, { signal: AbortSignal.abort() }), { name: 'AbortError' })
  })

  it('uses the injected fetch with redirect error and a default timeout signal', async () => {
    const seen: { url: string; method?: string; redirect?: string; hasSignal: boolean }[] = []
    const fetchSeam: typeof fetch = async (input, init) => {
      seen.push({
        url: String(input),
        ...(init?.method ? { method: init.method } : {}),
        ...(init?.redirect ? { redirect: init.redirect } : {}),
        hasSignal: init?.signal instanceof AbortSignal,
      })
      return new Response(null, { status: 201 })
    }
    const res = await sendPush({ url: 'https://push.invalid/p' }, '{}', { fetch: fetchSeam })
    assert.equal(res.ok, true)
    assert.deepEqual(seen, [{ url: 'https://push.invalid/p', method: 'POST', redirect: 'error', hasSignal: true }])
  })

  it('validates TTL and Topic before sending', async () => {
    const sub = service.subscribe('/push/invalid', { encrypted: false })
    await assert.rejects(sendPush(sub, '{}', { ttl: -1 }), /TTL/)
    await assert.rejects(sendPush(sub, '{}', { ttl: 1.5 }), /TTL/)
    await assert.rejects(sendPush(sub, '{}', { topic: 'a'.repeat(33) }), /topic/)
    await assert.rejects(sendPush(sub, '{}', { topic: 'no spaces' }), /topic/)
    await assert.rejects(sendPush({ ...sub, keys: { p256dh: 'AAAA', auth: 'AAAA' } }, '{}'), /p256dh/)
  })
})
