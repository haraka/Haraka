import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { AdminApi, SessionStore, SqlKeyValueStore, WebAuth } from '@haraka/auth'
import type { DomainName, TenantId } from '@haraka/core'
import { authenticator, type Fixture, fixture } from './support.ts'

// A tenant admin's input must stay inside its tenant (addresses, login names, members), and no login
// may name two principals.
let f: Fixture
let api: AdminApi
const tokens: Record<string, string> = {}

before(async () => {
  f = await fixture()
  const kv = new SqlKeyValueStore(f.db)
  const sessions = new SessionStore({ kv, idleMs: 3_600_000, absoluteMs: 86_400_000 })
  const { auth } = authenticator(f.dir, { tokens: [sessions.verifier()] })
  const webAuth = new WebAuth({ authenticator: auth, sessions, kv, cookieMaxAgeSeconds: 3600 })
  api = new AdminApi({ directory: f.dir, webAuth })
  const admin = f.dir.admin
  await admin.upsertTenant({ id: 'acme' as TenantId, name: 'Acme' })
  await admin.upsertTenant({ id: 'other' as TenantId, name: 'Other' })
  await admin.upsertDomain({ name: 'acme.example' as DomainName, tenant: 'acme' as TenantId, kind: 'local' })
  await admin.upsertDomain({ name: 'other.example' as DomainName, tenant: 'other' as TenantId, kind: 'local' })
  for (const [name, tenant, roles, email] of [
    ['ta', 'acme', ['tenant-admin'], 'ta@acme.example'],
    ['user', 'acme', [], 'user@acme.example'],
    ['stranger', 'other', [], 'stranger@other.example'],
  ] as const) {
    const p = await admin.upsertPrincipal({
      kind: 'individual',
      name,
      tenant: tenant as TenantId,
      account: null,
      emails: [email],
      disabled: false,
      roles: [...roles],
    })
    await admin.setPassword(p.id, `${name}-password`)
    const session = { principal: p.id, username: name, credential: 'password', mechanism: 'PASSWORD' } as const
    tokens[name] = (await sessions.create(session, 'bearer')).token
  }
})
after(() => f.close())

const call = async (who: string, method: string, path: string, body?: unknown) => {
  const res = await api.handle(
    new Request(`https://admin.example.com/api/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${tokens[who]}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  )
  const text = await res.text()
  return { status: res.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : null }
}

describe('tenant admin input stays inside its tenant', () => {
  test("an address in another tenant's domain: not on create, not on update", async () => {
    const created = await call('ta', 'POST', 'directory/principals', {
      name: 'mallory',
      emails: ['mallory@acme.example', 'ceo@other.example'],
    })
    assert.equal(created.status, 403)
    assert.equal((await f.dir.resolveAddress('ceo@other.example')).type, 'unknown')
    const user = await f.dir.lookup('user')
    const patched = await call('ta', 'PATCH', `directory/principals/${user?.id}`, {
      emails: ['user@acme.example', 'postmaster@other.example'],
    })
    assert.equal(patched.status, 403)
    assert.equal((await f.dir.resolveAddress('postmaster@other.example')).type, 'unknown')
  })

  test("a login name in another tenant's domain", async () => {
    const r = await call('ta', 'POST', 'directory/principals', {
      name: 'boss@other.example',
      password: 'long-password',
    })
    assert.equal(r.status, 403)
    assert.equal(await f.dir.lookup('boss@other.example'), null)
  })

  test('members from another tenant', async () => {
    const stranger = await f.dir.lookup('stranger')
    const r = await call('ta', 'POST', 'directory/principals', {
      kind: 'group',
      name: 'grp@acme.example',
      members: [stranger?.id],
    })
    assert.equal(r.status, 404)
  })

  test('its own domains, members and an unchanged foreign address set by an operator still work', async () => {
    const user = await f.dir.lookup('user')
    const group = await call('ta', 'POST', 'directory/principals', {
      kind: 'group',
      name: 'team@acme.example',
      emails: ['team@acme.example'],
      members: [user?.id],
    })
    assert.equal(group.status, 201)
    await f.dir.admin.upsertPrincipal({
      ...(user as NonNullable<typeof user>),
      emails: ['user@acme.example', 'user-alias@other.example'],
    })
    const patched = await call('ta', 'PATCH', `directory/principals/${user?.id}`, { displayName: 'User' })
    assert.equal(patched.status, 200)
    assert.deepEqual(patched.json?.emails, ['user@acme.example', 'user-alias@other.example'])
  })
})

describe('no login names two principals (every caller, operators too)', () => {
  test("a name equal to another principal's address is refused", async () => {
    await assert.rejects(
      f.dir.admin.upsertPrincipal({
        kind: 'individual',
        name: 'stranger@other.example',
        tenant: 'acme' as TenantId,
        account: null,
        emails: [],
        disabled: false,
      }),
      { code: 'DIRECTORY_CONFLICT' },
    )
    assert.equal((await f.dir.lookup('stranger@other.example'))?.name, 'stranger')
  })

  test("an address equal to another principal's name is refused; its own name is fine", async () => {
    const named = await f.dir.admin.upsertPrincipal({
      kind: 'individual',
      name: 'carol@acme.example',
      tenant: 'acme' as TenantId,
      account: null,
      emails: [],
      disabled: false,
    })
    assert.equal(named.name, 'carol@acme.example')
    const own = await f.dir.admin.upsertPrincipal({ ...named, emails: ['carol@acme.example'] })
    assert.deepEqual(own.emails, ['carol@acme.example'])
    await f.dir.admin.upsertPrincipal({ ...named, emails: [] })
    await assert.rejects(
      f.dir.admin.upsertPrincipal({
        kind: 'individual',
        name: 'dave',
        tenant: 'acme' as TenantId,
        account: null,
        emails: ['carol@acme.example'],
        disabled: false,
      }),
      { code: 'DIRECTORY_CONFLICT' },
    )
  })
})
