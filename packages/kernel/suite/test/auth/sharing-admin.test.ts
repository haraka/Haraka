import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { AdminApi, type Principal } from '#auth'
import type { SharingService } from '#store'
import { CAST } from '../../../../../conformance/sharing/principals.ts'
import { memorySharingHarness, openWorld, type World } from '../../../../../conformance/sharing/world.ts'
import { type Fixture, fixture } from './support.ts'

describe('admin API: account shares and sharing settings', () => {
  let f: Fixture
  let w: World
  let sharing: SharingService | undefined
  let api: AdminApi
  before(async () => {
    f = await fixture()
    w = await openWorld(memorySharingHarness)
    sharing = w.sharing
    api = new AdminApi({ directory: f.dir, webAuth: {} as never, sharing: () => sharing })
  })
  after(async () => {
    await w.close()
    await f.close()
  })

  const call = async (who: keyof typeof CAST, method: string, path: string, body?: unknown) => {
    const found = api.match(method, `/api/v1/${path}`)
    assert.ok(found && found !== 'method', `${method} ${path}`)
    const request = new Request(`http://x/api/v1/${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    })
    const principal = CAST[who] as unknown as Principal
    const roles = principal.roles ?? []
    const caller = {
      principal,
      operator: roles.includes('operator'),
      tenant: roles.includes('tenant-admin') ? principal.tenant : null,
      token: null,
      recent: false,
    }
    const res = await api.run(found.route, found.params, request, caller, undefined)
    return {
      status: res.status,
      json: (res.status === 204 ? null : await res.json()) as Record<string, never> & { items: { name: string }[] },
    }
  }

  test('owners and admins manage shares; others get 404', async () => {
    const put = await call('alice', 'PUT', 'accounts/alice/shares/bob', { rights: { mailbox: 'lrs' }, send: 'as' })
    assert.equal(put.status, 200)
    assert.deepEqual(put.json, { grantee: CAST.bob.id, rights: { mailbox: 'lrs' }, send: 'as' })
    await call('ops', 'PUT', `accounts/alice/shares/${CAST.team.id}`, { rights: { calendar: 'lrs0' } })
    const list = await call('ta', 'GET', 'accounts/alice/shares')
    assert.deepEqual(list.json.items.map((s) => s.name).toSorted(), ['$team', 'bob'])
    assert.deepEqual(list.json.settings, { seen: 'per-user' })
    assert.equal((await call('bob', 'GET', 'accounts/alice/shares')).status, 404)
    assert.equal((await call('alice', 'GET', 'accounts/nobody/shares')).status, 404)
    assert.equal((await call('alice', 'PUT', 'accounts/alice/shares/alice', { rights: {} })).status, 400)
    assert.equal((await call('alice', 'PUT', 'accounts/alice/shares/bob', { rights: { x: 'l' } })).status, 400)
    assert.equal((await call('alice', 'PUT', 'accounts/alice/shares/bob', { rights: [] })).status, 400)
    assert.equal((await call('alice', 'PUT', 'accounts/alice/shares/bob', { send: 'maybe' })).status, 400)
    assert.equal((await call('alice', 'PUT', 'accounts/alice/shares/nobody', { rights: {} })).status, 404)
    const blank = await call('alice', 'PUT', 'accounts/alice/shares/carol', {})
    assert.deepEqual(blank.json, { grantee: CAST.carol.id, rights: {}, send: null })
    assert.equal((await call('alice', 'DELETE', 'accounts/alice/shares/bob')).status, 204)
    assert.equal((await call('alice', 'DELETE', `accounts/alice/shares/${CAST.team.id}`)).status, 204)
  })

  test('sharing settings', async () => {
    assert.deepEqual((await call('alice', 'PUT', 'accounts/alice/sharing-settings', { seen: 'shared' })).json, {
      seen: 'shared',
    })
    assert.deepEqual((await call('alice', 'GET', 'accounts/alice/sharing-settings')).json, { seen: 'shared' })
    assert.equal((await call('alice', 'PUT', 'accounts/alice/sharing-settings', { seen: 'x' })).status, 400)
  })

  test('without the store service: 503', async () => {
    sharing = undefined
    try {
      assert.equal((await call('alice', 'GET', 'accounts/alice/shares')).status, 503)
    } finally {
      sharing = w.sharing
    }
  })
})
