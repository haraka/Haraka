import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { ALICE, type Harness, harness, type Json, only } from './support.ts'

const A = ALICE.accountId

/** Parsed header forms of delivered mail (RFC 8621 §4.1.2), read through Email/get. */
describe('header:Name:asForm on delivered mail', () => {
  let h: Harness
  let id: string
  const RAW = [
    'From: "  James Smythe" <james@example.com>, Friends:',
    '  jane@example.com, =?UTF-8?Q?John_Sm=C3=AEth?=',
    '  <john@example.com>;',
    'To: undisclosed-recipients:;, localpart, (only a comment) solo@example.com (Solo Comment)',
    'Cc: "Only Name" <>, , a@b',
    'Bcc: <broken@>',
    'Subject: =?UTF-8?B?Q2Fmw6k=?= =?UTF-8?B?IGNvbnRyb2wgAQ==?=  and  plain ',
    'Date: Tue, 3 Nov 2026 07:08:09 EST',
    'Resent-Date: Tue, 3 Nov 2026 07:08:09 pdt (Pacific)',
    'X-Date-A: Tue, 3 Nov 2026 07:08:09 A',
    'X-Date-None: Tue, 3 Nov 2026 07:08:09',
    'X-Date-Bad: not a date',
    'X-Date-Offset: Tue, 3 Nov 2026 07:08:09 +0130',
    'Message-ID: <id@example.com>',
    'References: <a@example.com>',
    '  <b@example.com> (comment)',
    'X-Ids-Bad: nothing here',
    'List-Unsubscribe: <mailto:x@example.com?subject=un subscribe>, (c) <https://example.com/u>',
    'List-Post: NO (posting not allowed)',
    'Keywords: one, two',
    'X-Nfc: =?UTF-8?Q?e=CC=81?=',
    'X-Twice: first',
    'X-Twice: second',
    'MIME-Version: 1.0',
    'Content-Type: text/plain',
    '',
    'body',
    '',
  ].join('\n')

  before(async () => {
    h = await harness()
    await h.deliver(RAW, { date: Date.UTC(2026, 10, 3, 12, 0, 0, 250) })
    id = only(await h.call([['Email/query', { accountId: A }, 'q']])).ids[0]
  })
  after(() => h.close())

  const get = async (properties: string[]) =>
    only(await h.call([['Email/get', { accountId: A, ids: [id], properties }, 'g']])).list[0]

  it('parses addresses with groups, encoded words and comments', async () => {
    const e = await get(['from', 'header:From:asGroupedAddresses', 'to', 'header:To:asGroupedAddresses'])
    assert.deepEqual(e.from, [
      { name: 'James Smythe', email: 'james@example.com' },
      { name: null, email: 'jane@example.com' },
      { name: 'John Smîth', email: 'john@example.com' },
    ])
    assert.deepEqual(e['header:From:asGroupedAddresses'], [
      { name: null, addresses: [{ name: 'James Smythe', email: 'james@example.com' }] },
      {
        name: 'Friends',
        addresses: [
          { name: null, email: 'jane@example.com' },
          { name: 'John Smîth', email: 'john@example.com' },
        ],
      },
    ])
    assert.deepEqual(e['header:To:asGroupedAddresses'], [
      { name: 'undisclosed-recipients', addresses: [] },
      {
        name: null,
        addresses: [
          { name: null, email: 'localpart' },
          { name: 'Solo Comment', email: 'solo@example.com' },
        ],
      },
    ])
    const odd = await get(['cc', 'bcc'])
    assert.deepEqual(odd.cc, [
      { name: 'Only Name', email: '' },
      { name: null, email: 'a@b' },
    ])
    assert.deepEqual(odd.bcc, [{ name: null, email: 'broken' }])
    assert.deepEqual(
      e.to.map((a: Json) => a.email),
      ['localpart', 'solo@example.com'],
    )
  })

  it('reads Text: encoded words decoded, controls dropped, leading spaces removed, NFC', async () => {
    const e = await get(['subject', 'header:Subject', 'header:Keywords:asText', 'header:X-Nfc:asText'])
    assert.equal(e.subject, 'Café control   and  plain ')
    assert.equal(e['header:Subject'].startsWith(' =?UTF-8?B?'), true)
    assert.equal(e['header:Keywords:asText'], 'one, two')
    assert.equal(e['header:X-Nfc:asText'], 'é'.normalize('NFC'))
  })

  it('reads dates with numeric, named and missing zones', async () => {
    const e = await get([
      'sentAt',
      'receivedAt',
      'header:Resent-Date:asDate',
      'header:X-Date-A:asDate',
      'header:X-Date-None:asDate',
      'header:X-Date-Bad:asDate',
      'header:X-Date-Offset:asDate',
    ])
    assert.equal(e.sentAt, '2026-11-03T07:08:09-05:00')
    // receivedAt is reported at whole seconds, as IMAP INTERNALDATE
    assert.equal(e.receivedAt, '2026-11-03T12:00:00Z')
    assert.equal(e['header:Resent-Date:asDate'], '2026-11-03T07:08:09-07:00')
    assert.equal(e['header:X-Date-A:asDate'], '2026-11-03T07:08:09Z')
    assert.equal(e['header:X-Date-None:asDate'], '2026-11-03T07:08:09Z')
    assert.equal(e['header:X-Date-Bad:asDate'], null)
    assert.equal(e['header:X-Date-Offset:asDate'], '2026-11-03T07:08:09+01:30')
  })

  it('reads message ids and URLs, null when there are none', async () => {
    const e = await get([
      'messageId',
      'references',
      'header:X-Ids-Bad:asMessageIds',
      'header:List-Unsubscribe:asURLs',
      'header:List-Post:asURLs',
      'header:X-Missing:asURLs',
      'header:X-Missing:all',
    ])
    assert.deepEqual(e.messageId, ['id@example.com'])
    assert.deepEqual(e.references, ['a@example.com', 'b@example.com'])
    assert.equal(e['header:X-Ids-Bad:asMessageIds'], null)
    assert.deepEqual(e['header:List-Unsubscribe:asURLs'], [
      'mailto:x@example.com?subject=unsubscribe',
      'https://example.com/u',
    ])
    assert.equal(e['header:List-Post:asURLs'], null)
    assert.equal(e['header:X-Missing:asURLs'], null)
    assert.deepEqual(e['header:X-Missing:all'], [])
  })

  it('returns the last instance, or all of them', async () => {
    const e = await get(['header:X-Twice', 'header:x-twice:all', 'header:X-Twice:asText:all'])
    assert.equal(e['header:X-Twice'], ' second')
    assert.deepEqual(e['header:x-twice:all'], [' first', ' second'])
    assert.deepEqual(e['header:X-Twice:asText:all'], ['first', 'second'])
  })

  it('refuses malformed header properties and forbidden forms', async () => {
    for (const p of [
      'header:',
      'header:X:asRaw:all:more',
      'header:X:foo',
      'header:X:asraw',
      'header:From:asText',
      'header:Received:asDate',
      'header:Return-Path:asAddresses',
      'header:Subject:asURLs',
      'header:Message-ID:asDate',
      'header:Date:asText',
      'header:List-Help:asText',
    ]) {
      const [r] = await h.call([['Email/get', { accountId: A, ids: [id], properties: [p] }, 'g']])
      assert.deepEqual([r?.[0], r?.[1].type], ['error', 'invalidArguments'], p)
    }
    const ok = await get(['header:List-Id:asAddresses', 'header:Received', 'header:X-Any:asDate'])
    assert.deepEqual([ok['header:List-Id:asAddresses'], ok['header:Received']], [null, null])
  })
})
