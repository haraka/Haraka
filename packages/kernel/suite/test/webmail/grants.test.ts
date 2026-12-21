import assert from 'node:assert/strict'
import { after, before, describe, it, test } from 'node:test'
import { AuthClient } from '../../src/webmail/auth.ts'
import { GRANTS_URL, GrantsClient, type GrantsError, lastUsed, scopeWords } from '../../src/webmail/grants.ts'
import { fixture } from './support/fixture.ts'
import { type GroupwareServer, startGroupware, USER } from './support/groupware-server.ts'
import { cookieFetch } from './support/http.ts'
import { connectApp } from './support/oauth-app.ts'

test('scopes in plain words; last used as a relative time', () => {
  assert.deepEqual(scopeWords(['mail:read', 'mail:send', 'calendar:write', 'x:other', 'mail:read']), [
    'Read mail',
    'Send mail',
    'Change calendars',
    'x:other',
  ])
  assert.deepEqual(scopeWords(['files:read', 'files:write']), ['Read files', 'Change files'])
  const now = Date.parse('2026-11-30T12:00:00Z')
  assert.equal(lastUsed('2026-11-30T09:00:00Z', now, 'en'), 'today')
  assert.equal(lastUsed('2026-11-29T09:00:00Z', now, 'en'), 'yesterday')
  assert.equal(lastUsed('2026-11-20T12:00:00Z', now, 'en'), '10 days ago')
  assert.equal(lastUsed('2026-08-30T12:00:00Z', now, 'en'), '3 months ago')
  assert.equal(lastUsed('2024-11-01T12:00:00Z', now, 'en'), '2 years ago')
  assert.equal(lastUsed('never', now, 'en'), 'unknown')
})

describe('GrantsClient against the real server (auth OAuth grants, mcp resource)', () => {
  let server: GroupwareServer
  before(async () => {
    server = await startGroupware()
  })
  after(() => server?.close())

  /** A browser session: cookie jar, and the Origin header a browser adds to a DELETE. */
  const browser = async () => {
    const jar = cookieFetch()
    const f: typeof fetch = (input, init = {}) => {
      const headers = new Headers(init.headers)
      headers.set('origin', server.url)
      return jar(input, { ...init, headers })
    }
    const auth = new AuthClient(`${server.url}/auth`, { fetch: f })
    await auth.login(USER.username, USER.password)
    return new GrantsClient({ url: `${server.url}${GRANTS_URL}`, fetch: f, headers: auth.headers })
  }

  it('lists the connected apps and disconnects one', async () => {
    const grants = await browser()
    assert.deepEqual(await grants.list(), [])
    await connectApp(server.url, USER, 'Claude Desktop', ['mail:read', 'calendar:read'])
    await connectApp(server.url, USER, 'Notes Bot', ['contacts:write'])
    const list = (await grants.list()) ?? []
    assert.deepEqual(
      list.map((g) => [g.client, g.scopes]),
      [
        ['Notes Bot', ['contacts:write']],
        ['Claude Desktop', ['mail:read', 'calendar:read']],
      ],
    )
    assert.ok(Date.parse(list[0]?.lastUsedAt ?? '') > 0)
    assert.deepEqual(
      list.map((g) => g.historyDays),
      [90, 90],
    )
    await grants.revoke(list[0]?.id as string)
    await grants.revoke(list[0]?.id as string)
    assert.deepEqual(
      ((await grants.list()) ?? []).map((g) => g.client),
      ['Claude Desktop'],
    )
  })

  it('needs a session; a refused delete is an error', async () => {
    const anonymous = new GrantsClient({ url: `${server.url}${GRANTS_URL}`, headers: () => ({}) })
    await assert.rejects(anonymous.list(), (err: GrantsError) => err.status === 401)
    await assert.rejects(anonymous.revoke('g1'), (err: GrantsError) => err.status === 401)
  })
})

test('a server without the grants API', async () => {
  const f = await fixture(1)
  try {
    const grants = new GrantsClient({ url: `${f.url}${GRANTS_URL}/`, fetch: f.fetch, headers: () => ({}) })
    assert.equal(await grants.list(), null)
  } finally {
    await f.close()
  }
})
