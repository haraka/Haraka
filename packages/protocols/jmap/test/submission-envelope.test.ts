import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { ALICE, type Harness, harness, type Json, memoryQueue, only } from './support.ts'

const A = ALICE.accountId

/** RFC 8621 §7 envelope addresses and parameters become SMTP command lines at the next hop (RFC 5321 §4.1.2). */
describe('EmailSubmission envelope', () => {
  let h: Harness
  const queue = memoryQueue()
  let drafts: string
  let identity: string
  before(async () => {
    h = await harness({ server: { queue: () => queue } })
    const boxes = only(await h.call([['Mailbox/get', { accountId: A }, 'm']])).list as Json[]
    drafts = boxes.find((b) => b.role === 'drafts').id
    identity = only(await h.call([['Identity/get', { accountId: A }, 'i']])).list[0].id
  })
  after(() => h.close())

  const submit = async (envelope: Json) => {
    const [, sub] = await h.call([
      [
        'Email/set',
        {
          accountId: A,
          create: {
            d: {
              mailboxIds: { [drafts]: true },
              from: [{ email: 'alice@example.com' }],
              to: [{ email: 'dave@remote.example' }],
              subject: 'x',
              textBody: [{ partId: 't' }],
              bodyValues: { t: { value: 'x' } },
            },
          },
        },
        'e',
      ],
      ['EmailSubmission/set', { accountId: A, create: { s: { identityId: identity, emailId: '#d', envelope } } }, 's'],
    ])
    return sub[1]
  }
  const rcpt = [{ email: 'dave@remote.example', parameters: null }]

  it('refuses control characters, spaces and bad parameters before anything is queued', async () => {
    const before = queue.items.length
    for (const envelope of [
      // a catch-all (*@alias.example.com) owner must not smuggle a second MAIL FROM into the relay session
      {
        mailFrom: { email: 'x\r\nRSET\r\nMAIL FROM:<ceo@bank.example>\r\nz@alias.example.com', parameters: null },
        rcptTo: rcpt,
      },
      { mailFrom: { email: 'a b@alias.example.com', parameters: null }, rcptTo: rcpt },
      { mailFrom: { email: 'alice@example.com', parameters: { 'X\r\nRCPT TO:<evil@x>': null } }, rcptTo: rcpt },
      { mailFrom: { email: 'alice@example.com', parameters: { BODY: '8BITMIME\r\nRSET' } }, rcptTo: rcpt },
      {
        mailFrom: { email: 'alice@example.com', parameters: null },
        rcptTo: [{ email: 'dave@remote.example', parameters: { NOTIFY: 'NEVER x' } }],
      },
    ]) {
      const r = await submit(envelope)
      assert.equal(r.notCreated?.s?.type, 'invalidProperties', JSON.stringify(envelope))
    }
    const nul = await submit({
      mailFrom: { email: 'alice@example.com', parameters: null },
      rcptTo: [{ email: 'dave\0@remote.example', parameters: null }],
    })
    assert.deepEqual(nul.notCreated?.s?.invalidRecipients, ['dave\0@remote.example'])
    const malformed = await submit({
      mailFrom: { email: 'alice@example.com', parameters: null },
      rcptTo: [{ email: 'dave@remote..example', parameters: null }],
    })
    assert.deepEqual(malformed.notCreated?.s?.invalidRecipients, ['dave@remote..example'])
    const badFrom = await submit({ mailFrom: { email: 'alice.@example.com', parameters: null }, rcptTo: rcpt })
    assert.equal(badFrom.notCreated?.s?.type, 'invalidProperties')
    assert.equal(queue.items.length, before)
  })

  it('refuses a Sender the user may not send as, however the header was written (RFC 5322 §3.6.2)', async () => {
    const before = queue.items.length
    for (const field of [
      { sender: [{ email: 'ceo@bank.example' }] },
      { 'header:Sender:asAddresses': [{ email: 'ceo@bank.example' }] },
      { 'header:Sender': ' ceo@bank.example' },
      { 'header:Sender:asAddresses:all': [[{ email: 'alice@example.com' }], [{ email: 'ceo@bank.example' }]] },
      { 'header:Sender': ' not an address' },
    ]) {
      const [, sub] = await h.call([
        [
          'Email/set',
          {
            accountId: A,
            create: {
              d: {
                mailboxIds: { [drafts]: true },
                from: [{ email: 'alice@example.com' }],
                to: [{ email: 'dave@remote.example' }],
                ...field,
                subject: 'x',
                textBody: [{ partId: 't' }],
                bodyValues: { t: { value: 'x' } },
              },
            },
          },
          'e',
        ],
        [
          'EmailSubmission/set',
          {
            accountId: A,
            create: {
              s: {
                identityId: identity,
                emailId: '#d',
                envelope: { mailFrom: { email: 'alice@example.com', parameters: null }, rcptTo: rcpt },
              },
            },
          },
          's',
        ],
      ])
      assert.equal(sub[1].notCreated?.s?.type, 'forbiddenFrom', JSON.stringify(field))
    }
    assert.equal(queue.items.length, before)
  })

  it('queues one header block: an empty Cc or Bcc writes no field, and Bcc goes without a trace (#1)', async () => {
    for (const bcc of [[], [{ email: 'secret@remote.example' }]]) {
      const [[, e], [, s]] = await h.call([
        [
          'Email/set',
          {
            accountId: A,
            create: {
              d: {
                mailboxIds: { [drafts]: true },
                from: [{ email: 'alice@example.com' }],
                to: [{ email: 'dave@remote.example' }],
                cc: [],
                bcc,
                subject: 'one block',
                textBody: [{ partId: 't' }],
                bodyValues: { t: { value: 'x' } },
              },
            },
          },
          'e',
        ],
        ['EmailSubmission/set', { accountId: A, create: { s: { identityId: identity, emailId: '#d' } } }, 's'],
      ])
      assert.ok(s.created?.s, JSON.stringify(s))
      const stored = only(
        await h.call([
          ['Email/get', { accountId: A, ids: [e.created.d.id], properties: ['header:Cc', 'header:Bcc'] }, 'g'],
        ]),
      ).list[0]
      assert.equal(stored['header:Cc'], null)
      assert.equal(stored['header:Bcc'], bcc.length ? ' secret@remote.example' : null)
      const text = Buffer.from(queue.items.at(-1)?.body as Uint8Array).toString('latin1')
      const head = text.slice(0, text.indexOf('\r\n\r\n'))
      assert.doesNotMatch(head, /\r(?!\n)|(?<!\r)\n|^[ \t]*\r$/m, JSON.stringify(head))
      assert.match(head, /^Subject: one block\r$/m)
      assert.match(head, /^Message-ID: /m)
      assert.doesNotMatch(head, /^(Cc|Bcc):/im)
    }
  })

  it('accepts a catch-all address and valid parameters', async () => {
    const r = await submit({
      mailFrom: { email: 'z@alias.example.com', parameters: { BODY: '8BITMIME', ENVID: 'a+2Bb' } },
      rcptTo: [{ email: 'dave@remote.example', parameters: { NOTIFY: 'FAILURE,DELAY' } }],
    })
    assert.ok(r.created?.s, JSON.stringify(r))
  })
})
