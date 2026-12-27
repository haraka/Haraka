import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { migrate, openSqliteDb, SqlDirectory } from '#auth'
import type { DomainName, PrincipalId } from 'haraka/core'
import { MASKED_EMAIL_CAPABILITY } from '../../src/jmap/masked.ts'
import { clientName, webAuthenticator } from '../../src/jmap/service.ts'
import { tokenAuthenticator } from '../../src/jmap/index.ts'
import { ALICE, BOB, type Harness, harness, type Json, only, USING } from './support.ts'

const A = ALICE.accountId
const MASKED = [...USING, MASKED_EMAIL_CAPABILITY]

/** Fastmail's MaskedEmail JMAP extension, as its public documentation describes it, over the SQL directory. */
describe('MaskedEmail', () => {
  let h: Harness
  let dir: SqlDirectory
  const db = openSqliteDb(':memory:')
  before(async () => {
    await migrate(db)
    dir = new SqlDirectory({ db })
    await dir.admin.upsertDomain({ name: 'example.com' as DomainName, tenant: null, kind: 'local' })
    const alice = await dir.admin.upsertPrincipal({
      // the id the test sharing directory gives ALICE
      id: `jmap:${A}` as PrincipalId,
      kind: 'individual',
      name: 'alice',
      tenant: null,
      account: A,
      emails: ['alice@example.com'],
      disabled: false,
    })
    const principal = { ...ALICE, principalId: alice.id, client: 'ACME Password Manager' }
    h = await harness({
      server: {
        masked: () => dir.masked,
        authenticate: tokenAuthenticator(
          new Map([
            ['alice-token', principal],
            ['bob-token', BOB],
          ]),
        ),
      },
    })
  })
  after(async () => {
    await h.close()
    await db.close()
  })

  const call = (calls: unknown[][], token?: string) => h.call(calls, { using: MASKED, ...(token ? { token } : {}) })
  const create = async (obj: Json) => {
    const r = only(await call([['MaskedEmail/set', { accountId: A, create: { k: obj } }, 's']]))
    return r.created?.k ?? r.notCreated.k
  }

  it('is advertised under its published capability URN, in the user’s own account', async () => {
    const session = (await (await h.fetch('/jmap/session')).json()) as Json
    assert.deepEqual(session.capabilities[MASKED_EMAIL_CAPABILITY], {})
    assert.deepEqual(session.accounts[A].accountCapabilities[MASKED_EMAIL_CAPABILITY], {})
    assert.equal(session.primaryAccounts[MASKED_EMAIL_CAPABILITY], A)
  })

  it('create: the server sets email, createdBy (the client), createdAt; emailPrefix is create-only', async () => {
    const m = await create({
      state: 'enabled',
      forDomain: 'https://www.example.com',
      description: 'Example shop',
      url: 'acme://entry/42',
      emailPrefix: 'shop',
    })
    assert.match(m.email, /^shop\d{2,3}@example\.com$/)
    assert.deepEqual(
      { ...m, id: '', email: '', createdAt: '' },
      {
        id: '',
        email: '',
        state: 'enabled',
        forDomain: 'https://www.example.com',
        description: 'Example shop',
        lastMessageAt: null,
        createdAt: '',
        createdBy: 'ACME Password Manager',
        url: 'acme://entry/42',
      },
    )
    assert.match(m.createdAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/)
    const got = only(await call([['MaskedEmail/get', { accountId: A, ids: null }, 'g']]))
    assert.deepEqual(
      got.list.find((x: Json) => x.id === m.id),
      m,
    )
    const some = only(
      await call([['MaskedEmail/get', { accountId: A, ids: [m.id, 'nope'], properties: ['email'] }, 'g']]),
    )
    assert.deepEqual(some.list, [{ id: m.id, email: m.email }])
    assert.deepEqual(some.notFound, ['nope'])
  })

  it('create: pending by default, words and digits; server-set or bad properties are refused', async () => {
    const m = await create({})
    assert.match(m.email, /^[a-z]+\.[a-z]+\d{2,3}@example\.com$/)
    assert.deepEqual([m.state, m.description, m.forDomain, m.url], ['pending', '', '', null])
    assert.deepEqual(await create({ email: 'x@example.com', createdBy: 'me' }), {
      type: 'invalidProperties',
      description: 'server-set or unknown',
      properties: ['email', 'createdBy'],
    })
    assert.deepEqual((await create({ emailPrefix: 'Bad-Prefix' })).properties, ['emailPrefix'])
    assert.deepEqual((await create({ state: 'deleted' })).properties, ['state'])
    assert.deepEqual((await create({ description: 42 })).properties, ['description'])
  })

  it('update: state, description, url and forDomain; never back to pending; immutable fields refused', async () => {
    const m = await create({ state: 'enabled' })
    const set = (update: Json) => call([['MaskedEmail/set', { accountId: A, update }, 's']])
    const r = only(
      await set({ [m.id]: { state: 'disabled', description: 'Old shop', url: null, forDomain: 'https://a.example' } }),
    )
    assert.deepEqual(r.updated, { [m.id]: null })
    const [got] = only(await call([['MaskedEmail/get', { accountId: A, ids: [m.id] }, 'g']])).list
    assert.deepEqual(
      [got.state, got.description, got.url, got.forDomain],
      ['disabled', 'Old shop', null, 'https://a.example'],
    )
    const bad = only(
      await set({
        [m.id]: { state: 'pending' },
        nope: { state: 'enabled' },
      }),
    )
    assert.deepEqual(bad.notUpdated[m.id].type, 'forbidden')
    assert.deepEqual(bad.notUpdated.nope.type, 'notFound')
    const immutable = only(await set({ [m.id]: { email: 'x@example.com', createdAt: '2020-01-01T00:00:00Z' } }))
    assert.deepEqual(immutable.notUpdated[m.id].properties, ['email', 'createdAt'])
    assert.deepEqual(only(await set({ [m.id]: { description: null } })).notUpdated[m.id].properties, ['description'])
    assert.deepEqual(only(await set({ [m.id]: { state: 'gone' } })).notUpdated[m.id].properties, ['state'])
  })

  it('destroy: the address leaves /get and is reported by /changes; its address is never handed out again', async () => {
    const m = await create({ state: 'enabled' })
    const state = only(await call([['MaskedEmail/get', { accountId: A, ids: [] }, 'g']])).state
    const r = only(await call([['MaskedEmail/set', { accountId: A, destroy: [m.id, 'nope'] }, 's']]))
    assert.deepEqual(r.destroyed, [m.id])
    assert.equal(r.notDestroyed.nope.type, 'notFound')
    assert.deepEqual(only(await call([['MaskedEmail/get', { accountId: A, ids: [m.id] }, 'g']])).notFound, [m.id])
    const changes = only(await call([['MaskedEmail/changes', { accountId: A, sinceState: state }, 'c']]))
    assert.deepEqual([changes.oldState, changes.created, changes.updated, changes.destroyed], [state, [], [], [m.id]])
    const resolved = await dir.resolveAddress(m.email)
    assert.equal(resolved.type === 'principal' && resolved.masked?.state, 'deleted')
  })

  it('/changes, ifInState, and states it cannot read', async () => {
    const before = only(await call([['MaskedEmail/get', { accountId: A, ids: [] }, 'g']])).state
    const m = await create({})
    await call([['MaskedEmail/set', { accountId: A, update: { [m.id]: { description: 'x' } } }, 's']])
    const n = await create({})
    const c = only(await call([['MaskedEmail/changes', { accountId: A, sinceState: before }, 'c']]))
    assert.deepEqual([c.created, c.updated, c.hasMoreChanges], [[m.id, n.id], [], false])
    const paged = only(await call([['MaskedEmail/changes', { accountId: A, sinceState: before, maxChanges: 1 }, 'c']]))
    assert.deepEqual([paged.created, paged.hasMoreChanges], [[m.id], true])
    for (const sinceState of ['bogus', '999999'])
      assert.equal(
        (await call([['MaskedEmail/changes', { accountId: A, sinceState }, 'c']]))[0][1].type,
        'cannotCalculateChanges',
      )
    assert.equal(
      (await call([['MaskedEmail/set', { accountId: A, ifInState: before, create: { k: {} } }, 's']]))[0][1].type,
      'stateMismatch',
    )
  })

  it('pushes MaskedEmail and Identity when an address changes, with no mail arriving', async () => {
    const res = await h.fetch('/jmap/eventsource?types=MaskedEmail,Identity&closeafter=state&ping=0')
    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    const text = new TextDecoder()
    let seen = ''
    const reading = (async () => {
      while (!/^event: state$/m.test(seen)) {
        const { done, value } = await reader.read()
        if (done) break
        seen += text.decode(value)
      }
    })()
    while (!seen) await new Promise((r) => setTimeout(r, 5))
    await create({ state: 'enabled' })
    await reading
    await reader.cancel()
    const data = JSON.parse(/^data: (.*)$/m.exec(seen)?.[1] ?? 'null')
    assert.deepEqual(Object.keys(data.changed[A]).sort(), ['Identity', 'MaskedEmail'])
  })

  it('rateLimit past the hourly limit', async () => {
    const create = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, {}]))
    const r = only(await call([['MaskedEmail/set', { accountId: A, create }, 's']]))
    assert.ok(Object.values(r.notCreated).every((e: Json) => e.type === 'rateLimit'))
    assert.ok(Object.keys(r.notCreated).length >= 10)
  })

  it('a user without a directory principal has no masked addresses', async () => {
    const r = await call([['MaskedEmail/get', { accountId: BOB.accountId }, 'g']], 'bob-token')
    assert.equal(r[0][1].type, 'accountNotSupportedByMethod')
  })
})

