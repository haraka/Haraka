import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { waitFor } from '@haraka/testing'
import { reverseName } from '#onboard'
import type { ApiError } from '../../src/admin-ui/api.ts'
import type { Principal } from '../../src/admin-ui/directory.ts'
import { AdminSession } from '../../src/admin-ui/session.ts'
import type { TodoCounts } from '../../src/admin-ui/todo.ts'
import { cookieFetch } from './support/http.ts'
import { seed, TENANT, TENANT_ADMIN, USER } from './support/seed.ts'
import { ME, OPERATOR, SERVER_IP, type Suite, startSuite } from './support/server.ts'
import { sendMail } from './support/smtp.ts'

// `GET /api/v1/todo`, the to-do counts of the admin UI's navigation and the webmail's admin link, against the real
// server (s-auth, lists, onboard). ACME is off here, so no certificate order can fail.
let suite: Suite

before(async () => {
  suite = await startSuite()
  await seed(suite.url)
})
after(async () => {
  await suite?.close()
})

const config = () => ({ authUrl: `${suite.url}/auth`, apiUrl: `${suite.url}/api/v1` })
const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const todo = (s: AdminSession) => s.todo.counts()
/** The other test in this file holds posts too, on lists of its own. */
const withoutLists = ({ heldLists: _, ...counts }: TodoCounts) => counts

async function signedIn(who: { username: string; password: string }): Promise<AdminSession> {
  const s = new AdminSession(config(), cookieFetch(suite.url))
  await s.signIn(who.username, who.password)
  assert.equal(s.state.status, 'ready', s.state.error ?? '')
  return s
}

const deepEqualCounts = (a: unknown, b: unknown): boolean => {
  try {
    assert.deepEqual(a, b)
    return true
  } catch {
    return false
  }
}

/** A moderated list of the operator's; its next post is held. */
async function moderatedList(s: AdminSession): Promise<Principal> {
  const name = `${unique('held')}@admin.test`
  const list = await s.directory.createPrincipal({ kind: 'list', name, emails: [name] })
  await s.lists.put(list.id, { post: 'moderated' })
  return list
}

/** A post to `list` from a new account, over submission; delivery from the queue is asynchronous. */
async function holdPost(s: AdminSession, list: Principal): Promise<void> {
  const sender = `${unique('poster')}@admin.test`
  await s.directory.createPrincipal({ name: sender, emails: [sender], password: 'poster-password-1' })
  await sendMail({
    port: suite.smtp.submission,
    from: sender,
    to: [list.emails[0] as string],
    auth: { username: sender, password: 'poster-password-1' },
    data: `From: <${sender}>\r\nTo: <${list.emails[0]}>\r\nSubject: Read me\r\n\r\nHello.\r\n.`,
  })
}

test('an operator counts held posts and failing DNS checks; each clears once dealt with', async () => {
  const s = await signedIn(OPERATOR)
  // the counts are of the whole server, and the other test in this file shares it: assert on the change from a baseline
  const base = await todo(s)

  const list = await moderatedList(s)
  await holdPost(s, list)
  await waitFor(async () => (await todo(s)).lists > base.lists, 'the held post counted', { intervalMs: 50 })
  const address = list.emails[0] as string
  const heldLists = [...base.heldLists, { list: list.id, address, held: 1 }].toSorted((a, b) =>
    a.address.localeCompare(b.address),
  )
  assert.deepEqual(await todo(s), { ...base, lists: base.lists + 1, heldLists, total: base.total + 1 })
  const [held] = (await s.lists.list(list.id)).held
  await s.lists.decide(list.id, held?.id as string, 'reject')
  await waitFor(async () => (await todo(s)).lists === base.lists, 'the decision counted', { intervalMs: 50 })

  const domain = `${unique('todo')}.test`
  await s.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await s.onboard.generateDkim(domain, 'ed25519-sha256')
  assert.equal((await s.onboard.doctor(domain)).ok, false)
  const dns1 = { ...base, dns: base.dns + 1, total: base.total + 1 }
  await waitFor(async () => deepEqualCounts(await todo(s), dns1), 'the failing domain counted', {
    intervalMs: 50,
  })
  for (const r of await s.onboard.records(domain)) suite.zone.publish(r.name, r.type, r.value)
  suite.zone.publish(reverseName(SERVER_IP), 'PTR', ME)
  assert.equal((await s.onboard.doctor(domain)).ok, true)
  await waitFor(async () => deepEqualCounts(await todo(s), base), 'the fixed domain no longer counted', {
    intervalMs: 50,
  })
  await s.directory.deleteDomain(domain)
})

test("a tenant admin counts its own tenant's failing domains, never held posts; a plain user gets 403, no session 401", async () => {
  const op = await signedIn(OPERATOR)
  // the count is of every held post, and the test above may still be finishing with its own: assert on the change
  const before = await todo(op)
  const list = await moderatedList(op)
  await holdPost(op, list)
  const other = `${unique('other')}.test`
  await op.directory.putTenant({ id: 'globex', name: 'Globex' })
  await op.directory.putDomain({ name: other, tenant: 'globex', kind: 'local' })
  for (const d of [TENANT.domain, other]) assert.equal((await op.onboard.doctor(d)).ok, false)
  await waitFor(async () => (await todo(op)).lists > before.lists, 'the held post counted', { intervalMs: 50 })
  const { heldLists, ...counts } = await todo(op)
  assert.deepEqual(counts, { ...withoutLists(before), lists: before.lists + 1, dns: 2, total: before.lists + 3 })
  assert.deepEqual(
    heldLists.find((l) => l.list === list.id),
    { list: list.id, address: list.emails[0], held: 1 },
  )

  const boss = await signedIn(TENANT_ADMIN)
  assert.deepEqual(await todo(boss), {
    lists: 0,
    heldLists: [],
    dns: 1,
    certificates: 0,
    blocklists: 0,
    storage: 0,
    password: 0,
    video: 0,
    videoPages: [],
    total: 1,
  })

  // a domain deleted since its last check stops counting
  await op.directory.deleteDomain(other)
  assert.deepEqual(withoutLists(await todo(op)), {
    ...withoutLists(before),
    lists: before.lists + 1,
    dns: 1,
    total: before.lists + 2,
  })

  const user = await signedIn(USER)
  await assert.rejects(todo(user), (e: ApiError) => e.status === 403 && e.type === 'forbidden')
  const anonymous = new AdminSession(config(), cookieFetch(suite.url))
  await assert.rejects(todo(anonymous), (e: ApiError) => e.status === 401)
})

test('held posts are counted per list, in address order', async () => {
  const s = await signedIn(OPERATOR)
  const [a, b] = [await moderatedList(s), await moderatedList(s)]
  await holdPost(s, b)
  await holdPost(s, a)
  const mine = (t: TodoCounts) => t.heldLists.filter((h) => h.list === a.id || h.list === b.id)
  await waitFor(async () => mine(await todo(s)).length === 2, 'both lists counted', { intervalMs: 50 })
  const expected = [a, b]
    .map((l) => ({ list: l.id, address: l.emails[0] as string, held: 1 }))
    .toSorted((x, y) => x.address.localeCompare(y.address))
  assert.deepEqual(mine(await todo(s)), expected)
  for (const l of [a, b]) {
    const [held] = (await s.lists.list(l.id)).held
    await s.lists.decide(l.id, held?.id as string, 'reject')
  }
})
