import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { ALICE, type Harness, harness, type Json, message, only } from './support.ts'

describe('JMAP mail over HTTP', () => {
  let h: Harness
  const A = ALICE.accountId
  before(async () => {
    h = await harness()
  })
  after(() => h.close())

  it('serves the session object', async () => {
    const res = await h.fetch('/.well-known/jmap')
    assert.equal(res.status, 200)
    const s = (await res.json()) as Json
    assert.equal(s.username, 'alice@example.com')
    assert.equal(s.primaryAccounts['urn:ietf:params:jmap:mail'], A)
    assert.equal(s.apiUrl, `${h.url}/jmap/api`)
    assert.ok(s.capabilities['urn:ietf:params:jmap:core'].maxCallsInRequest > 0)
    assert.equal(s.capabilities['urn:ietf:params:jmap:websocket'].url, `${h.url.replace('http', 'ws')}/jmap/ws`)
    assert.equal(typeof s.state, 'string')
  })

  it('refuses requests without credentials', async () => {
    const res = await fetch(`${h.url}/.well-known/jmap`)
    assert.equal(res.status, 401)
    assert.match(res.headers.get('www-authenticate') ?? '', /Basic/)
    const bad = await h.fetch('/jmap/session', { token: 'nope' })
    assert.equal(bad.status, 401)
  })

  it('lists the default mailboxes with roles and counts', async () => {
    const r = only(await h.call([['Mailbox/get', { accountId: A, ids: null }, '0']]))
    const roles = Object.fromEntries(r.list.map((m: Json) => [m.role, m]))
    assert.equal(roles.inbox.name, 'Inbox')
    assert.ok(roles.sent && roles.drafts && roles.trash && roles.junk && roles.archive)
    assert.equal(roles.inbox.totalEmails, 0)
    assert.equal(roles.inbox.myRights.mayReadItems, true)
  })

  it('finds, reads and threads delivered mail', async () => {
    await h.deliver(message({ subject: 'Lunch?', id: 'lunch@example.org', body: 'Shall we have lunch on Friday?' }))
    await h.deliver(
      message({ subject: 'Re: Lunch?', id: 'reply@example.org', refs: 'lunch@example.org', body: 'Yes, noon.' }),
    )
    const [q, g] = await h.call([
      [
        'Email/query',
        { accountId: A, sort: [{ property: 'receivedAt', isAscending: true }], calculateTotal: true },
        'q',
      ],
      [
        'Email/get',
        {
          accountId: A,
          '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
          properties: [
            'subject',
            'from',
            'to',
            'messageId',
            'inReplyTo',
            'sentAt',
            'preview',
            'mailboxIds',
            'keywords',
            'textBody',
            'bodyValues',
            'threadId',
          ],
          fetchTextBodyValues: true,
        },
        'g',
      ],
    ])
    assert.equal(q[1].total, 2)
    const emails = g[1].list as Json[]
    assert.equal(emails.length, 2)
    const first = emails[0]
    assert.equal(first.subject, 'Lunch?')
    assert.deepEqual(first.from, [{ name: 'Carol', email: 'carol@example.org' }])
    assert.deepEqual(first.messageId, ['lunch@example.org'])
    assert.equal(first.sentAt, '2026-11-02T10:00:00-08:00')
    assert.equal(first.preview, 'Shall we have lunch on Friday?')
    assert.deepEqual(first.keywords, {})
    const part = first.textBody[0]
    assert.equal(part.type, 'text/plain')
    assert.match(first.bodyValues[part.partId].value, /lunch on Friday/)
    assert.deepEqual(emails[1].inReplyTo, ['lunch@example.org'])
    const t = only(await h.call([['Thread/get', { accountId: A, ids: [first.threadId] }, 't']]))
    assert.ok(t.list[0].emailIds.includes(first.id))
  })

  it('searches text through the store and highlights snippets', async () => {
    const [q, s] = await h.call([
      ['Email/query', { accountId: A, filter: { body: 'friday' } }, 'q'],
      [
        'SearchSnippet/get',
        { accountId: A, filter: { body: 'friday' }, '#emailIds': { resultOf: 'q', name: 'Email/query', path: '/ids' } },
        's',
      ],
    ])
    assert.equal((q[1].ids as string[]).length, 1)
    assert.match((s[1].list as Json[])[0].preview, /<mark>Friday<\/mark>/)
    const none = only(await h.call([['Email/query', { accountId: A, filter: { subject: 'nothing-like-this' } }, 'q']]))
    assert.deepEqual(none.ids, [])
  })

  it('changes keywords and mailboxes and reports the changes', async () => {
    const before = only(await h.call([['Email/get', { accountId: A, ids: [], properties: ['id'] }, 'g']])).state
    const mboxes = only(await h.call([['Mailbox/get', { accountId: A, ids: null }, 'm']])).list as Json[]
    const archive = mboxes.find((m) => m.role === 'archive').id
    const inbox = mboxes.find((m) => m.role === 'inbox').id
    const ids = only(await h.call([['Email/query', { accountId: A }, 'q']])).ids as string[]
    const [a, b] = ids as [string, string]
    const set = only(
      await h.call([
        [
          'Email/set',
          {
            accountId: A,
            update: {
              [a]: { 'keywords/$seen': true, 'keywords/$flagged': true },
              [b]: { mailboxIds: { [archive]: true } },
            },
          },
          's',
        ],
      ]),
    )
    assert.deepEqual(Object.keys(set.updated).sort(), [a, b].sort())
    const got = only(
      await h.call([['Email/get', { accountId: A, ids: [a, b], properties: ['keywords', 'mailboxIds'] }, 'g']]),
    )
    const byId = Object.fromEntries(got.list.map((e: Json) => [e.id, e]))
    assert.deepEqual(byId[a].keywords, { $seen: true, $flagged: true })
    assert.deepEqual(byId[b].mailboxIds, { [archive]: true })
    const ch = only(await h.call([['Email/changes', { accountId: A, sinceState: before }, 'c']]))
    assert.deepEqual(ch.updated.toSorted(), [a, b].toSorted())
    assert.deepEqual(ch.created, [])
    assert.equal(ch.newState, got.state)
    const mc = only(await h.call([['Mailbox/changes', { accountId: A, sinceState: before }, 'c']]))
    assert.ok(mc.updated.includes(inbox) && mc.updated.includes(archive))
    assert.deepEqual(mc.updatedProperties, ['totalEmails', 'unreadEmails', 'totalThreads', 'unreadThreads'])
    const inboxNow = only(await h.call([['Mailbox/get', { accountId: A, ids: [inbox] }, 'm']])).list[0]
    assert.equal(inboxNow.totalEmails, 1)
    assert.equal(inboxNow.unreadEmails, 0)
  })

  it('creates a draft, sends it and moves it to Sent', async () => {
    const mboxes = only(await h.call([['Mailbox/get', { accountId: A, ids: null }, 'm']])).list as Json[]
    const drafts = mboxes.find((m) => m.role === 'drafts').id
    const sent = mboxes.find((m) => m.role === 'sent').id
    const ident = only(await h.call([['Identity/get', { accountId: A }, 'i']]))
    const me = ident.list.find((i: Json) => i.email === 'alice@example.com')
    assert.equal(me.mayDelete, false)
    const res = await h.call([
      [
        'Email/set',
        {
          accountId: A,
          create: {
            draft: {
              mailboxIds: { [drafts]: true },
              keywords: { $draft: true, $seen: true },
              from: [{ name: 'Alice Example', email: 'alice@example.com' }],
              to: [{ name: 'Dave', email: 'dave@remote.example' }],
              bcc: [{ name: null, email: 'secret@remote.example' }],
              subject: 'Grüße aus Berlin',
              textBody: [{ partId: 't', type: 'text/plain' }],
              htmlBody: [{ partId: 'h', type: 'text/html' }],
              bodyValues: { t: { value: 'Hallo Dave — bis bald!' }, h: { value: '<p>Hallo Dave — bis bald!</p>' } },
            },
          },
        },
        'e',
      ],
      [
        'EmailSubmission/set',
        {
          accountId: A,
          create: { send: { identityId: me.id, emailId: '#draft' } },
          onSuccessUpdateEmail: {
            '#send': { [`mailboxIds/${drafts}`]: null, [`mailboxIds/${sent}`]: true, 'keywords/$draft': null },
          },
        },
        's',
      ],
    ])
    assert.deepEqual(
      res.map((r) => r[0]),
      ['Email/set', 'EmailSubmission/set', 'Email/set'],
    )
    const created = (res[0][1].created as Json).draft
    assert.ok(created.id && created.blobId && created.threadId && created.size > 0)
    const sub = (res[1][1].created as Json).send
    assert.equal(sub.undoStatus, 'final')
    assert.deepEqual(sub.envelope.rcptTo.map((r: Json) => r.email).sort(), [
      'dave@remote.example',
      'secret@remote.example',
    ])
    assert.equal(h.queue.items.length, 1)
    const queued = h.queue.items[0] as (typeof h.queue.items)[number]
    assert.equal(queued.req.mailFrom.address, 'alice@example.com')
    const text = Buffer.from(queued.body).toString()
    assert.doesNotMatch(text, /^Bcc:/im)
    assert.match(text, /^Subject: =\?UTF-8\?B\?/m)
    assert.match(text, /multipart\/alternative/)
    const email = only(
      await h.call([
        [
          'Email/get',
          { accountId: A, ids: [created.id], properties: ['mailboxIds', 'keywords', 'subject', 'bcc'] },
          'g',
        ],
      ]),
    ).list[0]
    assert.deepEqual(email.mailboxIds, { [sent]: true })
    assert.deepEqual(email.keywords, { $seen: true })
    assert.equal(email.subject, 'Grüße aus Berlin')
    assert.deepEqual(email.bcc, [{ name: null, email: 'secret@remote.example' }])
  })

  it('refuses to send as someone else', async () => {
    const mboxes = only(await h.call([['Mailbox/get', { accountId: A, ids: null }, 'm']])).list as Json[]
    const drafts = mboxes.find((m) => m.role === 'drafts').id
    const ident = only(await h.call([['Identity/get', { accountId: A }, 'i']])).list[0]
    const [, s] = await h.call([
      [
        'Email/set',
        {
          accountId: A,
          create: {
            x: {
              mailboxIds: { [drafts]: true },
              from: [{ email: 'mallory@evil.example' }],
              to: [{ email: 'dave@remote.example' }],
              subject: 'spoof',
              textBody: [{ partId: 't' }],
              bodyValues: { t: { value: 'x' } },
            },
          },
        },
        'e',
      ],
      ['EmailSubmission/set', { accountId: A, create: { s: { identityId: ident.id, emailId: '#x' } } }, 's'],
    ])
    assert.equal((s[1].notCreated as Json).s.type, 'forbiddenFrom')
  })

  it('reports errors per call and goes on', async () => {
    const res = await h.call([
      ['Nope/get', {}, 'a'],
      ['Mailbox/get', { accountId: 'someone-else' }, 'b'],
      ['Email/get', { accountId: A, '#ids': { resultOf: 'zz', name: 'Email/query', path: '/ids' } }, 'c'],
      ['Core/echo', { hello: true }, 'd'],
    ])
    assert.deepEqual(
      res.map((r) => [r[0], r[1].type ?? null]),
      [
        ['error', 'unknownMethod'],
        ['error', 'accountNotFound'],
        ['error', 'invalidResultReference'],
        ['Core/echo', null],
      ],
    )
  })

  it('destroys emails and reports them destroyed', async () => {
    const state = only(await h.call([['Email/get', { accountId: A, ids: [] }, 'g']])).state
    const ids = only(await h.call([['Email/query', { accountId: A, filter: { subject: 'spoof' } }, 'q']])).ids
    const d = only(await h.call([['Email/set', { accountId: A, destroy: ids }, 'd']]))
    assert.deepEqual(d.destroyed, ids)
    const ch = only(await h.call([['Email/changes', { accountId: A, sinceState: state }, 'c']]))
    assert.deepEqual(ch.destroyed, ids)
    const again = only(await h.call([['Email/get', { accountId: A, ids }, 'g']]))
    assert.deepEqual(again.notFound, ids)
  })

  it('writes every log line with a request id', () => {
    for (const line of h.logs) assert.match(line, /^\[\w+\] \[(jmap-[0-9a-f]{12}|boot)\]/)
  })
})
