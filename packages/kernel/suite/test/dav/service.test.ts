import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type Principal, webAuthServiceRef } from '#auth'
import { createConfigLoader, schema } from '@haraka/config/schema'
import { createMemoryKv } from 'haraka/ban'
import { type AccountId, clockServiceRef, createLogger, kvServiceRef, ServiceRegistry } from 'haraka/core'
import { queueStoreRef } from 'haraka/queue'
import { DAV_COMPLIANCE, davConfigShape, type DavPrincipal, davService, type Scheduler, wellKnownMounts } from '#dav'
import { groupwareParser, groupwareServiceRef, imipServiceRef } from '#groupware'
import { sharingServiceRef } from '#store'
import type { HttpMount } from 'haraka'
import { memoryQueue } from '../deliver/support/memory-queue.ts'
import { davWorld, USERS } from './support.ts'

describe('wellKnownMounts', () => {
  it('redirects both bootstrap paths to /dav/ (RFC 6764 §5)', async () => {
    const mounts = wellKnownMounts()
    assert.deepEqual(
      mounts.map((m) => [m.prefix, m.auth]),
      [
        ['/.well-known/caldav', 'none'],
        ['/.well-known/carddav', 'none'],
      ],
    )
    for (const m of mounts) {
      const res = await m.handle(new Request(`http://h${m.prefix}`, { method: 'PROPFIND' }), undefined)
      assert.equal(res.status, 301)
      assert.equal(res.headers.get('location'), '/dav/')
    }
  })

  it('takes another target', async () => {
    const [m] = wellKnownMounts('https://dav.example.com/dav/')
    assert.ok(m)
    const res = await m.handle(new Request('http://h/.well-known/caldav'), undefined)
    assert.equal(res.headers.get('location'), 'https://dav.example.com/dav/')
  })
})

describe('dav.ini', () => {
  it('validates empty, with the documented defaults', () => {
    const r = schema(davConfigShape)['~standard'].validate({})
    assert.ok(!('issues' in r && r.issues), JSON.stringify(r))
    assert.ok('value' in r)
    assert.equal(r.value.scheduling.inbound, 'updates')
    assert.equal(r.value.limits.max_resource_size, 10 * 1024 * 1024)
  })
})

describe('DAV header', () => {
  it('announces CalDAV, CardDAV, scheduling and no locking', () => {
    const classes = DAV_COMPLIANCE.split(', ')
    for (const c of ['1', '3', 'access-control', 'calendar-access', 'addressbook', 'calendar-auto-schedule'])
      assert.ok(classes.includes(c), c)
    assert.ok(!classes.includes('2'))
  })
})

describe('davService', () => {
  it('reads the clock from clockServiceRef', async () => {
    const world = davWorld()
    const services = new ServiceRegistry()
    services.provide(sharingServiceRef, world.sharing)
    services.provide(groupwareServiceRef, world.groupware)
    services.provide(clockServiceRef, { now: () => Date.UTC(2031, 0, 2, 3, 4, 5), monotonic: () => 0 })
    const alice = USERS.alice as DavPrincipal
    services.provide(webAuthServiceRef, {
      verifyRequest: async () => ({
        ok: true,
        principal: { ...alice, kind: 'individual', tenant: null, disabled: false } as unknown as Principal,
      }),
    } as never)
    const log = createLogger({ sinks: [] }, { scope: 'boot' })
    const config = createConfigLoader({ kind: 'objects', objects: {}, env: false }, log)
    const service = await davService()({
      config,
      log,
      services,
      kernel: {} as never,
      signal: undefined,
      me: 'm',
      root: null,
    })
    const dav = service.http?.find((m) => m.prefix === '/dav') as HttpMount
    const res = await dav.handle(
      new Request(`http://dav.test/dav/calendars/${alice.account}/default/`, {
        method: 'REPORT',
        headers: { 'content-type': 'application/xml' },
        body: '<c:free-busy-query xmlns:c="urn:ietf:params:xml:ns:caldav"><c:time-range start="20310101T000000Z" end="20310102T000000Z"/></c:free-busy-query>',
      }),
      undefined,
      { ip: '127.0.0.1', secure: true },
    )
    assert.equal(res.status, 200)
    assert.match(await res.text(), /\r\nDTSTAMP:20310102T030405Z\r\n/)
  })

  it('counts external iMIP in the shared KV service', async () => {
    const now = Date.UTC(2031, 0, 2, 3, 4, 5)
    const kv = createMemoryKv({ now: () => now, monotonic: () => 0 })
    const services = new ServiceRegistry()
    services.provide(groupwareServiceRef, davWorld().groupware)
    services.provide(clockServiceRef, { now: () => now, monotonic: () => 0 })
    services.provide(kvServiceRef, kv)
    services.provide(queueStoreRef, memoryQueue())
    const log = createLogger({ sinks: [] }, { scope: 'boot' })
    const config = createConfigLoader({ kind: 'objects', objects: {}, env: false }, log)
    // no plugins: the imip_send transform passes the message through
    const kernel = { transform: async (_h: string, _e: unknown, value: unknown) => ({ value }), observe() {} }
    const service = await davService()({
      config,
      log,
      services,
      kernel: kernel as never,
      signal: undefined,
      me: 'm',
      root: null,
    })
    const scheduler = service.provides?.find((p) => p.ref === imipServiceRef)?.impl as Scheduler
    const parsed = groupwareParser.parseItip(
      new TextEncoder().encode(
        'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:x\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:kv-1\r\nDTSTAMP:20310101T000000Z\r\nDTSTART:20310103T090000Z\r\nORGANIZER:mailto:alice@example.com\r\nATTENDEE:mailto:carol@remote.test\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n',
      ),
      { window: { start: 0, end: 0 } },
    )
    const [sent] = await scheduler.send({
      account: 'acct-alice' as AccountId,
      principal: null,
      from: 'alice@example.com',
      to: ['mailto:carol@remote.test'],
      message: scheduler.message(parsed, 'mailto:alice@example.com'),
      origin: { via: 'caldav', session: null, principal: null },
    })
    assert.equal(sent?.status, '1.1')
    assert.equal(await kv.get(`imip:external:acct-alice:${Math.floor(now / 3_600_000)}`), '1')
    kv.close()
  })
})
