import assert from 'node:assert/strict'
import { test } from 'node:test'
import { closedPort } from '@haraka/testing'
import { SIGN_IN_HINT } from '../../src/auth/web/sign-in-hint.ts'
import { AuthClient, AuthError } from '../../src/webmail/auth.ts'
import { JmapError } from '../../src/webmail/jmap/client.ts'
import { formatRoute, parseRoute } from '../../src/webmail/routes.ts'
import {
  fromUtcDate,
  getVacation,
  setVacation,
  supportsVacation,
  toUtcDate,
  updateIdentity,
} from '../../src/webmail/state/settings.ts'
import { cookieFetch } from './support/http.ts'
import { fixture } from './support/fixture.ts'
import { inZone } from './support/zone.ts'

test('identity and vacation settings round trip through JMAP', async () => {
  const f = await fixture(1)
  try {
    const id = [...f.fake.account().identities.keys()][0] as string
    await updateIdentity(f.client, id, {
      name: 'Alice B',
      textSignature: 'sig',
      htmlSignature: '<p>sig</p>',
      replyTo: [{ name: null, email: 'r@x.org' }],
      bcc: [{ name: 'Archive', email: 'archive@x.org' }],
    })
    const stored = f.fake.account().identities.get(id)
    assert.equal(stored?.textSignature, 'sig')
    assert.equal(stored?.htmlSignature, '<p>sig</p>')
    assert.deepEqual(stored?.bcc, [{ name: 'Archive', email: 'archive@x.org' }])
    await updateIdentity(f.client, id, { bcc: null })
    assert.equal(f.fake.account().identities.get(id)?.bcc, null)
    await assert.rejects(
      updateIdentity(f.client, 'nope', { name: 'x' }),
      (e: unknown) => e instanceof JmapError && e.type === 'notFound',
    )
    assert.equal(supportsVacation(f.client), true)
    const v = await getVacation(f.client)
    assert.equal(v.isEnabled, false)
    await setVacation(f.client, {
      isEnabled: true,
      subject: 'Away',
      textBody: 'Back Monday',
      fromDate: '2026-12-01T00:00:00Z',
      toDate: null,
    })
    const after = await getVacation(f.client)
    assert.equal(after.isEnabled, true)
    assert.equal(after.subject, 'Away')
  } finally {
    await f.close()
  }
})

test('a server without VacationResponse', async () => {
  const f = await fixture(1, { vacation: false })
  try {
    assert.equal(supportsVacation(f.client), false)
    await assert.rejects(getVacation(f.client), (e: unknown) => e instanceof JmapError && e.type === 'unknownMethod')
  } finally {
    await f.close()
  }
})

test('getVacation with an empty list', async () => {
  const { JmapClient } = await import('../../src/webmail/jmap/client.ts')
  const client = new JmapClient({
    sessionUrl: 'http://x/s',
    fetch: async (url) =>
      url === 'http://x/s'
        ? Response.json({
            capabilities: { 'urn:ietf:params:jmap:core': { maxCallsInRequest: 8 } },
            accounts: {},
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'A' },
            apiUrl: '/api',
            downloadUrl: '/d',
            uploadUrl: '/u',
            eventSourceUrl: '/e',
            state: '1',
            username: 'u',
          })
        : Response.json({ methodResponses: [['VacationResponse/get', { list: [] }, 'c1']] }),
  })
  await assert.rejects(getVacation(client), /no VacationResponse/)
})

test('datetime-local conversions', () => {
  assert.equal(toUtcDate(''), null)
  assert.equal(toUtcDate('garbage'), null)
  assert.equal(fromUtcDate(null), '')
  assert.equal(fromUtcDate('2026-12-01T09:30:00Z', 0), '2026-12-01T09:30')
  assert.equal(fromUtcDate('2026-12-01T09:30:00Z', -60), '2026-12-01T10:30')
  inZone('Europe/Berlin', () => {
    assert.equal(toUtcDate('2026-12-01T09:30'), '2026-12-01T08:30:00Z')
    assert.equal(toUtcDate('2026-07-01T09:30'), '2026-07-01T07:30:00Z')
    // each date at its own offset, whatever the offset today
    assert.equal(fromUtcDate('2026-12-01T08:30:00Z'), '2026-12-01T09:30')
    assert.equal(fromUtcDate('2026-07-01T07:30:00Z'), '2026-07-01T09:30')
  })
})

