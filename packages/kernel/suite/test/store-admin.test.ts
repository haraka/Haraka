import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { directoryServiceRef } from '#auth'
import type { AccountId, PrincipalId } from 'haraka/core'
import { kvServiceRef } from 'haraka/core'
import { filesServiceRef } from '#files'
import { storeServiceRef } from '#store'
import { ApiClient } from '../src/admin-ui/api.ts'
import { AuthClient } from '../src/admin-ui/auth.ts'
import { DirectoryApi } from '../src/admin-ui/directory.ts'
import { cookieFetch } from './admin-ui/support/http.ts'
import { seed, TENANT_ADMIN, USER } from './admin-ui/support/seed.ts'
import { OPERATOR, type Suite, startSuite } from './admin-ui/support/server.ts'
import { boxId, input, message } from '../../../../conformance/store/kit.ts'

const TOKEN = 't0k3n'
const OTHER_ADMIN = { username: 'boss@globex.test', password: 'globex-password' }
const SYSTEM = { protocol: 'system', principal: null, session: null } as const

let suite: Suite
let kv: ReturnType<typeof kvOf>
const kvOf = (s: Suite) => s.server.services.get(kvServiceRef)

before(async () => {
  suite = await startSuite({ adminToken: TOKEN })
  await seed(suite.url)
  const f = cookieFetch(suite.url)
  const auth = new AuthClient(`${suite.url}/auth`, f)
  await auth.login(OPERATOR)
  const dir = new DirectoryApi(new ApiClient({ base: `${suite.url}/api/v1`, csrf: auth.csrf, fetch: f }))
  await dir.putTenant({ id: 'globex', name: 'Globex' })
  await dir.putDomain({ name: 'globex.test', tenant: 'globex', kind: 'local' })
  await dir.createPrincipal({
    name: OTHER_ADMIN.username,
    emails: [OTHER_ADMIN.username],
    tenant: 'globex',
    roles: ['tenant-admin'],
    password: OTHER_ADMIN.password,
  })
  kv = kvOf(suite)
})
after(async () => {
  await suite?.close()
})

const get = (path: string, headers: Record<string, string> = {}) => fetch(`${suite.url}${path}`, { headers })
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