describe('MaskedEmail identities and sending', () => {
  let h: Harness
  let dir: SqlDirectory
  let alice: PrincipalId
  const db = openSqliteDb(':memory:')
  before(async () => {
    await migrate(db)
    dir = new SqlDirectory({ db })
    await dir.admin.upsertDomain({ name: 'example.com' as DomainName, tenant: null, kind: 'local' })
    alice = (
      await dir.admin.upsertPrincipal({
        id: `jmap:${A}` as PrincipalId,
        kind: 'individual',
        name: 'alice',
        tenant: null,
        account: A,
        emails: ['alice@example.com'],
        disabled: false,
      })
    ).id
    h = await harness({
      server: {
        masked: () => dir.masked,
        authenticate: tokenAuthenticator(new Map([['alice-token', { ...ALICE, principalId: alice }]])),
      },
    })
  })
  after(async () => {
    await h.close()
    await db.close()
  })

  const identities = async () => only(await h.call([['Identity/get', { accountId: A }, 'i']]))

  it('one identity per pending or enabled masked address, after the stored ones, with no name or signature', async () => {
    const plain = await identities()
    assert.doesNotMatch(plain.state, /\./)
    const enabled = await dir.masked.create(alice, { createdBy: 't', state: 'enabled' })
    const pending = await dir.masked.create(alice, { createdBy: 't' })
    const disabled = await dir.masked.create(alice, { createdBy: 't', state: 'disabled' })
    const got = await identities()
    assert.equal(got.state, `${plain.state}.3`)
    assert.deepEqual(
      got.list.slice(0, plain.list.length).map((i: Json) => i.email),
      plain.list.map((i: Json) => i.email),
    )
    assert.deepEqual(got.list.slice(plain.list.length), [
      {
        id: `i${enabled.id}`,
        name: '',
        email: enabled.email,
        replyTo: null,
        bcc: null,
        textSignature: '',
        htmlSignature: '',
        mayDelete: false,
      },
      {
        id: `i${pending.id}`,
        name: '',
        email: pending.email,
        replyTo: null,
        bcc: null,
        textSignature: '',
        htmlSignature: '',
        mayDelete: false,
      },
    ])
    assert.ok(!got.list.some((i: Json) => i.email === disabled.email))
    const one = only(
      await h.call([
        [
          'Identity/get',
          { accountId: A, ids: [`i${enabled.id}`, plain.list[0].id, 'nope'], properties: ['email'] },
          'i',
        ],
      ]),
    )
    assert.deepEqual(one.list, [
      { id: plain.list[0].id, email: plain.list[0].email },
      { id: `i${enabled.id}`, email: enabled.email },
    ])
    assert.deepEqual(one.notFound, ['nope'])
    const set = only(
      await h.call([
        [
          'Identity/set',
          {
            accountId: A,
            ifInState: got.state,
            update: { [`i${enabled.id}`]: { name: 'x' } },
            destroy: [`i${pending.id}`],
          },
          's',
        ],
      ]),
    )
    assert.equal(set.notUpdated[`i${enabled.id}`].type, 'forbidden')
    assert.equal(set.notDestroyed[`i${pending.id}`].type, 'forbidden')
    assert.equal(set.oldState, got.state)
  })

  it('Identity/changes: the stored part as before; a masked change cannot be calculated', async () => {
    const { state } = await identities()
    const same = only(await h.call([['Identity/changes', { accountId: A, sinceState: state }, 'c']]))
    assert.deepEqual([same.oldState, same.newState, same.created], [state, state, []])
    const stored = state.split('.')[0]
    const err = await h.call([['Identity/changes', { accountId: A, sinceState: stored }, 'c']])
    assert.equal(err[0][1].type, 'cannotCalculateChanges')
    await dir.masked.create(alice, { createdBy: 't' })
    assert.equal(
      (await h.call([['Identity/changes', { accountId: A, sinceState: state }, 'c']]))[0][1].type,
      'cannotCalculateChanges',
    )
  })

  it('a reply from a masked address: From and MAIL FROM are it; the real address is nowhere in the queued bytes', async () => {
    const m = await dir.masked.create(alice, { createdBy: 't', state: 'enabled', description: 'Shop' })
    const ident = (await identities()).list.find((i: Json) => i.email === m.email)
    const boxes = only(await h.call([['Mailbox/get', { accountId: A }, 'm']])).list as Json[]
    const drafts = boxes.find((b) => b.role === 'drafts').id
    const before = h.queue.items.length
    const r = await h.call([
      [
        'Email/set',
        {
          accountId: A,
          create: {
            d: {
              mailboxIds: { [drafts]: true },
              from: [{ name: ident.name, email: ident.email }],
              to: [{ email: 'shop@remote.example' }],
              subject: 'Re: your order',
              inReplyTo: ['order@remote.example'],
              textBody: [{ partId: 't' }],
              bodyValues: { t: { value: 'Thanks.' } },
            },
          },
        },
        'e',
      ],
      ['EmailSubmission/set', { accountId: A, create: { s: { identityId: ident.id, emailId: '#d' } } }, 's'],
    ])
    assert.ok(only(r, 'EmailSubmission/set').created.s, JSON.stringify(r))
    const queued = h.queue.items[before]
    assert.ok(queued)
    assert.equal(queued.req.mailFrom.address, m.email)
    const bytes = Buffer.from(queued.body).toString('latin1')
    assert.match(bytes, new RegExp(`^From: ${m.email.replace('.', '\\.')}\r$`, 'm'))
    assert.doesNotMatch(bytes, /^(Sender|Reply-To|Return-Path):/im)
    assert.doesNotMatch(bytes, /alice/i)
  })

  it('may send from a disabled masked address, never a deleted one', async () => {
    const m = await dir.masked.create(alice, { createdBy: 't', state: 'disabled' })
    const gone = await dir.masked.create(alice, { createdBy: 't', state: 'enabled' })
    await dir.masked.destroy(alice, gone.id)
    const boxes = only(await h.call([['Mailbox/get', { accountId: A }, 'm']])).list as Json[]
    const drafts = boxes.find((b) => b.role === 'drafts').id
    const identity = (await identities()).list[0].id
    const send = async (from: string) =>
      only(
        await h.call([
          [
            'Email/set',
            {
              accountId: A,
              create: {
                d: {
                  mailboxIds: { [drafts]: true },
                  from: [{ email: from }],
                  to: [{ email: 'shop@remote.example' }],
                  subject: 'x',
                  textBody: [{ partId: 't' }],
                  bodyValues: { t: { value: 'x' } },
                },
              },
            },
            'e',
          ],
          ['EmailSubmission/set', { accountId: A, create: { s: { identityId: identity, emailId: '#d' } } }, 's'],
        ]),
        'EmailSubmission/set',
      )
    assert.ok((await send(m.email)).created?.s)
    assert.equal((await send(gone.email)).notCreated?.s.type, 'forbiddenFrom')
  })
})

describe('MaskedEmail createdBy from the web session', () => {
  it('names the webmail for a cookie, an app password, else the API', async () => {
    assert.equal(clientName('cookie', 'password'), 'Webmail')
    assert.equal(clientName('basic', 'app-password'), 'App password')
    assert.equal(clientName('bearer', 'token'), 'API')
    assert.equal(clientName(undefined, undefined), 'API')
    const principal = {
      id: 'p1' as PrincipalId,
      kind: 'individual' as const,
      name: 'alice',
      tenant: null,
      account: A,
      emails: ['alice@example.com'],
      disabled: false,
    }
    const auth = webAuthenticator({
      verifyRequest: async () => ({ ok: true, principal, via: 'cookie', identity: { credential: 'password' } }),
    })
    assert.equal((await auth(new Request('http://x/')))?.client, 'Webmail')
    const refused = webAuthenticator({ verifyRequest: async () => ({ ok: false }) })
    assert.equal(await refused(new Request('http://x/')), null)
  })
})