test('AuthClient: session, login, CSRF header, logout', async () => {
  const f = await fixture(1)
  try {
    const auth = new AuthClient(`${f.url}/auth/`, { fetch: cookieFetch() })
    assert.equal(await auth.session(), null)
    assert.deepEqual(auth.headers(), {})
    await assert.rejects(
      auth.login('alice@example.com', 'wrong'),
      (e: unknown) => e instanceof AuthError && e.status === 401,
    )
    const s = await auth.login('alice@example.com', 'alice-password')
    assert.equal(s.username, 'alice@example.com')
    assert.equal(auth.current?.csrfToken, s.csrfToken)
    assert.deepEqual(auth.headers(), { 'x-csrf-token': s.csrfToken })
    assert.equal((await auth.session())?.csrfToken, s.csrfToken)
    await auth.logout()
    assert.equal(auth.current, null)
    assert.equal(await auth.session(), null)
    assert.equal(f.fake.sessions.size, 1)
    await assert.rejects(
      auth.login('carol@example.org', 'carol-password'),
      (e: unknown) => e instanceof AuthError && e.code === 'totp-required',
    )
    await assert.rejects(auth.login('carol@example.org', 'carol-password', '000000'), /Wrong password or code/)
    assert.equal((await auth.login('carol@example.org', 'carol-password', '123456')).username, 'carol@example.org')
  } finally {
    await f.close()
  }
})

test('AuthClient.login sends whether to keep the session; the default is not to', async () => {
  const bodies: Record<string, unknown>[] = []
  const auth = new AuthClient('/auth', {
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return Response.json({ username: 'a', csrfToken: 'c' })
    },
  })
  await auth.login('a', 'b')
  await auth.login('a', 'b', undefined, true)
  await auth.login('a', 'b', '123456', false)
  assert.deepEqual(
    bodies.map((b) => b.remember),
    [false, true, false],
  )
})

test('AuthClient.signOutEverywhere posts with the session headers and forgets the session', async () => {
  const calls: { url: string; method: string; csrf: string | null }[] = []
  const auth = new AuthClient('/auth', {
    fetch: async (url, init) => {
      calls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        csrf: new Headers(init?.headers).get('x-csrf-token'),
      })
      if (String(url).endsWith('/login')) return Response.json({ username: 'ann@x.org', csrfToken: 'c1' })
      return new Response(null, { status: calls.length > 2 ? 403 : 204 })
    },
  })
  await auth.login('ann@x.org', 'pw')
  await auth.signOutEverywhere()
  assert.equal(auth.current, null)
  assert.deepEqual(calls[1], { url: '/auth/sign-out-everywhere', method: 'POST', csrf: 'c1' })
  await assert.rejects(auth.signOutEverywhere(), /Signing out everywhere failed \(403\)/)
})

test('AuthClient error statuses', async () => {
  const at = (status: number) => new AuthClient('/auth', { fetch: async () => new Response('{}', { status }) })
  // every failed sign-in carries the same hint, whatever the cause
  const hinted = (pattern: RegExp) => (e: unknown) =>
    e instanceof AuthError && pattern.test(e.message) && e.message.endsWith(`. ${SIGN_IN_HINT}`)
  await assert.rejects(at(429).login('a', 'b'), hinted(/^Too many attempts/))
  await assert.rejects(at(500).login('a', 'b'), hinted(/^Sign-in failed \(500\)/))
  await assert.rejects(at(403).login('a', 'b'), hinted(/^Wrong username/))
  await assert.rejects(
    new AuthClient('/auth', { fetch: async () => new Response('not json', { status: 401 }) }).login('a', 'b'),
    /Wrong username/,
  )
  await assert.rejects(at(502).session(), /answered 502/)
  await new AuthClient('/auth', { fetch: async () => Promise.reject(new Error('down')) }).logout()
  const real = new AuthClient(`http://127.0.0.1:${await closedPort()}/auth`)
  await assert.rejects(real.session())
  await assert.rejects(real.session(AbortSignal.abort()), { name: 'AbortError' })
})