async function sessionOf(who: { username: string; password: string }): Promise<Record<string, string>> {
  const res = await fetch(`${suite.url}/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(who),
  })
  assert.equal(res.status, 200)
  return bearer(((await res.json()) as { access_token: string }).access_token)
}

/** The account of a principal made by `seed`, with a quota when asked. */
async function accountOf(
  name: string,
  storage: number | null = null,
): Promise<{ id: PrincipalId; account: AccountId }> {
  const admin = suite.server.services.get(directoryServiceRef).admin
  const found = await suite.server.services.get(directoryServiceRef).lookup(name)
  const principal = found as NonNullable<typeof found>
  if (storage !== null)
    await admin?.upsertPrincipal({ ...principal, quota: { storage, messages: null, mailboxes: null } })
  assert.ok(principal.account, `${name} has an account`)
  return { id: principal.id, account: principal.account as AccountId }
}

describe('GET /api/v1/store/usage/<principal>', () => {
  it('reports the pool, the mail and the files of the principal', async () => {
    const { id, account } = await accountOf(USER.username)
    const store = suite.server.services.get(storeServiceRef)
    await store.ensureAccount(account)
    const mail = await store.open(account)
    const inbox = await boxId(mail, 'INBOX')
    await mail.append(inbox, [await input(mail, message(1))], { protocol: 'admin', session: null })
    const mailBytes = (await mail.quota())[0]?.resources.get('STORAGE')?.usage as number
    await mail.close()
    const files = await suite.server.services.get(filesServiceRef).open(account)
    const root = await files.root()
    await files.put({ parent: root.id, name: 'a.txt' }, new Blob(['12345']).stream(), { origin: SYSTEM })
    await files.mkdir(root.id, 'dir', { onExists: 'fail', origin: SYSTEM, atomic: true })

    const res = await get(`/api/v1/store/usage/${id}`, bearer(TOKEN))
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), {
      used: mailBytes + 5,
      limit: null,
      mail: { bytes: mailBytes, messages: 1 },
      files: { bytes: 5, nodes: 2 },
      maxNodes: 1_000_000,
    })
  })

  it('shows the directory limit, and zeros for an account the store has not created', async () => {
    const { id } = await accountOf(TENANT_ADMIN.username, 5000)
    const res = await get(`/api/v1/store/usage/${id}`, bearer(TOKEN))
    assert.deepEqual(await res.json(), {
      used: 0,
      limit: 5000,
      mail: { bytes: 0, messages: 0 },
      files: { bytes: 0, nodes: 0 },
      maxNodes: 1_000_000,
    })
  })

  it('answers an operator, the admin of the principal’s tenant, 404 to another tenant’s admin, 403 to a user', async () => {
    const { id } = await accountOf(USER.username)
    const path = `/api/v1/store/usage/${id}`
    for (const [who, status] of [
      [await sessionOf(OPERATOR), 200],
      [await sessionOf(TENANT_ADMIN), 200],
      [await sessionOf(OTHER_ADMIN), 404],
      [await sessionOf(USER), 403],
      [{}, 401],
    ] as const) {
      const res = await get(path, who)
      assert.equal(res.status, status, JSON.stringify(who))
      await res.body?.cancel()
    }
  })

  it('is 404 for an unknown principal and for one without an account, and refuses other methods', async () => {
    const admin = suite.server.services.get(directoryServiceRef).admin
    const list = await admin?.upsertPrincipal({
      kind: 'group',
      name: 'noaccount@admin.test',
      tenant: null,
      account: null,
      emails: ['noaccount@admin.test'],
      disabled: false,
    })
    for (const [path, status] of [
      ['/api/v1/store/usage/nobody', 404],
      [`/api/v1/store/usage/${list?.id}`, 404],
      ['/api/v1/store/usage/', 404],
    ] as const) {
      const res = await get(path, bearer(TOKEN))
      assert.equal(res.status, status, path)
      await res.body?.cancel()
    }
    const post = await fetch(`${suite.url}/api/v1/store/usage/x`, { method: 'POST', headers: bearer(TOKEN) })
    assert.equal(post.status, 405)
    await post.body?.cancel()
  })
})

describe('the scheduled jobs', () => {
  it('GET maintenance reports both jobs; POST gc runs one and records it', async () => {
    const first = await get('/api/v1/store/maintenance', bearer(TOKEN))
    const idle = (await first.json()) as { gc: { intervalMs: number }; sweep: { intervalMs: number } }
    assert.deepEqual(idle, {
      gc: { lastRunAt: null, lastOkAt: null, lastError: null, intervalMs: 86_400_000 },
      sweep: { lastRunAt: null, lastOkAt: null, lastError: null, intervalMs: 3_600_000 },
    })
    const dry = await fetch(`${suite.url}/api/v1/store/gc?dryRun=true`, { method: 'POST', headers: bearer(TOKEN) })
    assert.deepEqual(await dry.json(), { removed: 0, bytes: 0, dryRun: true })
    assert.equal(
      ((await (await get('/api/v1/store/maintenance', bearer(TOKEN))).json()) as { gc: { lastRunAt: unknown } }).gc
        .lastRunAt,
      null,
    )
    const real = await fetch(`${suite.url}/api/v1/store/gc`, { method: 'POST', headers: bearer(TOKEN) })
    assert.deepEqual(await real.json(), { removed: 0, bytes: 0, dryRun: false })
    const after = (await (await get('/api/v1/store/maintenance', bearer(TOKEN))).json()) as {
      gc: { lastRunAt: number; lastOkAt: number; lastError: null }
    }
    assert.equal(typeof after.gc.lastRunAt, 'number')
    assert.equal(after.gc.lastOkAt >= after.gc.lastRunAt, true)
    assert.equal(after.gc.lastError, null)
  })

  it('is for operators: maintenance, gc and the todo count refuse a plain session and no credentials', async () => {
    for (const [method, path] of [
      ['GET', '/api/v1/store/maintenance'],
      ['POST', '/api/v1/store/gc'],
    ] as const) {
      for (const who of [await sessionOf(USER), await sessionOf(TENANT_ADMIN), {}]) {
        const res = await fetch(`${suite.url}${path}`, { method, headers: who })
        assert.ok(res.status === 401 || res.status === 403, `${method} ${path} ${res.status}`)
        await res.body?.cancel()
      }
    }
    const wrong = await fetch(`${suite.url}/api/v1/store/gc`, { method: 'GET', headers: bearer(TOKEN) })
    assert.equal(wrong.status, 405)
    await wrong.body?.cancel()
  })

  it('counts storage in the to-do list of an operator when a job failed, not in a tenant admin’s', async () => {
    const todo = async (who: Record<string, string>) =>
      (await (await get('/api/v1/todo', who)).json()) as { storage: number; total: number }
    const op = await sessionOf(OPERATOR)
    const before = await todo(op)
    assert.equal(before.storage, 0)
    const now = Date.now()
    await kv.set(
      'store.maintenance.sweep',
      JSON.stringify({ lastRunAt: now, lastOkAt: now - 1000, lastError: 'store process away' }),
    )
    assert.deepEqual(await todo(op), { ...before, storage: 1, total: before.total + 1 })
    const boss = await todo(await sessionOf(TENANT_ADMIN))
    assert.equal(boss.storage, 0)
    const ok = (await (await get('/api/v1/store/maintenance', bearer(TOKEN))).json()) as {
      sweep: { lastError: string }
    }
    assert.equal(ok.sweep.lastError, 'store process away')
    await kv.set('store.maintenance.sweep', JSON.stringify({ lastRunAt: now, lastOkAt: now, lastError: null }))
    assert.equal((await todo(op)).storage, 0)
    await kv.set(
      'store.maintenance.sweep',
      JSON.stringify({ lastRunAt: now, lastOkAt: now - 4 * 3_600_000, lastError: null }),
    )
    assert.equal((await todo(op)).storage, 1, 'no success within three intervals')
    await kv.delete('store.maintenance.sweep')
  })
})

describe('legal hold', () => {
  it('keeps the files of a held account, hidden, until the hold is released; then the sweep and the deletion follow', async () => {
    const admin = suite.server.services.get(directoryServiceRef).admin
    const p = await admin?.upsertPrincipal({
      kind: 'individual',
      name: 'held@admin.test',
      tenant: null,
      account: 'held-account' as AccountId,
      emails: ['held@admin.test'],
      disabled: false,
    })
    const account = p?.account as AccountId
    const files = suite.server.services.get(filesServiceRef)
    const store = await files.open(account)
    const root = await store.root()
    const { node } = await store.put({ parent: root.id, name: 'case.txt' }, new Blob(['evidence']).stream(), {
      origin: SYSTEM,
    })
    const operator = await sessionOf(OPERATOR)
    const hold = await fetch(`${suite.url}/api/v1/retention/holds`, {
      method: 'POST',
      headers: { ...operator, 'content-type': 'application/json' },
      body: JSON.stringify({ scope: { type: 'principal', principal: 'held@admin.test' }, reason: 'case 9' }),
    })
    assert.equal(hold.status, 201)
    const holdId = ((await hold.json()) as { id: string }).id

    await store.destroy([node.id], false, { onExists: 'fail', origin: SYSTEM, atomic: false })
    assert.deepEqual(await files.sweep(account), { purged: 0, freedBytes: 0 })
    assert.deepEqual(await store.get([node.id]), [])

    const refused = await fetch(`${suite.url}/api/v1/store/principals/${p?.id}/data`, {
      method: 'DELETE',
      headers: bearer(TOKEN),
    })
    assert.equal(refused.status, 409)
    await refused.body?.cancel()
    const listed = async () => {
      const out: AccountId[] = []
      for await (const page of files.accounts()) out.push(...page)
      return out
    }
    assert.ok((await listed()).includes(account), 'the refusal left the file rows')

    const release = await fetch(`${suite.url}/api/v1/retention/holds/${holdId}/release`, {
      method: 'POST',
      headers: operator,
    })
    assert.equal(release.status, 200)
    await release.body?.cancel()
    assert.deepEqual(await files.sweep(account), { purged: 1, freedBytes: 8 })
    const removed = await fetch(`${suite.url}/api/v1/store/principals/${p?.id}/data`, {
      method: 'DELETE',
      headers: bearer(TOKEN),
    })
    assert.equal(removed.status, 204)
    assert.equal((await listed()).includes(account), false, 'deleting the account removed its file rows')
  })
})
