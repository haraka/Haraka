import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { ALICE, type Harness, harness, type Json, message, only } from './support.ts'

const A = ALICE.accountId

describe('Identity, EmailSubmission, VacationResponse, Quota', () => {
  let h: Harness
  let drafts: string
  let me: Json
  before(async () => {
    h = await harness()
    const boxes = only(await h.call([['Mailbox/get', { accountId: A, ids: null }, 'm']])).list as Json[]
    drafts = boxes.find((b) => b.role === 'drafts').id
  })
  after(() => h.close())

  it('seeds identities from the directory and manages extra ones', async () => {
    const got = only(await h.call([['Identity/get', { accountId: A }, 'i']]))
    assert.deepEqual(
      got.list.map((i: Json) => i.email),
      ['alice@example.com'],
    )
    me = got.list[0]
    const state = got.state
    const r = only(
      await h.call([
        [
          'Identity/set',
          {
            accountId: A,
            create: {
              alias: {
                name: 'Shop',
                email: 'shop@alias.example.com',
                textSignature: '-- shop',
                replyTo: [{ email: 'x@alias.example.com' }],
              },
              bad: { name: 'Nope', email: 'nope@elsewhere.example' },
              extra: { email: 'a@alias.example.com', colour: 1 },
              typed: { email: 3 },
            },
            update: {
              [me.id]: { textSignature: '-- Alice', bcc: [{ name: 'Archive', email: 'archive@example.com' }] },
              nope: { name: 'x' },
            },
          },
          's',
        ],
      ]),
    )
    assert.equal(r.created.alias.mayDelete, true)
    assert.equal(r.notCreated.bad.type, 'forbiddenFrom')
    assert.equal(r.notCreated.extra.type, 'invalidProperties')
    assert.equal(r.notCreated.typed.type, 'invalidProperties')
    assert.ok(me.id in r.updated)
    assert.equal(r.notUpdated.nope.type, 'notFound')
    const ch = only(await h.call([['Identity/changes', { accountId: A, sinceState: state }, 'c']]))
    assert.deepEqual(ch.created, [r.created.alias.id])
    assert.deepEqual(ch.updated, [me.id])
    const more = only(
      await h.call([
        [
          'Identity/set',
          {
            accountId: A,
            update: { [me.id]: { email: 'other@example.com' }, [r.created.alias.id]: { mayDelete: false } },
            destroy: [me.id, r.created.alias.id, 'nope'],
          },
          's',
        ],
      ]),
    )
    assert.equal(more.notUpdated[me.id].type, 'invalidProperties')
    assert.equal(more.notDestroyed[me.id].type, 'forbidden')
    assert.equal(more.notDestroyed.nope.type, 'notFound')
    assert.deepEqual(more.destroyed, [r.created.alias.id])
    const after = only(
      await h.call([['Identity/changes', { accountId: A, sinceState: ch.newState, maxChanges: 5 }, 'c']]),
    )
    assert.deepEqual(after.destroyed, [r.created.alias.id])
    const [stale] = await h.call([['Identity/set', { accountId: A, ifInState: '1', create: {} }, 's']])
    assert.equal(stale[1].type, 'stateMismatch')
    const [bad] = await h.call([['Identity/changes', { accountId: A, sinceState: 'x' }, 'c']])
    assert.equal(bad[1].type, 'cannotCalculateChanges')
  })

  const draft = async (o: Json) => {
    const r = only(
      await h.call([
        [
          'Email/set',
          {
            accountId: A,
            create: {
              d: {
                mailboxIds: { [drafts]: true },
                from: [{ email: 'alice@example.com' }],
                subject: 'x',
                textBody: [{ partId: 't' }],
                bodyValues: { t: { value: 'hi' } },
                ...o,
              },
            },
          },
          'e',
        ],
      ]),
    )
    return r.created.d.id as string
  }

  it('checks submissions: envelopes, recipients, identities', async () => {
    const id = await draft({ to: [{ email: 'b@remote.example' }], cc: [{ email: 'c@remote.example' }] })
    const none = await draft({})
    const r = only(
      await h.call([
        [
          'EmailSubmission/set',
          {
            accountId: A,
            create: {
              env: {
                identityId: me.id,
                emailId: id,
                envelope: {
                  mailFrom: { email: 'alice@example.com', parameters: { BODY: '8BITMIME' } },
                  rcptTo: [{ email: 'z@remote.example', parameters: null }],
                },
              },
              badFrom: {
                identityId: me.id,
                emailId: id,
                envelope: { mailFrom: { email: 'x@y.example' }, rcptTo: [{ email: 'z@remote.example' }] },
              },
              noRcpt: { identityId: me.id, emailId: none },
              badRcpt: {
                identityId: me.id,
                emailId: id,
                envelope: { mailFrom: { email: 'alice@example.com' }, rcptTo: [{ email: 'not an address' }] },
              },
              badEnv: { identityId: me.id, emailId: id, envelope: { mailFrom: 'x' } },
              noIdentity: { identityId: 'nope', emailId: id },
              noEmail: { identityId: me.id, emailId: 'nope' },
              extra: { identityId: me.id, emailId: id, sendAt: 'later' },
            },
          },
          's',
        ],
      ]),
    )
    assert.ok(r.created.env.id)
    assert.deepEqual(Object.fromEntries(Object.entries(r.notCreated).map(([k, v]) => [k, (v as Json).type])), {
      badFrom: 'forbiddenMailFrom',
      noRcpt: 'noRecipients',
      badRcpt: 'invalidRecipients',
      badEnv: 'invalidProperties',
      noIdentity: 'invalidProperties',
      noEmail: 'invalidProperties',
      extra: 'invalidProperties',
    })
    const queued = h.queue.items.at(-1)
    assert.deepEqual(queued?.req.mailParams, { BODY: '8BITMIME' })
    assert.deepEqual(
      queued?.req.rcpts.map((x) => [x.address.address, x.destination.domain]),
      [['z@remote.example', 'remote.example']],
    )
    const many = await draft({ to: Array.from({ length: 101 }, (_, i) => ({ email: `r${i}@remote.example` })) })
    const tooMany = only(
      await h.call([
        ['EmailSubmission/set', { accountId: A, create: { m: { identityId: me.id, emailId: many } } }, 's'],
      ]),
    )
    assert.equal(tooMany.notCreated.m.type, 'tooManyRecipients')
  })

  it('gets, queries, cancels and destroys submissions', async () => {
    const id = await draft({ to: [{ email: 'q@remote.example' }] })
    const start = only(await h.call([['EmailSubmission/get', { accountId: A, ids: [] }, 'g']])).state
    const made = only(
      await h.call([
        [
          'EmailSubmission/set',
          { accountId: A, create: { s: { identityId: me.id, emailId: id } }, onSuccessDestroyEmail: ['#s'] },
          's',
        ],
      ]),
    )
    const sid = made.created.s.id
    const gone = only(await h.call([['Email/get', { accountId: A, ids: [id], properties: ['id'] }, 'g']]))
    assert.deepEqual(gone.notFound, [id])
    const [q, g] = await h.call([
      [
        'EmailSubmission/query',
        {
          accountId: A,
          filter: { emailIds: [id], undoStatus: 'final' },
          sort: [{ property: 'sentAt' }],
          calculateTotal: true,
        },
        'q',
      ],
      [
        'EmailSubmission/get',
        { accountId: A, '#ids': { resultOf: 'q', name: 'EmailSubmission/query', path: '/ids' } },
        'g',
      ],
    ])
    assert.deepEqual(q[1].ids, [sid])
    assert.equal(g[1].list[0].deliveryStatus['q@remote.example'].delivered, 'queued')
    const all = only(
      await h.call([
        [
          'EmailSubmission/query',
          {
            accountId: A,
            filter: { after: '2000-01-01T00:00:00Z', before: '2999-01-01T00:00:00Z' },
            limit: 1,
            position: 0,
          },
          'q',
        ],
      ]),
    )
    assert.equal(all.ids.length, 1)
    const errs = await h.call([
      ['EmailSubmission/query', { accountId: A, sort: [{ property: 'colour' }] }, 'a'],
      ['EmailSubmission/queryChanges', { accountId: A, sinceQueryState: '0' }, 'b'],
    ])
    assert.deepEqual(
      errs.map((e) => e[1].type),
      ['unsupportedSort', 'cannotCalculateChanges'],
    )
    const r = only(
      await h.call([
        [
          'EmailSubmission/set',
          { accountId: A, update: { [sid]: { undoStatus: 'canceled' }, nope: {} }, destroy: [sid, 'nope'] },
          's',
        ],
      ]),
    )
    assert.equal(r.notUpdated[sid].type, 'cannotUnsend')
    assert.equal(r.notUpdated.nope.type, 'notFound')
    assert.deepEqual(r.destroyed, [sid])
    const ch = only(await h.call([['EmailSubmission/changes', { accountId: A, sinceState: start }, 'c']]))
    assert.deepEqual(ch.created, [])
    assert.deepEqual(ch.destroyed, [])
  })

  it('keeps the VacationResponse singleton', async () => {
    const got = only(await h.call([['VacationResponse/get', { accountId: A }, 'v']]))
    assert.deepEqual(got.list, [
      {
        id: 'singleton',
        isEnabled: false,
        fromDate: null,
        toDate: null,
        subject: null,
        textBody: null,
        htmlBody: null,
      },
    ])
    const r = only(
      await h.call([
        [
          'VacationResponse/set',
          {
            accountId: A,
            update: {
              singleton: { isEnabled: true, subject: 'Away', textBody: 'Back Monday', toDate: '2026-12-01T00:00:00Z' },
              other: { isEnabled: true },
            },
            create: { x: {} },
            destroy: ['singleton'],
          },
          's',
        ],
      ]),
    )
    assert.ok('singleton' in r.updated)
    assert.equal(r.notUpdated.other.type, 'notFound')
    assert.equal(r.notCreated.x.type, 'singleton')
    assert.equal(r.notDestroyed.singleton.type, 'singleton')
    const now = only(
      await h.call([['VacationResponse/get', { accountId: A, ids: ['singleton', 'x'], properties: ['subject'] }, 'v']]),
    )
    assert.deepEqual(now.list, [{ id: 'singleton', subject: 'Away' }])
    assert.deepEqual(now.notFound, ['x'])
    const bad = only(
      await h.call([
        [
          'VacationResponse/set',
          { accountId: A, update: { singleton: { isEnabled: 'yes', fromDate: 'never', subject: 3, colour: 1 } } },
          's',
        ],
      ]),
    )
    assert.deepEqual(bad.notUpdated.singleton.properties.sort(), ['colour', 'fromDate', 'isEnabled', 'subject'])
    const ch = only(await h.call([['VacationResponse/changes', { accountId: A, sinceState: got.state }, 'c']]))
    assert.deepEqual(ch.updated, ['singleton'])
  })

  it('resets a singleton property patched to null to its default (RFC 8620 §5.3)', async () => {
    const set = async (singleton: Json) =>
      only(await h.call([['VacationResponse/set', { accountId: A, update: { singleton } }, 's']]))
    const stored = async () => (only(await h.call([['VacationResponse/get', { accountId: A }, 'v']])).list as Json[])[0]
    const filled = { isEnabled: true, subject: 'Away', textBody: 'Back Monday', toDate: '2026-12-01T00:00:00Z' }
    assert.ok('singleton' in (await set(filled)).updated)
    const cleared = await set({ isEnabled: true, fromDate: null, toDate: null, subject: null, textBody: null })
    assert.ok('singleton' in cleared.updated)
    assert.deepEqual(await stored(), {
      id: 'singleton',
      isEnabled: true,
      fromDate: null,
      toDate: null,
      subject: null,
      textBody: null,
      htmlBody: null,
    })
  })

  it('reports quotas from usage and directory limits (RFC 9425)', async () => {
    await h.deliver(message({ subject: 'quota' }))
    const got = only(await h.call([['Quota/get', { accountId: A, ids: null }, 'q']]))
    assert.equal(got.list.length, 1)
    const q = got.list[0]
    assert.equal(q.id, 'storage')
    assert.equal(q.resourceType, 'octets')
    assert.equal(q.hardLimit, 10_000_000)
    assert.ok(q.used > 0)
    const [qq, ch, none, qc] = await h.call([
      [
        'Quota/query',
        {
          accountId: A,
          filter: { scope: ['account'], resourceType: ['octets'], type: 'Email', name: 'Mail storage' },
          calculateTotal: true,
        },
        'a',
      ],
      ['Quota/changes', { accountId: A, sinceState: '0' }, 'b'],
      ['Quota/changes', { accountId: A, sinceState: got.state }, 'c'],
      ['Quota/queryChanges', { accountId: A, sinceQueryState: '0' }, 'd'],
    ])
    assert.deepEqual(qq[1].ids, ['storage'])
    assert.deepEqual(ch[1].updated, ['storage'])
    assert.deepEqual(none[1].updated, [])
    assert.equal(qc[1].type, 'cannotCalculateChanges')
    const [bad] = await h.call([['Quota/changes', { accountId: A, sinceState: 'x' }, 'c']])
    assert.equal(bad[1].type, 'cannotCalculateChanges')
    const bob = only(
      await h.call([['Quota/get', { accountId: 'acc-bob', ids: ['storage'] }, 'q']], { token: 'bob-token' }),
    )
    assert.deepEqual(bob.notFound, ['storage'])
  })
})