test('AuthClient basic mode checks the JMAP session and sends Basic on every request', async () => {
  const seen: string[] = []
  const auth = new AuthClient('/auth', {
    mode: 'basic',
    sessionUrl: 'http://x/.well-known/jmap',
    fetch: async (url, init) => {
      const h = new Headers(init?.headers).get('authorization')
      seen.push(`${url} ${h}`)
      if (h === `Basic ${btoa('ann@x.org:pw✓'.replace('✓', '\u00e2\u009c\u0093'))}`) return Response.json({})
      return new Response('', { status: h?.includes('c2VydmVy') ? 500 : 401 })
    },
  })
  assert.equal(await auth.session(), null)
  await assert.rejects(auth.login('ann@x.org', 'wrong'), { message: `Wrong username or password. ${SIGN_IN_HINT}` })
  await assert.rejects(auth.login('server', 'x'), { message: `Sign-in failed (500). ${SIGN_IN_HINT}` })
  const s = await auth.login('ann@x.org', 'pw✓')
  assert.equal(s.username, 'ann@x.org')
  assert.deepEqual(auth.headers(), { authorization: `Basic ${btoa('ann@x.org:pw\u00e2\u009c\u0093')}` })
  assert.equal(await auth.session(), s)
  await auth.logout()
  assert.deepEqual(auth.headers(), {})
  assert.equal(await auth.session(), null)
  assert.ok(seen.every((x) => x.startsWith('http://x/.well-known/jmap ')))
  assert.equal(new AuthClient('/auth', { mode: 'basic' }).current, null)
})

test('routes', () => {
  assert.deepEqual(parseRoute(''), { kind: 'mail', mailboxId: null, search: '', thread: null })
  assert.deepEqual(parseRoute('#/mailbox/m1/thread/e%2F2'), {
    kind: 'mail',
    mailboxId: 'm1',
    search: '',
    thread: 'e/2',
  })
  assert.deepEqual(parseRoute('#/search/from%3Abob/thread/e1'), {
    kind: 'mail',
    mailboxId: null,
    search: 'from:bob',
    thread: 'e1',
  })
  assert.deepEqual(parseRoute('#/search'), { kind: 'mail', mailboxId: null, search: '', thread: null })
  assert.deepEqual(parseRoute('#/settings/vacation'), { kind: 'settings', tab: 'vacation' })
  assert.deepEqual(parseRoute('#/mailbox/m/thread'), { kind: 'mail', mailboxId: 'm', search: '', thread: null })
  assert.deepEqual(parseRoute('#/scheduled'), { kind: 'scheduled' })
  assert.equal(formatRoute({ kind: 'scheduled' }), '#/scheduled')
  assert.deepEqual(parseRoute('#/settings'), { kind: 'settings', tab: '' })
  assert.deepEqual(parseRoute('#/calendar'), { kind: 'calendar', view: 'week', date: '' })
  assert.deepEqual(parseRoute('#/calendar/month/2026-12-01'), { kind: 'calendar', view: 'month', date: '2026-12-01' })
  assert.deepEqual(parseRoute('#/calendar/year/soon'), { kind: 'calendar', view: 'week', date: '' })
  assert.equal(formatRoute({ kind: 'calendar', view: 'day', date: '2026-12-01' }), '#/calendar/day/2026-12-01')
  assert.equal(formatRoute({ kind: 'calendar', view: 'agenda', date: '' }), '#/calendar/agenda')
  assert.deepEqual(parseRoute('#/contacts'), { kind: 'contacts', card: null })
  assert.deepEqual(parseRoute('#/contacts/c%2F1'), { kind: 'contacts', card: 'c/1' })
  assert.equal(formatRoute({ kind: 'contacts', card: 'c/1' }), '#/contacts/c%2F1')
  assert.equal(formatRoute({ kind: 'contacts', card: null }), '#/contacts')
  assert.deepEqual(parseRoute('#/mailbox/%E0%A4%A'), { kind: 'mail', mailboxId: '%E0%A4%A', search: '', thread: null })
  assert.equal(formatRoute({ kind: 'settings', tab: '' }), '#/settings')
  assert.equal(formatRoute({ kind: 'settings', tab: 'a b' }), '#/settings/a%20b')
  assert.equal(formatRoute({ kind: 'mail', mailboxId: null, search: '', thread: null }), '#/')
  assert.equal(formatRoute({ kind: 'mail', mailboxId: null, search: '', thread: 't' }), '#/mailbox//thread/t')
  assert.deepEqual(parseRoute('#/mailbox//thread/t'), { kind: 'mail', mailboxId: null, search: '', thread: 't' })
  assert.equal(formatRoute({ kind: 'mail', mailboxId: 'm', search: 'a/b', thread: 't' }), '#/search/a%2Fb/thread/t')
  assert.equal(formatRoute({ kind: 'mail', mailboxId: 'm', search: '', thread: null }), '#/mailbox/m')
  for (const r of [
    { kind: 'mail', mailboxId: 'm', search: '', thread: 'x' },
    { kind: 'mail', mailboxId: null, search: 'q', thread: null },
  ] as const)
    assert.deepEqual(parseRoute(formatRoute(r)), r)
  // another account's mail, calendar and contacts (RFC 9670 §1.4)
  const shared = { kind: 'mail', mailboxId: 'm1', search: '', thread: 'e1', account: 'A1' } as const
  assert.equal(formatRoute(shared), '#/account/A1/mailbox/m1/thread/e1')
  assert.deepEqual(parseRoute(formatRoute(shared)), shared)
  assert.equal(formatRoute({ kind: 'mail', mailboxId: null, search: '', thread: null, account: 'A1' }), '#/account/A1')
  assert.deepEqual(parseRoute('#/account/A1'), {
    kind: 'mail',
    mailboxId: null,
    search: '',
    thread: null,
    account: 'A1',
  })
  assert.deepEqual(parseRoute('#/account/A1/calendar/month'), {
    kind: 'calendar',
    view: 'month',
    date: '',
    account: 'A1',
  })
  assert.equal(formatRoute({ kind: 'contacts', card: null, account: 'A 1' }), '#/account/A%201/contacts')
  assert.deepEqual(parseRoute('#/account/A1/settings/delegation'), { kind: 'settings', tab: 'delegation' })
  assert.deepEqual(parseRoute('#/account/'), { kind: 'mail', mailboxId: null, search: '', thread: null })
})

