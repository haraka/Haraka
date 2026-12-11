import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type Principal, webAuthServiceRef } from '@haraka/auth'
import { createConfigLoader, schema } from '@haraka/config/schema'
import { clockServiceRef, createLogger, ServiceRegistry } from 'haraka/core'
import { DAV_COMPLIANCE, davConfigShape, type DavPrincipal, davService, wellKnownMounts } from '@haraka/dav'
import { groupwareServiceRef } from 'haraka-suite/groupware'
import { sharingServiceRef } from 'haraka-suite/store'
import type { HttpMount } from 'haraka'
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
})
