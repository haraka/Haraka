import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { AdminApi, type BanAdmin, SessionStore, SqlKeyValueStore, WebAuth } from '#auth'
import { type AccountId, type DomainName, HarakaError, type PrincipalId, type TenantId } from 'haraka/core'
import { createInProcessNotifier, createMemoryBlobStore, createMemoryDriver, createStoreService } from '#store'
import { createLanguageOf } from '../../src/i18n-server.ts'
import { CAST } from '../../../../../conformance/sharing/principals.ts'
import { memorySharingHarness, openWorld } from '../../../../../conformance/sharing/world.ts'
import { fixtureIndexer } from '../../../../../conformance/store/fixture-index.ts'
import { collect } from '../../../../../conformance/store/kit.ts'
import { authenticator, type Fixture, fixture, testLog, view } from './support.ts'

let f: Fixture
let api: AdminApi
let sessions: SessionStore
const bans = new Map<string, { until: number; reason: string }>()
const banAdmin: BanAdmin = {
  ban: async (t, ms, reason) => {
    if (t === '127.0.0.1') throw new HarakaError('BAN_TARGET', 'ban: 127.0.0.1 is allowlisted')
    bans.set(t, { until: ms, reason })
  },
  unban: async (t) => bans.delete(t),
  unlock: async (u) => u === 'locked',
  list: async () => [...bans].map(([target, b]) => ({ target, ...b })),
}
const tokens: Record<string, string> = {}
const ORIGIN = 'https://admin.example.com'

before(async () => {
  f = await fixture()
  const kv = new SqlKeyValueStore(f.db)
  sessions = new SessionStore({ kv, idleMs: 3_600_000, absoluteMs: 86_400_000 })
  const { auth } = authenticator(f.dir, { tokens: [sessions.verifier()] })
  const webAuth = new WebAuth({ authenticator: auth, sessions, kv })
  api = new AdminApi({ directory: f.dir, webAuth, bans: banAdmin })
  const admin = f.dir.admin
  await admin.upsertTenant({ id: 'acme' as TenantId, name: 'Acme' })
  await admin.upsertTenant({ id: 'other' as TenantId, name: 'Other' })
  await admin.upsertDomain({ name: 'acme.example' as DomainName, tenant: 'acme' as TenantId, kind: 'local' })
  await admin.upsertDomain({ name: 'other.example' as DomainName, tenant: 'other' as TenantId, kind: 'local' })
  const mk = async (name: string, tenant: string | null, roles: ('operator' | 'tenant-admin')[], email: string) => {
    const p = await admin.upsertPrincipal({
      kind: 'individual',
      name,
      tenant: tenant as TenantId | null,
      account: null,
      emails: [email],
      disabled: false,
      roles,
    })
    tokens[name] = (
      await sessions.create(
        { principal: p.id, username: name, credential: 'password', mechanism: 'PASSWORD' },
        'bearer',
      )
    ).token
    return p
  }
  await mk('root', null, ['operator'], 'root@example.com')
  await mk('ta', 'acme', ['tenant-admin'], 'ta@acme.example')
  await mk('user', 'acme', [], 'user@acme.example')
  await mk('stranger', 'other', [], 'stranger@other.example')
})
after(() => f.close())