test('passkey sign-in: options with and without a name, the session, "keep me signed in", a refused key', async () => {
  const bodies: Record<string, unknown> = {}
  const answers: Record<string, Response> = {}
  const client = (mode: 'cookie' | 'basic' = 'cookie') =>
    new AuthClient('/auth', {
      mode,
      fetch: async (url, init) => {
        const path = String(url).replace('/auth', '')
        bodies[path] = JSON.parse(String(init?.body))
        return answers[path]?.clone() ?? new Response(null, { status: 500 })
      },
    })
  const options = {
    challenge: 'AA',
    rpId: 'localhost',
    timeout: 1,
    userVerification: 'preferred',
    allowCredentials: [],
  }
  const credential = { id: 'k', response: { clientDataJSON: 'e30' } }
  answers['/webauthn/login/options'] = Response.json(options)
  answers['/webauthn/login'] = Response.json({ username: 'alice@x.test', csrfToken: 'tok' })

  const auth = client()
  assert.equal(auth.passkeys, true)
  assert.deepEqual(await auth.passkeyLoginOptions(), options)
  assert.deepEqual(bodies['/webauthn/login/options'], {})
  await auth.passkeyLoginOptions('alice@x.test')
  assert.deepEqual(bodies['/webauthn/login/options'], { username: 'alice@x.test' })

  assert.equal(auth.current, null)
  assert.deepEqual(await auth.passkeyLogin(credential, true), { username: 'alice@x.test', csrfToken: 'tok' })
  assert.deepEqual(bodies['/webauthn/login'], { credential, remember: true })
  assert.equal(auth.headers()['x-csrf-token'], 'tok')
  await auth.passkeyLogin(credential)
  assert.deepEqual(bodies['/webauthn/login'], { credential, remember: false })

  answers['/webauthn/login'] = Response.json({ type: 'bad-credentials' }, { status: 401 })
  const refused = await client()
    .passkeyLogin(credential)
    .catch((e: unknown) => e)
  assert.ok(refused instanceof AuthError)
  assert.match(refused.message, /^That passkey was not accepted\. /)
  assert.equal(refused.status, 401)

  answers['/webauthn/login'] = new Response(null, { status: 429 })
  await assert.rejects(client().passkeyLogin(credential), /Too many attempts/)

  assert.equal(client('basic').passkeys, false)
})
