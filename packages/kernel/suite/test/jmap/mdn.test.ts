import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { reportFields } from '../../src/jmap/mail/mdn.ts'
import { ALICE, type Harness, harness, type Json, message, only, USING } from './support.ts'

const A = ALICE.accountId
const M = [...USING, 'urn:ietf:params:jmap:mdn']
const DISPLAYED = { actionMode: 'manual-action', sendingMode: 'mdn-sent-manually', type: 'displayed' }

describe('MDN (RFC 9007)', () => {
  let h: Harness
  let identity: string
  let asking: string
  let plain: string
  const call = (calls: unknown[][]) => h.call(calls, { using: M })
  before(async () => {
    h = await harness()
    const raw = message({ subject: 'World domination', id: 'wd@example.org' }).replace(
      'MIME-Version: 1.0',
      'Disposition-Notification-To: Carol <carol@example.org>\nOriginal-Recipient: rfc822; alice@example.com\nMIME-Version: 1.0',
    )
    await h.deliver(raw)
    await h.deliver(message({ subject: 'no receipt please', id: 'plain@example.org' }))
    const q = only(
      await call([['Email/query', { accountId: A, sort: [{ property: 'receivedAt', isAscending: true }] }, 'q']]),
    )
    ;[asking, plain] = q.ids
    identity = only(await call([['Identity/get', { accountId: A }, 'i']])).list[0].id
  })
  after(() => h.close())

  const sendFor = (emailId: string, mdn: Json = {}, update: Json = { 'keywords/$mdnsent': true }) =>
    call([
      [
        'MDN/send',
        {
          accountId: A,
          identityId: identity,
          send: { k: { forEmailId: emailId, disposition: DISPLAYED, ...mdn } },
          onSuccessUpdateEmail: { '#k': update },
        },
        's',
      ],
    ])

  it('sends a multipart/report to Disposition-Notification-To and sets $mdnsent', async () => {
    const res = await sendFor(asking, {
      reportingUA: 'joes-pc.example.com; Foomail 97.1',
      extensionFields: { 'X-Ext': 'v' },
      includeOriginalMessage: true,
    })
    assert.deepEqual(
      res.map((r: Json) => r[0]),
      ['MDN/send', 'Email/set'],
    )
    const sent = res[0][1].sent.k
    assert.equal(sent.finalRecipient, 'rfc822; alice@example.com')
    assert.equal(sent.originalMessageId, '<wd@example.org>')
    assert.equal(sent.originalRecipient, 'rfc822; alice@example.com')
    assert.equal(sent.subject, 'Read: World domination')
    const item = h.queue.items.at(-1)
    assert.equal(item?.req.mailFrom.address, '')
    assert.deepEqual(
      item?.req.rcpts.map((r) => r.address.address),
      ['carol@example.org'],
    )
    const text = Buffer.from(item?.body as Uint8Array).toString()
    assert.match(text, /^Content-Type: multipart\/report; report-type=disposition-notification;/m)
    assert.match(text, /^Disposition: manual-action\/mdn-sent-manually; displayed$/m)
    assert.match(text, /^Reporting-UA: joes-pc\.example\.com; Foomail 97\.1$/m)
    assert.match(text, /^X-Ext: v$/m)
    assert.match(text, /^Content-Type: message\/rfc822$/m)
    const kw = only(await call([['Email/get', { accountId: A, ids: [asking], properties: ['keywords'] }, 'g']])).list[0]
    assert.equal(kw.keywords.$mdnsent, true)
    const again = only(await sendFor(asking))
    assert.equal(again.notSent.k.type, 'mdnAlreadySent')

    const up = (await (
      await h.fetch(`/jmap/upload/${A}/`, { method: 'POST', body: item?.body as Uint8Array })
    ).json()) as Json
    const parsed = only(await call([['MDN/parse', { accountId: A, blobIds: [up.blobId, plain, 'nope'] }, 'p']]))
    const mdn = parsed.parsed[up.blobId]
    assert.equal(mdn.forEmailId, asking)
    assert.deepEqual(mdn.disposition, DISPLAYED)
    assert.equal(mdn.finalRecipient, 'rfc822; alice@example.com')
    assert.equal(mdn.originalMessageId, '<wd@example.org>')
    assert.equal(mdn.reportingUA, 'joes-pc.example.com; Foomail 97.1')
    assert.equal(mdn.includeOriginalMessage, true)
    assert.deepEqual(mdn.extensionFields, { 'x-ext': 'v' })
    assert.match(mdn.textBody, /receipt/)
    assert.equal(mdn.subject, 'Read: World domination')
    const blobOf = only(await call([['Email/get', { accountId: A, ids: [plain], properties: ['blobId'] }, 'g']]))
      .list[0].blobId
    const parsed2 = only(await call([['MDN/parse', { accountId: A, blobIds: [blobOf, 'nope'] }, 'p']]))
    assert.deepEqual([parsed2.notParsable, parsed2.notFound, parsed2.parsed], [[blobOf], ['nope'], null])
  })

  it('a decoded Subject or display name with a line break cannot add a header to the report', async () => {
    const raw = message({ subject: '=?UTF-8?Q?hi=0D=0ABcc:_victim@evil.example?=', id: 'inj@example.org' }).replace(
      'MIME-Version: 1.0',
      'Disposition-Notification-To: =?UTF-8?Q?Eve=0D=0AReply-To=3A_eve=40evil.example?= <eve@example.org>\nMIME-Version: 1.0',
    )
    await h.deliver(raw)
    const q = only(
      await call([['Email/query', { accountId: A, filter: { header: ['Message-ID', 'inj@example.org'] } }, 'q']]),
    )
    const res = await sendFor(q.ids[0])
    assert.ok(res[0][1].sent.k, JSON.stringify(res[0][1]))
    const text = Buffer.from(h.queue.items.at(-1)?.body as Uint8Array).toString()
    const head = text.slice(0, text.indexOf('\r\n\r\n'))
    assert.doesNotMatch(head, /^(Bcc|Reply-To):/im)
    for (const line of head.split('\r\n')) assert.match(line, /^([!-9;-~]+:|[ \t])/, line)
  })

  it('sends no report to a Disposition-Notification-To that is not one RFC 5321 mailbox', async () => {
    for (const [i, dnt] of ['"x> NOTIFY=SUCCESS"@evil.example', 'postmaster'].entries()) {
      const id = `dnt${i}@example.org`
      await h.deliver(
        message({ subject: 'bad dnt', id }).replace(
          'MIME-Version: 1.0',
          `Disposition-Notification-To: ${dnt}\nMIME-Version: 1.0`,
        ),
      )
      const q = only(await call([['Email/query', { accountId: A, filter: { header: ['Message-ID', id] } }, 'q']]))
      const queued = h.queue.items.length
      const res = await sendFor(q.ids[0])
      assert.equal(res[0][1].notSent?.k?.type, 'invalidRecipients', dnt)
      assert.equal(h.queue.items.length, queued)
    }
  })

  it('refuses bad requests', async () => {
    const errs = await call([
      ['MDN/send', { accountId: A, identityId: 'nope', send: {} }, 'a'],
      ['MDN/send', { accountId: A, identityId: identity, send: [] }, 'b'],
      [
        'MDN/send',
        { accountId: A, identityId: identity, send: { k: { forEmailId: plain, disposition: DISPLAYED } } },
        'c',
      ],
      ['MDN/send', { accountId: 'other', identityId: identity, send: {} }, 'd'],
      ['MDN/parse', { accountId: 'other', blobIds: [] }, 'e'],
      ['MDN/parse', { accountId: A, blobIds: Array(501).fill('x') }, 'f'],
    ])
    assert.deepEqual(
      errs.map((e: Json) => e[1].type),
      [
        'invalidArguments',
        'invalidArguments',
        'invalidArguments',
        'invalidArguments',
        'invalidArguments',
        'requestTooLarge',
      ],
    )
    const r = only(
      await call([
        [
          'MDN/send',
          {
            accountId: A,
            identityId: identity,
            send: {
              a: { forEmailId: plain, disposition: DISPLAYED },
              b: { forEmailId: plain, disposition: { ...DISPLAYED, type: 'eaten' } },
              c: { forEmailId: 'nope', disposition: DISPLAYED },
              d: { forEmailId: plain, disposition: DISPLAYED, finalRecipient: 'rfc822; mallory@evil.example' },
              e: { forEmailId: plain, disposition: DISPLAYED, mdnGateway: 'x', extensionFields: { 'bad name': 'x' } },
            },
            onSuccessUpdateEmail: Object.fromEntries(
              ['a', 'b', 'c', 'd', 'e'].map((k) => [`#${k}`, { keywords: { $mdnsent: true } }]),
            ),
          },
          's',
        ],
      ]),
    )
    assert.deepEqual(Object.fromEntries(Object.entries(r.notSent).map(([k, v]) => [k, (v as Json).type])), {
      a: 'notFound',
      b: 'invalidProperties',
      c: 'notFound',
      d: 'notFound',
      e: 'invalidProperties',
    })
  })

  it('reads RFC 8098 report fields, unfolding continuation lines', () => {
    assert.deepEqual(reportFields('Reporting-UA: a;\r\n  b\r\nError: x\r\nbad line\r\n'), [
      ['reporting-ua', 'a; b'],
      ['error', 'x'],
    ])
  })
})