const call = async (who: string | null, method: string, path: string, body?: unknown) => {
  const res = await api.handle(
    new Request(`${ORIGIN}/api/v1/${path}`, {
      method,
      headers: {
        ...(who ? { authorization: `Bearer ${tokens[who]}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  )
  const text = await res.text()
  return {
    status: res.status,
    json: text ? (JSON.parse(text) as Record<string, unknown> & { items?: Record<string, unknown>[] }) : null,
  }
}

describe('routing and scopes', () => {
  test('unknown route 404, wrong method 405, no credentials 401', async () => {
    assert.equal((await call('root', 'GET', 'directory/nothing')).status, 404)
    assert.equal((await call('root', 'POST', 'directory/tenants')).status, 405)
    assert.equal((await call(null, 'GET', 'directory/tenants')).status, 401)
    assert.equal((await call('root', 'GET', 'directory/principals/%E0%A4%A')).status, 404)
  })

  test('operator-only routes refuse tenant admins and users', async () => {
    for (const who of ['ta', 'user']) {
      assert.equal((await call(who, 'GET', 'directory/tenants')).status, 403)
      assert.equal((await call(who, 'GET', 'bans')).status, 403)
      assert.equal((await call(who, 'GET', 'directory/resolve?address=x@acme.example')).status, 403)
    }
    assert.equal((await call('user', 'GET', 'directory/principals')).status, 403)
  })
})

describe('operator', () => {
  test('tenants CRUD', async () => {
    assert.deepEqual((await call('root', 'PUT', 'directory/tenants/new', { name: 'New' })).json, {
      id: 'new',
      name: 'New',
    })
    assert.deepEqual((await call('root', 'PUT', 'directory/tenants/bare', {})).json, { id: 'bare', name: 'bare' })
    assert.equal((await call('root', 'GET', 'directory/tenants')).json?.items?.length, 4)
    assert.equal((await call('root', 'DELETE', 'directory/tenants/new')).status, 204)
    assert.equal((await call('root', 'DELETE', 'directory/tenants/new')).status, 404)
    assert.equal((await call('root', 'DELETE', 'directory/tenants/acme')).status, 409)
    assert.equal((await call('root', 'PUT', 'directory/tenants/bad%20id', {})).status, 400)
  })

  test('domains CRUD', async () => {
    const put = await call('root', 'PUT', 'directory/domains/new.example', { tenant: 'bare', kind: 'local' })
    assert.deepEqual(put.json, { name: 'new.example', tenant: 'bare', kind: 'local' })
    // a new domain comes with its role addresses (see roles.test.ts)
    assert.deepEqual((await call('root', 'GET', 'directory/aliases?domain=new.example')).json?.items, [
      { address: 'abuse@new.example', targets: ['root@example.com'], tenant: 'bare' },
      { address: 'postmaster@new.example', targets: ['root@example.com'], tenant: 'bare' },
    ])
    const alias = await call('root', 'PUT', 'directory/domains/alias.example', {
      kind: 'alias',
      aliasOf: 'acme.example',
    })
    assert.equal(alias.json?.aliasOf, 'acme.example')
    assert.equal((await call('root', 'GET', 'directory/domains')).json?.items?.length, 5)
    assert.equal((await call('root', 'GET', 'directory/domains/new.example')).json?.tenant, 'bare')
    assert.equal((await call('root', 'GET', 'directory/domains/none.example')).status, 404)
    assert.equal((await call('root', 'PUT', 'directory/domains/x.example', { kind: 7 })).status, 400)
    assert.equal((await call('root', 'DELETE', 'directory/domains/alias.example')).status, 204)
    assert.equal((await call('root', 'DELETE', 'directory/domains/acme.example')).status, 409)
  })

  test('domains: subaddress separators are set on create and update, empty is kept, absent is the default', async () => {
    const put = (body: Record<string, unknown>) => call('root', 'PUT', 'directory/domains/sep.example', body)
    assert.equal((await put({ kind: 'local', separators: '+-' })).json?.separators, '+-')
    assert.equal((await call('root', 'GET', 'directory/domains/sep.example')).json?.separators, '+-')
    assert.equal((await put({ kind: 'local', separators: '' })).json?.separators, '')
    assert.equal((await put({ kind: 'local' })).json?.separators, undefined)
    const bad = await put({ kind: 'local', separators: '+#' })
    assert.equal(bad.status, 400)
    assert.match(String(bad.json?.detail), /separators must be some of \+-_=\., each at most once/)
    assert.equal((await put({ kind: 'local', separators: 5 })).status, 400)
    assert.equal((await call('root', 'DELETE', 'directory/domains/sep.example')).status, 204)
  })

  test('domains: booking pages are refused, allowed again, or the default when absent', async () => {
    const put = (body: Record<string, unknown>) => call('ta', 'PUT', 'directory/domains/acme.example', body)
    assert.equal((await put({ bookingPages: false })).json?.bookingPages, false)
    assert.equal((await call('ta', 'GET', 'directory/domains/acme.example')).json?.bookingPages, false)
    assert.equal((await put({ bookingPages: true })).json?.bookingPages, true)
    assert.equal((await put({})).json?.bookingPages, undefined)
  })

  test('domains: video calls are refused, allowed again, or the default when absent', async () => {
    const put = (body: Record<string, unknown>) => call('ta', 'PUT', 'directory/domains/acme.example', body)
    assert.equal((await put({ videoCalls: false })).json?.videoCalls, false)
    assert.equal((await call('ta', 'GET', 'directory/domains/acme.example')).json?.videoCalls, false)
    assert.equal((await put({ videoCalls: true })).json?.videoCalls, true)
    assert.equal((await put({})).json?.videoCalls, undefined)
  })

  test('domains: files are refused, allowed again, or the default when absent', async () => {
    const put = (body: Record<string, unknown>) => call('ta', 'PUT', 'directory/domains/acme.example', body)
    assert.equal((await put({ files: false })).json?.files, false)
    assert.equal((await call('ta', 'GET', 'directory/domains/acme.example')).json?.files, false)
    assert.equal((await put({ files: true })).json?.files, true)
    assert.equal((await put({})).json?.files, undefined)
  })

  test('domains: the language default is set, canonical, cleared by null or empty, and listed', async () => {
    const put = (body: Record<string, unknown>) => call('ta', 'PUT', 'directory/domains/acme.example', body)
    assert.equal((await put({ language: 'fr-CA' })).json?.language, 'fr-CA')
    assert.equal((await call('ta', 'GET', 'directory/domains/acme.example')).json?.language, 'fr-CA')
    const listed = await call('root', 'GET', 'directory/domains')
    assert.equal(listed.json?.items?.find((d) => d.name === 'acme.example')?.language, 'fr-CA')
    assert.equal((await put({ language: 'fr' })).json?.language, 'fr-CA')
    assert.equal((await put({ language: 'en' })).json?.language, 'en')
    assert.equal((await put({ language: null })).json?.language, undefined)
    assert.equal((await put({ language: 'fr-CA' })).json?.language, 'fr-CA')
    assert.equal((await put({ language: '' })).json?.language, undefined)
    assert.equal((await put({ language: 'fr-CA' })).json?.language, 'fr-CA')
    assert.equal((await put({})).json?.language, undefined)
    const bad = await put({ language: 'de' })
    assert.equal(bad.status, 400)
    assert.equal(bad.json?.type, 'invalid-request')
    assert.match(String(bad.json?.detail), /language must be en or fr-CA/)
    assert.equal((await put({ language: 5 })).status, 400)
    assert.equal((await call('ta', 'PUT', 'directory/domains/other.example', { language: 'fr-CA' })).status, 403)
    assert.equal((await call('root', 'GET', 'directory/domains/other.example')).json?.language, undefined)
  })

  test('principals: create with password, list, patch, password, app passwords, delete', async () => {
    const created = await call('root', 'POST', 'directory/principals', {
      name: 'carol',
      tenant: 'acme',
      emails: ['carol@acme.example'],
      displayName: 'Carol',
      quota: { storage: 1000 },
      password: 'carol-password',
    })
    assert.equal(created.status, 201)
    const id = created.json?.id as string
    assert.deepEqual(created.json?.quota, { storage: 1000, messages: null, mailboxes: null })
    assert.equal((await f.dir.verifyPassword(id as PrincipalId, 'carol-password')).ok, true)
    assert.equal((await call('root', 'POST', 'directory/principals', { name: 'weak', password: 'x' })).status, 400)
    assert.equal((await call('root', 'POST', 'directory/principals', { name: 'carol' })).status, 409)
    assert.equal((await call('root', 'POST', 'directory/principals', {})).status, 400)
    assert.equal(
      (await call('root', 'POST', 'directory/principals', { name: 'q', quota: { storage: -1 } })).status,
      400,
    )
    assert.equal((await call('root', 'POST', 'directory/principals', { name: 'q', quota: 5 })).status, 400)
    assert.equal((await call('root', 'POST', 'directory/principals', { name: 'q', emails: 'x' })).status, 400)
    assert.equal((await call('root', 'POST', 'directory/principals', { name: 'q', disabled: 'yes' })).status, 400)
    assert.equal((await call('root', 'POST', 'directory/principals', { name: 7 })).status, 400)

    const list = await call('root', 'GET', 'directory/principals?tenant=acme&limit=2')
    assert.equal(list.json?.items?.length, 2)
    assert.ok(list.json?.next)
    assert.equal(
      (await call('root', 'GET', `directory/principals?tenant=acme&after=${list.json?.next}`)).json?.items?.length,
      1,
    )
    assert.deepEqual(
      (await call('root', 'GET', 'directory/principals?tenant=&kind=individual')).json?.items?.map((p) => p.name),
      ['alice', 'bob', 'root'],
    )
    assert.deepEqual(
      (await call('root', 'GET', 'directory/principals?search=carol')).json?.items?.map((p) => p.name),
      ['carol'],
    )
    assert.equal((await call('root', 'GET', 'directory/principals?limit=x')).status, 200)

    const patched = await call('root', 'PATCH', `directory/principals/${id}`, {
      displayName: null,
      quota: null,
      disabled: true,
    })
    assert.equal(patched.json?.displayName, undefined)
    assert.equal(patched.json?.quota, undefined)
    assert.equal(patched.json?.disabled, true)
    assert.equal(patched.json?.name, 'carol')
    assert.equal((await call('root', 'PATCH', `directory/principals/${id}`, { name: null })).status, 400)
    assert.equal((await call('root', 'PATCH', 'directory/principals/p-none', {})).status, 404)

    assert.equal(
      (await call('root', 'PUT', `directory/principals/${id}/password`, { password: 'another-password' })).status,
      204,
    )
    assert.equal((await call('root', 'PUT', `directory/principals/${id}/password`, {})).status, 400)
    const app = await call('root', 'POST', `directory/principals/${id}/app-passwords`, {
      label: 'phone',
      scopes: ['imap'],
    })
    assert.equal(app.status, 201)
    assert.match(app.json?.secret as string, /^[a-z2-7]{4}-/)
    assert.equal(
      (await call('root', 'POST', `directory/principals/${id}/app-passwords`, { scopes: 'imap' })).status,
      400,
    )
    const creds = await call('root', 'GET', `directory/principals/${id}/credentials`)
    assert.deepEqual(creds.json?.items?.map((c) => c.kind).sort(), ['app-password', 'password-hash', 'scram-sha-256'])
    assert.ok(creds.json?.items?.every((c) => !('secret' in c)))
    assert.equal((await call('root', 'DELETE', `directory/principals/${id}/credentials/${app.json?.id}`)).status, 204)
    assert.equal((await call('root', 'DELETE', `directory/principals/${id}/credentials/${app.json?.id}`)).status, 404)
    const defaultLabel = await call('root', 'POST', `directory/principals/${id}/app-passwords`, {})
    assert.equal(defaultLabel.json?.label, 'app password')

    assert.equal((await call('root', 'DELETE', `directory/principals/${id}`)).status, 204)
    assert.equal((await call('root', 'GET', `directory/principals/${id}`)).status, 404)
  })

  test('a disabled or deleted principal loses its sessions', async () => {
    const p = await call('root', 'POST', 'directory/principals', {
      name: 'dave',
      tenant: 'acme',
      emails: ['dave@acme.example'],
    })
    const id = p.json?.id as PrincipalId
    const { token } = await sessions.create(
      { principal: id, username: 'dave', credential: 'password', mechanism: 'PASSWORD' },
      'bearer',
    )
    assert.ok(await sessions.get(token))
    await call('root', 'PATCH', `directory/principals/${id}`, { disabled: true })
    assert.equal(await sessions.get(token), null)
  })

  test('aliases and resolve', async () => {
    assert.deepEqual(
      (await call('root', 'PUT', 'directory/aliases/sales@acme.example', { targets: ['user@acme.example'] })).json,
      {
        address: 'sales@acme.example',
        targets: ['user@acme.example'],
        tenant: 'acme',
      },
    )
    assert.equal(
      (await call('root', 'PUT', 'directory/aliases/sales@other.example', { targets: ['x@y.example'], tenant: 'acme' }))
        .json?.tenant,
      'acme',
    )
    assert.equal(
      (await call('root', 'PUT', 'directory/aliases/x@unknown.example', { targets: ['a@b.example'] })).status,
      400,
    )
    assert.equal((await call('root', 'GET', 'directory/aliases?domain=acme.example')).json?.items?.length, 1)
    // with the two role addresses of new.example
    assert.equal((await call('root', 'GET', 'directory/aliases')).json?.items?.length, 4)
    const resolved = await call('root', 'GET', 'directory/resolve?address=sales@acme.example')
    assert.deepEqual(resolved.json, { type: 'alias', targets: ['user@acme.example'] })
    assert.equal((await call('root', 'GET', 'directory/resolve')).status, 400)
    assert.equal((await call('root', 'DELETE', 'directory/aliases/sales@other.example')).status, 204)
    assert.equal((await call('root', 'DELETE', 'directory/aliases/sales@other.example')).status, 404)
  })

  test('bans', async () => {
    assert.equal((await call('root', 'PUT', 'bans/192.0.2.0%2F24', { seconds: 60, reason: 'scanner' })).status, 204)
    assert.equal((await call('root', 'PUT', 'bans/192.0.2.9', { seconds: 0 })).status, 400)
    const refused = await call('root', 'PUT', 'bans/127.0.0.1', { seconds: 5 })
    assert.equal(refused.status, 400)
    assert.match(String(refused.json?.detail), /allowlisted/)
    assert.equal((await call('root', 'PUT', 'bans/192.0.2.9', { seconds: 5 })).status, 204)
    assert.deepEqual((await call('root', 'GET', 'bans')).json?.items, [
      { target: '192.0.2.0/24', until: 60_000, reason: 'scanner' },
      { target: '192.0.2.9', until: 5000, reason: 'admin' },
    ])
    assert.equal((await call('root', 'DELETE', 'bans/192.0.2.9')).status, 204)
    assert.equal((await call('root', 'DELETE', 'bans/192.0.2.9')).status, 404)
    assert.equal((await call('root', 'DELETE', 'bans/accounts/locked')).status, 204)
    assert.equal((await call('root', 'DELETE', 'bans/accounts/free')).status, 404)
  })

  test('changes are logged with who made them; reads are not', async () => {
    const { log, records } = testLog()
    const kv = new SqlKeyValueStore(f.db)
    const { auth } = authenticator(f.dir, { tokens: [sessions.verifier()] })
    const webAuth = new WebAuth({ authenticator: auth, sessions, kv })
    const logged = new AdminApi({ directory: f.dir, webAuth, log })
    const h = { authorization: `Bearer ${tokens.root}`, 'content-type': 'application/json' }
    await logged.handle(
      new Request(`${ORIGIN}/api/v1/directory/tenants/audit`, { method: 'PUT', headers: h, body: '{}' }),
    )
    await logged.handle(new Request(`${ORIGIN}/api/v1/directory/tenants`, { headers: h }))
    await logged.handle(
      new Request(
        `${ORIGIN}/api/v1/directory/aliases/x%0aadmin%20root%20DELETE%20%2Fapi%2Fv1%2Fbans%2Fx%20-%3E%20204`,
        {
          method: 'DELETE',
          headers: h,
        },
      ),
    )
    assert.deepEqual(
      records.map((r) => r.msg),
      [
        'admin root PUT "/api/v1/directory/tenants/audit" -> 200',
        'admin root DELETE "/api/v1/directory/aliases/x\\nadmin root DELETE /api/v1/bans/x -> 204" -> 400',
      ],
    )
    assert.ok(records.every((r) => !r.msg.includes('\n')))
  })
})

describe('tenant admin', () => {
  test('sees and manages only its tenant; cannot grant operator', async () => {
    const list = await call('ta', 'GET', 'directory/principals?tenant=other')
    assert.ok(list.json?.items?.every((p) => p.tenant === 'acme'))
    const created = await call('ta', 'POST', 'directory/principals', {
      name: 'erin',
      tenant: 'other',
      emails: ['erin@acme.example'],
    })
    assert.equal(created.status, 201)
    assert.equal(created.json?.tenant, 'acme')
    assert.equal(
      (await call('ta', 'POST', 'directory/principals', { name: 'mallory', roles: ['operator'] })).status,
      403,
    )
    const stranger = (await f.dir.lookup('stranger'))?.id
    const root = (await f.dir.lookup('root'))?.id
    assert.equal((await call('ta', 'GET', `directory/principals/${stranger}`)).status, 404)
    assert.equal((await call('ta', 'GET', `directory/principals/${root}`)).status, 404)
    assert.equal(
      (await call('ta', 'PATCH', `directory/principals/${created.json?.id}`, { displayName: 'Erin' })).json
        ?.displayName,
      'Erin',
    )
    const op = await f.dir.admin.upsertPrincipal({
      kind: 'individual',
      name: 'acme-op',
      tenant: 'acme' as TenantId,
      account: null,
      emails: [],
      disabled: false,
      roles: ['operator'],
    })
    assert.equal((await call('ta', 'GET', `directory/principals/${op.id}`)).status, 403)
  })

  test('domains: lists own, edits own catch-all only, cannot claim or delete', async () => {
    assert.deepEqual(
      (await call('ta', 'GET', 'directory/domains')).json?.items?.map((d) => d.name),
      ['acme.example'],
    )
    assert.equal((await call('ta', 'GET', 'directory/domains/other.example')).status, 404)
    assert.equal((await call('ta', 'PUT', 'directory/domains/claimed.example', { kind: 'local' })).status, 403)
    assert.equal((await call('ta', 'PUT', 'directory/domains/other.example', { kind: 'local' })).status, 403)
    const user = (await f.dir.lookup('user'))?.id
    const stranger = (await f.dir.lookup('stranger'))?.id
    const ok = await call('ta', 'PUT', 'directory/domains/acme.example', {
      catchAll: user,
      tenant: 'other',
      kind: 'relay',
    })
    assert.deepEqual(ok.json, { name: 'acme.example', tenant: 'acme', kind: 'local', catchAll: user })
    assert.equal((await call('ta', 'PUT', 'directory/domains/acme.example', { catchAll: stranger })).status, 404)
    assert.equal((await call('ta', 'PUT', 'directory/domains/acme.example', {})).json?.catchAll, undefined)
    const sep = await call('ta', 'PUT', 'directory/domains/acme.example', { separators: '-', kind: 'relay' })
    assert.deepEqual(sep.json, { name: 'acme.example', tenant: 'acme', kind: 'local', separators: '-' })
    assert.equal((await call('ta', 'PUT', 'directory/domains/acme.example', {})).json?.separators, undefined)
    assert.equal((await call('ta', 'DELETE', 'directory/domains/acme.example')).status, 403)
  })

  test('aliases only in its own domains', async () => {
    assert.equal(
      (
        await call('ta', 'PUT', 'directory/aliases/info@acme.example', {
          targets: ['user@acme.example'],
          tenant: 'other',
        })
      ).json?.tenant,
      'acme',
    )
    assert.equal(
      (await call('ta', 'PUT', 'directory/aliases/info@other.example', { targets: ['user@acme.example'] })).status,
      403,
    )
    assert.ok((await call('ta', 'GET', 'directory/aliases')).json?.items?.every((a) => a.tenant === 'acme'))
    assert.equal((await call('ta', 'DELETE', 'directory/aliases/info@acme.example')).status, 204)
  })

  test("cannot claim another tenant's addresses, logins or members", async () => {
    const stranger = (await f.dir.lookup('stranger'))?.id as string
    const post = (body: Record<string, unknown>) => call('ta', 'POST', 'directory/principals', body)
    // an address or a *@domain entry is a send right (ownsAddress) and a delivery target
    assert.equal((await post({ name: 'm1', emails: ['boss@other.example'] })).status, 403)
    assert.equal((await post({ name: 'm2', emails: ['*@other.example'] })).status, 403)
    // a login in address form wins over the address in lookup (SASL, sendAs, grantees)
    assert.equal((await post({ name: 'stranger2@other.example' })).status, 403)
    assert.equal((await post({ name: 'someone@nowhere.example' })).status, 403)
    assert.equal((await post({ name: 'm3', kind: 'group', members: [stranger] })).status, 404)
    const erin = (await f.dir.lookup('erin'))?.id as string
    assert.equal(
      (await call('ta', 'PATCH', `directory/principals/${erin}`, { emails: ['erin@acme.example', '*@other.example'] }))
        .status,
      403,
    )
    assert.deepEqual((await f.dir.principal(erin as PrincipalId))?.emails, ['erin@acme.example'])
    assert.equal((await post({ name: 'ok@acme.example', emails: ['ok@acme.example', '*@acme.example'] })).status, 201)
    assert.equal((await post({ name: 'team', kind: 'group', members: [erin] })).status, 201)
  })

  test("a group's members in one request; those out of reach only by id", async () => {
    const user = (await f.dir.lookup('user'))?.id as string
    const stranger = (await f.dir.lookup('stranger'))?.id as string
    const group = { name: 'mixed', kind: 'group', tenant: 'acme', members: [user, stranger] }
    const id = (await call('root', 'POST', 'directory/principals', group)).json?.id as string
    const names = async (who: string) =>
      new Map((await call(who, 'GET', `directory/principals/${id}/members`)).json?.items?.map((m) => [m.id, m.name]))
    assert.deepEqual(
      await names('root'),
      new Map([
        [user, 'user'],
        [stranger, 'stranger'],
      ]),
    )
    assert.deepEqual(
      await names('ta'),
      new Map([
        [user, 'user'],
        [stranger, stranger],
      ]),
    )
    assert.equal((await call('ta', 'GET', 'directory/principals/p-none/members')).status, 404)
  })
})

describe('self-service /me', () => {
  test('profile and app passwords; password rows cannot be revoked here', async () => {
    assert.equal((await call('user', 'GET', 'me')).json?.name, 'user')
    const app = await call('user', 'POST', 'me/app-passwords', { label: 'laptop', scopes: ['imap', 'smtp'] })
    assert.equal(app.status, 201)
    const creds = await call('user', 'GET', 'me/credentials')
    assert.deepEqual(
      creds.json?.items?.map((c) => c.kind),
      ['app-password'],
    )
    assert.equal((await call('user', 'DELETE', `me/credentials/${app.json?.id}`)).status, 204)
    await f.dir.admin.setPassword((await f.dir.lookup('user'))?.id as PrincipalId, 'user-password')
    const pw = (await call('user', 'GET', 'me/credentials')).json?.items?.[0]
    assert.equal((await call('user', 'DELETE', `me/credentials/${pw?.id}`)).status, 404)
    const user = (await f.dir.lookup('user'))?.id as PrincipalId
    await f.dir.webauthn.add({ id: 'pk-1', principal: user, publicKey: { kty: 'OKP' }, signCount: 0, createdAt: 1 })
    assert.equal((await call('user', 'DELETE', 'me/credentials/pk-1')).status, 204)
  })

  test("another account's app passwords and passkeys cannot be listed or revoked", async () => {
    const app = await call('stranger', 'POST', 'me/app-passwords', { label: 'phone', scopes: ['imap'] })
    const stranger = (await f.dir.lookup('stranger'))?.id as PrincipalId
    await f.dir.webauthn.add({ id: 'pk-s', principal: stranger, publicKey: { kty: 'OKP' }, signCount: 0, createdAt: 1 })
    const theirs = [app.json?.id, 'pk-s']
    const mine = (await call('user', 'GET', 'me/credentials')).json?.items?.map((c) => c.id)
    assert.deepEqual(
      mine?.filter((id) => theirs.includes(id)),
      [],
    )
    for (const id of theirs) assert.equal((await call('user', 'DELETE', `me/credentials/${id}`)).status, 404)
    assert.deepEqual(
      (await call('stranger', 'GET', 'me/credentials')).json?.items?.map((c) => c.id).sort(),
      theirs.sort(),
    )
  })
})

describe('/me language', () => {
  const stored = new Map<string, '' | 'en' | 'fr-CA'>()
  let withLanguage: AdminApi
  let serverDefault = 'en'
  let webmail = true
  before(async () => {
    const kv = new SqlKeyValueStore(f.db)
    const { auth } = authenticator(f.dir, { tokens: [sessions.verifier()] })
    withLanguage = new AdminApi({
      directory: f.dir,
      webAuth: new WebAuth({ authenticator: auth, sessions, kv }),
      language: () =>
        createLanguageOf({
          serverDefault: () => serverDefault,
          principal: (id) => f.dir.principal(id),
          principalOfAccount: async (account) => (await f.dir.principalByAccount?.(account)) ?? null,
          accounts: () =>
            webmail
              ? {
                  read: async (account) => stored.get(account) ?? '',
                  write: async (account, language) => void stored.set(account, language),
                }
              : undefined,
        }),
    })
    const admin = f.dir.admin
    const box = await admin.upsertPrincipal({
      kind: 'individual',
      name: 'boxed',
      tenant: null,
      account: 'acc-boxed' as never,
      emails: ['boxed@example.com'],
      disabled: false,
      roles: [],
    })
    const nobox = await admin.upsertPrincipal({
      kind: 'group',
      name: 'nobox',
      tenant: null,
      account: null,
      emails: [],
      disabled: false,
      roles: [],
    })
    tokens.nobox = (
      await sessions.create(
        { principal: nobox.id, username: 'nobox', credential: 'password', mechanism: 'PASSWORD' },
        'bearer',
      )
    ).token
    tokens.boxed = (
      await sessions.create(
        { principal: box.id, username: 'boxed', credential: 'password', mechanism: 'PASSWORD' },
        'bearer',
      )
    ).token
  })
  const me = async (who: string, method = 'GET', path = 'me', body?: unknown) => {
    const res = await withLanguage.handle(
      new Request(`${ORIGIN}/api/v1/${path}`, {
        method,
        headers: {
          authorization: `Bearer ${tokens[who]}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
    return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null }
  }

  test('GET /me names the setting and the language in effect', async () => {
    const first = await me('boxed')
    assert.equal(first.json?.name, 'boxed')
    assert.equal(first.json?.language, '')
    assert.equal(first.json?.effectiveLanguage, 'en')
    serverDefault = 'fr-CA'
    assert.equal((await me('boxed')).json?.effectiveLanguage, 'fr-CA')
    stored.set('acc-boxed', 'en')
    const own = (await me('boxed')).json
    assert.deepEqual([own?.language, own?.effectiveLanguage], ['en', 'en'])
    stored.clear()
    serverDefault = 'en'
  })

  test('the plain API without a language service leaves /me as the principal', async () => {
    const plain = (await call('boxed', 'GET', 'me')).json
    assert.equal(plain?.name, 'boxed')
    assert.equal('language' in (plain ?? {}), false)
    assert.equal((await call('boxed', 'PUT', 'me/language', { language: 'en' })).status, 404)
  })

  test('PUT /me/language saves into the account and answers with the new state', async () => {
    const saved = await me('boxed', 'PUT', 'me/language', { language: 'fr-CA' })
    assert.equal(saved.status, 200)
    assert.deepEqual([saved.json?.language, saved.json?.effectiveLanguage], ['fr-CA', 'fr-CA'])
    assert.equal(stored.get('acc-boxed'), 'fr-CA')
    assert.equal((await me('boxed', 'PUT', 'me/language', { language: '' })).json?.language, '')
    assert.equal(stored.get('acc-boxed'), '')
  })

  test('PUT /me/language refuses a language with no catalog and a body that is not a choice', async () => {
    stored.clear()
    for (const language of ['de', 'fr', 'EN', 7, null, undefined]) {
      const bad = await me('boxed', 'PUT', 'me/language', { language })
      assert.equal(bad.status, 400, String(language))
    }
    assert.equal(stored.size, 0)
  })

  test('a sign-in with no mailbox account gets 409 and keeps nothing', async () => {
    const res = await me('nobox', 'PUT', 'me/language', { language: 'fr-CA' })
    assert.equal(res.status, 409)
    assert.equal(res.json?.type, 'no-mailbox-account')
    assert.match(String(res.json?.detail ?? res.json?.title ?? ''), /keeps the choice on this device/)
    assert.equal(stored.size, 0)
    const about = (await me('nobox')).json
    assert.deepEqual([about?.language, about?.effectiveLanguage], ['', 'en'])
  })

  test('without a JMAP service the choice cannot be kept: 409', async () => {
    webmail = false
    const res = await me('boxed', 'PUT', 'me/language', { language: 'en' })
    assert.equal(res.status, 409)
    assert.equal(res.json?.type, 'webmail-unavailable')
    webmail = true
  })
})

describe('without a writable directory or a ban service', () => {
  test('405 and 404', async () => {
    const kv = new SqlKeyValueStore(f.db)
    const ro = view(f.dir, { admin: undefined, credentials: undefined })
    const { auth } = authenticator(ro, { tokens: [sessions.verifier()] })
    const webAuth = new WebAuth({ authenticator: auth, sessions, kv })
    const bare = new AdminApi({ directory: ro, webAuth })
    const h = { authorization: `Bearer ${tokens.root}` }
    const res = await bare.handle(new Request(`${ORIGIN}/api/v1/directory/tenants`, { headers: h }))
    assert.equal(res.status, 405)
    assert.equal((await bare.handle(new Request(`${ORIGIN}/api/v1/bans`, { headers: h }))).status, 404)
    const me = await bare.handle(new Request(`${ORIGIN}/api/v1/me/credentials`, { headers: h }))
    assert.deepEqual(await me.json(), { items: [] })
    const del = await bare.handle(new Request(`${ORIGIN}/api/v1/me/credentials/x`, { method: 'DELETE', headers: h }))
    assert.equal(del.status, 404)
  })

  test('adminRoutes() gives AdminRoute-shaped routes that verify the request', async () => {
    const routes = api.adminRoutes()
    const me = routes.find((r) => r.path === 'me' && r.method === 'GET')
    assert.equal(me?.scope, 'user')
    const ok = await me?.handle(
      new Request(`${ORIGIN}/api/v1/me`, { headers: { authorization: `Bearer ${tokens.user}` } }),
      {},
    )
    assert.equal(ok?.status, 200)
    assert.equal((await me?.handle(new Request(`${ORIGIN}/api/v1/me`), {}))?.status, 401)
  })

  test('an unexpected error propagates', async () => {
    const boom = view(f.dir, { domain: async () => Promise.reject(new TypeError('boom')) })
    const kv = new SqlKeyValueStore(f.db)
    const { auth } = authenticator(boom, { tokens: [sessions.verifier()] })
    const webAuth = new WebAuth({ authenticator: auth, sessions, kv })
    const a = new AdminApi({ directory: boom, webAuth })
    await assert.rejects(
      a.handle(
        new Request(`${ORIGIN}/api/v1/directory/domains/x.example`, {
          headers: { authorization: `Bearer ${tokens.root}` },
        }),
      ),
      /boom/,
    )
  })
})

describe('with the store composed', () => {
  test('a new principal with an account gets it in the store, with the default mailboxes', async () => {
    const store = createStoreService({
      driver: createMemoryDriver(),
      blobs: createMemoryBlobStore(),
      notifier: createInProcessNotifier(),
      indexer: fixtureIndexer(),
    })
    const kv = new SqlKeyValueStore(f.db)
    const { auth } = authenticator(f.dir, { tokens: [sessions.verifier()] })
    const webAuth = new WebAuth({ authenticator: auth, sessions, kv })
    const withStore = new AdminApi({ directory: f.dir, webAuth, store: () => store })
    const post = async (body: Record<string, unknown>) => {
      const res = await withStore.handle(
        new Request(`${ORIGIN}/api/v1/directory/principals`, {
          method: 'POST',
          headers: { authorization: `Bearer ${tokens.root}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      )
      assert.equal(res.status, 201)
      return (await res.json()) as { account: AccountId | null }
    }
    const { account } = await post({ name: 'dana', emails: ['dana@acme.example'], tenant: 'acme' })
    const mail = await store.open(account as AccountId)
    try {
      assert.deepEqual((await mail.mailboxes()).map((m) => m.name).sort(), [
        'Archive',
        'Drafts',
        'INBOX',
        'Junk',
        'Sent',
        'Trash',
      ])
    } finally {
      await mail.close()
    }
    assert.equal((await post({ name: 'crew', kind: 'group', tenant: 'acme' })).account, null)
  })
  test('deleting a principal deletes its account and its shares; a legal hold refuses with 409', async () => {
    let held = true
    const w = await openWorld(
      memorySharingHarness,
      {},
      {
        held: async () => held,
        keepMessages: async () => {},
        keepObjects: async () => {},
        recordRemovals: async () => {},
      },
    )
    const kv = new SqlKeyValueStore(f.db)
    const { auth } = authenticator(f.dir, { tokens: [sessions.verifier()] })
    const webAuth = new WebAuth({ authenticator: auth, sessions, kv })
    const withStore = new AdminApi({ directory: f.dir, webAuth, store: () => w.store, sharing: () => w.sharing })
    const send = async (method: string, path: string, body?: unknown) => {
      const res = await withStore.handle(
        new Request(`${ORIGIN}/api/v1/directory/${path}`, {
          method,
          headers: { authorization: `Bearer ${tokens.root}`, 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      )
      return { status: res.status, json: res.status === 204 ? null : ((await res.json()) as Record<string, unknown>) }
    }
    try {
      const created = await send('POST', 'principals', { name: 'gwen', emails: ['gwen@acme.example'], tenant: 'acme' })
      assert.equal(created.status, 201, JSON.stringify(created.json))
      const gwen = created.json as { id: string; account: AccountId }
      const mail = await w.store.open(gwen.account)
      await mail.setAcl((await mail.mailboxes())[0]?.id as never, { identifier: CAST.bob.id, rights: 'lr' })
      await mail.close()
      const inBob = await w.store.open('bob' as AccountId)
      await inBob.setAcl((await inBob.mailboxes())[0]?.id as never, { identifier: gwen.id, rights: 'lr' })
      await inBob.close()

      assert.deepEqual(await send('DELETE', `principals/${gwen.id}`), {
        status: 409,
        json: { type: 'conflict', status: 409, detail: `cannot delete gwen: account ${gwen.account} is on legal hold` },
      })
      assert.equal((await send('GET', `principals/${gwen.id}`)).status, 200)
      assert.ok((await collect(w.parts.driver.accounts())).includes(gwen.account))

      held = false
      assert.equal((await send('DELETE', `principals/${gwen.id}`)).status, 204)
      assert.equal((await send('GET', `principals/${gwen.id}`)).status, 404)
      assert.ok(!(await collect(w.parts.driver.accounts())).includes(gwen.account))
      assert.deepEqual(await w.parts.index.entriesOf(gwen.account), [])
      assert.deepEqual(await w.parts.index.find([gwen.id as PrincipalId], null), [])
    } finally {
      await w.close()
    }
  })
  test('a principal the writable directory does not hold keeps its store data', async () => {
    const w = await openWorld(memorySharingHarness)
    const ldap = {
      id: 'ldap:42' as PrincipalId,
      kind: 'individual',
      name: 'lee@acme.example',
      tenant: 'acme' as TenantId,
      account: 'ldap-42' as AccountId,
      emails: ['lee@acme.example'],
      disabled: false,
    }
    // a routed directory returns its LDAP principals, but only its SQL directory takes writes
    const routed = view(f.dir, { principal: async (id: PrincipalId) => (id === ldap.id ? ldap : f.dir.principal(id)) })
    const kv = new SqlKeyValueStore(f.db)
    const { auth } = authenticator(f.dir, { tokens: [sessions.verifier()] })
    const webAuth = new WebAuth({ authenticator: auth, sessions, kv })
    const withStore = new AdminApi({ directory: routed, webAuth, sharing: () => w.sharing })
    try {
      await w.store.ensureAccount(ldap.account)
      const res = await withStore.handle(
        new Request(`${ORIGIN}/api/v1/directory/principals/${encodeURIComponent(ldap.id)}`, {
          method: 'DELETE',
          headers: { authorization: `Bearer ${tokens.root}` },
        }),
      )
      assert.deepEqual([res.status, ((await res.json()) as { type: string }).type], [405, 'read-only-directory'])
      assert.ok((await collect(w.parts.driver.accounts())).includes(ldap.account))
    } finally {
      await w.close()
    }
  })
})

describe('masked addresses', () => {
  test('an admin lists a user’s masked addresses and disables or enables one; the domain setting', async () => {
    const user = (await f.dir.lookup('user'))?.id as PrincipalId
    const m = await f.dir.masked.create(user, { createdBy: 'test', state: 'enabled', description: 'Shop' })
    const listed = await call('ta', 'GET', `directory/principals/${user}/masked`)
    assert.deepEqual(
      listed.json?.items?.map((x) => [x.email, x.state, x.description]),
      [[m.email, 'enabled', 'Shop']],
    )
    const off = await call('ta', 'PATCH', `directory/principals/${user}/masked/${m.id}`, { state: 'disabled' })
    assert.deepEqual([off.status, off.json?.state], [200, 'disabled'])
    assert.equal(
      (await call('root', 'PATCH', `directory/principals/${user}/masked/${m.id}`, { state: 'enabled' })).json?.state,
      'enabled',
    )
    for (const state of ['deleted', 'pending', undefined])
      assert.equal((await call('ta', 'PATCH', `directory/principals/${user}/masked/${m.id}`, { state })).status, 400)
    assert.equal(
      (await call('ta', 'PATCH', `directory/principals/${user}/masked/nope`, { state: 'disabled' })).status,
      404,
    )
    const stranger = (await f.dir.lookup('stranger'))?.id as PrincipalId
    assert.equal((await call('ta', 'GET', `directory/principals/${stranger}/masked`)).status, 404)
    assert.equal((await call('user', 'GET', `directory/principals/${user}/masked`)).status, 403)
    const domain = await call('ta', 'PUT', 'directory/domains/acme.example', { maskedEmail: false })
    assert.equal(domain.json?.maskedEmail, false)
    assert.equal((await call('ta', 'PUT', 'directory/domains/acme.example', {})).json?.maskedEmail, undefined)
  })
})
