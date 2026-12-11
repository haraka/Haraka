import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { ALICE, type Harness, harness, type Json, message, only } from './support.ts'

const A = ALICE.accountId

const RICH = [
  'From: =?UTF-8?Q?J=C3=B6rg?= <joerg@example.org>',
  'Sender: list@example.org',
  'Reply-To: replies@example.org',
  'To: Friends: anna@example.org, "Ben B." <ben@example.org>;, solo@example.org',
  'Cc: cc@example.org',
  'Bcc: hidden@example.org',
  'Subject: =?ISO-8859-1?Q?Gr=FC=DFe?= from',
  ' the road',
  'Date: Tue, 3 Nov 2026 08:30:00 -0500',
  'Message-ID: <rich@example.org>',
  'In-Reply-To: <parent@example.org>',
  'References: <root@example.org> <parent@example.org>',
  'List-Unsubscribe: <mailto:leave@example.org>, <https://example.org/leave>',
  'X-Custom: first',
  'X-Custom: second',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="outer"',
  '',
  '--outer',
  'Content-Type: multipart/alternative; boundary="alt"',
  '',
  '--alt',
  'Content-Type: text/plain; charset=utf-8',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  'Hall=C3=B6chen, a long plain text body that goes on and on.',
  '--alt',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<p>Hallöchen, <b>html</b></p>',
  '--alt--',
  '--outer',
  'Content-Type: text/plain; charset=iso-8859-1; name="notes.txt"',
  'Content-Disposition: attachment; filename="notes.txt"',
  'Content-Transfer-Encoding: base64',
  'Content-Language: de',
  '',
  'R3L832UgYXVzIEv2bG4=',
  '--outer',
  'Content-Type: text/plain; charset=utf-8',
  'Content-Disposition: attachment; filename="broken.txt"',
  'Content-Transfer-Encoding: base64',
  '',
  'b2sg//4gYnl0ZXM=',
  '--outer',
  'Content-Type: text/plain; charset=x-klingon',
  'Content-Disposition: attachment; filename="klingon.txt"',
  '',
  'Qapla',
  '--outer',
  'Content-Type: image/png',
  'Content-Disposition: inline',
  'Content-ID: <logo@example.org>',
  'Content-Transfer-Encoding: base64',
  '',
  'iVBORw0KGgo=',
  '--outer--',
  '',
].join('\n')

describe('Email/get', () => {
  let h: Harness
  let id: string
  const get = async (args: Json) =>
    (await h.call([['Email/get', { accountId: A, ids: [id], ...args }, 'g']]))[0] as Json
  const one = async (args: Json) => {
    const [name, r] = await get(args)
    assert.equal(name, 'Email/get', JSON.stringify(r))
    return r.list[0]
  }
  const error = async (args: Json) => {
    const [name, r] = await get(args)
    assert.equal(name, 'error')
    return r.type
  }

  before(async () => {
    h = await harness()
    await h.deliver(RICH, { flags: ['\\Seen', '$Work'], date: Date.UTC(2026, 10, 3, 14) })
    id = only(await h.call([['Email/query', { accountId: A }, 'q']])).ids[0]
  })
  after(() => h.close())

  it('returns the default properties, not headers or bodyStructure', async () => {
    const e = await one({})
    assert.equal(e.headers, undefined)
    assert.equal(e.bodyStructure, undefined)
    assert.deepEqual(e.keywords, { $seen: true, $work: true })
    assert.equal(e.subject, 'Grüße from the road')
    assert.deepEqual(e.from, [{ name: 'Jörg', email: 'joerg@example.org' }])
    assert.deepEqual(e.sender, [{ name: null, email: 'list@example.org' }])
    assert.deepEqual(e.replyTo, [{ name: null, email: 'replies@example.org' }])
    assert.deepEqual(
      e.to.map((a: Json) => a.email),
      ['anna@example.org', 'ben@example.org', 'solo@example.org'],
    )
    assert.deepEqual(e.cc, [{ name: null, email: 'cc@example.org' }])
    assert.deepEqual(e.bcc, [{ name: null, email: 'hidden@example.org' }])
    assert.deepEqual(e.messageId, ['rich@example.org'])
    assert.deepEqual(e.inReplyTo, ['parent@example.org'])
    assert.deepEqual(e.references, ['root@example.org', 'parent@example.org'])
    assert.equal(e.sentAt, '2026-11-03T08:30:00-05:00')
    assert.equal(e.hasAttachment, true)
    assert.match(e.preview, /Hallöchen/)
    assert.deepEqual(e.bodyValues, {})
    assert.deepEqual(
      e.textBody.map((p: Json) => p.type),
      ['text/plain', 'image/png'],
    )
    assert.deepEqual(
      e.htmlBody.map((p: Json) => p.type),
      ['text/html', 'image/png'],
    )
    assert.deepEqual(
      e.attachments.map((p: Json) => p.name),
      ['notes.txt', 'broken.txt', 'klingon.txt'],
    )
    const notes = e.attachments[0]
    assert.deepEqual(
      [notes.disposition, notes.charset, notes.language, notes.size > 0, typeof notes.blobId],
      ['attachment', 'iso-8859-1', ['de'], true, 'string'],
    )
    // an inline image in multipart/mixed is shown in the body (RFC 8621 §4.1.4 parseStructure)
    assert.equal(e.textBody[1].cid, 'logo@example.org')
  })

  it('reads header fields in every parsed form (RFC 8621 §4.1.2)', async () => {
    const e = await one({
      properties: [
        'header:Subject',
        'header:subject:asText',
        'header:From:asAddresses',
        'header:To:asGroupedAddresses',
        'header:References:asMessageIds',
        'header:Date:asDate',
        'header:List-Unsubscribe:asURLs',
        'header:X-Custom',
        'header:X-Custom:all',
        'header:X-Custom:asText:all',
        'header:X-Missing',
        'header:X-Missing:all',
      ],
    })
    assert.equal(e['header:Subject'], ' =?ISO-8859-1?Q?Gr=FC=DFe?= from\r\n the road')
    assert.equal(e['header:subject:asText'], 'Grüße from the road')
    assert.deepEqual(e['header:From:asAddresses'], [{ name: 'Jörg', email: 'joerg@example.org' }])
    assert.deepEqual(e['header:To:asGroupedAddresses'], [
      {
        name: 'Friends',
        addresses: [
          { name: null, email: 'anna@example.org' },
          { name: 'Ben B.', email: 'ben@example.org' },
        ],
      },
      { name: null, addresses: [{ name: null, email: 'solo@example.org' }] },
    ])
    assert.deepEqual(e['header:References:asMessageIds'], ['root@example.org', 'parent@example.org'])
    assert.equal(e['header:Date:asDate'], '2026-11-03T08:30:00-05:00')
    assert.deepEqual(e['header:List-Unsubscribe:asURLs'], ['mailto:leave@example.org', 'https://example.org/leave'])
    assert.equal(e['header:X-Custom'], ' second')
    assert.deepEqual(e['header:X-Custom:all'], [' first', ' second'])
    assert.deepEqual(e['header:X-Custom:asText:all'], ['first', 'second'])
    assert.equal(e['header:X-Missing'], null)
    assert.deepEqual(e['header:X-Missing:all'], [])
  })

  it('rejects header forms a field may not take and malformed header properties', async () => {
    for (const p of [
      'header:From:asDate',
      'header:Subject:asAddresses',
      'header:X:asBogus',
      'header:X:asText:all:more',
      'header:',
    ])
      assert.equal(await error({ properties: [p] }), 'invalidArguments', p)
    assert.equal(await error({ properties: ['nope'] }), 'invalidArguments')
    assert.equal(await error({ bodyProperties: ['nope'] }), 'invalidArguments')
    assert.equal(await error({ bodyProperties: ['header:Subject:asDate'] }), 'invalidArguments')
    assert.equal(await error({ maxBodyValueBytes: -1 }), 'invalidArguments')
    assert.equal(await error({ fetchAllBodyValues: 'yes' }), 'invalidArguments')
    assert.equal(await error({ ids: null }), 'requestTooLarge')
  })

  it('returns the raw header list and the body structure with chosen body properties', async () => {
    const e = await one({
      properties: ['headers', 'bodyStructure'],
      bodyProperties: ['partId', 'type', 'subParts', 'headers', 'header:Content-Type:asText'],
    })
    assert.deepEqual(e.headers.slice(0, 2), [
      { name: 'From', value: ' =?UTF-8?Q?J=C3=B6rg?= <joerg@example.org>' },
      { name: 'Sender', value: ' list@example.org' },
    ])
    const root = e.bodyStructure
    assert.equal(root.type, 'multipart/mixed')
    assert.equal(root.partId, null)
    assert.match(root['header:Content-Type:asText'], /^multipart\/mixed/)
    const alt = root.subParts[0]
    assert.deepEqual(
      alt.subParts.map((p: Json) => [p.type, p.subParts]),
      [
        ['text/plain', null],
        ['text/html', null],
      ],
    )
    assert.ok(alt.subParts[0].headers.some((x: Json) => x.name === 'Content-Transfer-Encoding'))
    assert.equal(root.subParts.length, 5)
  })

  it('fetches body values by kind, decoding transfer encodings and charsets', async () => {
    const parts = await one({ properties: ['textBody', 'htmlBody', 'attachments'] })
    const [text, html] = [parts.textBody[0].partId, parts.htmlBody[0].partId]
    const [latin, broken, klingon] = parts.attachments.map((p: Json) => p.partId)
    const image = parts.textBody[1].partId
    const values = async (args: Json) => (await one({ properties: ['bodyValues'], ...args })).bodyValues
    // the inline image is in textBody and htmlBody but is not text/*
    assert.deepEqual(Object.keys(await values({ fetchTextBodyValues: true })), [text])
    assert.deepEqual(Object.keys(await values({ fetchHTMLBodyValues: true })), [html])
    const all = await values({ fetchAllBodyValues: true })
    assert.deepEqual(Object.keys(all).toSorted(), [text, html, latin, broken, klingon].toSorted())
    assert.equal(all[image], undefined)
    assert.deepEqual(all[text], {
      value: 'Hallöchen, a long plain text body that goes on and on.',
      isEncodingProblem: false,
      isTruncated: false,
    })
    assert.equal(all[latin].value, 'Grüße aus Köln')
    assert.equal(all[latin].isEncodingProblem, false)
    assert.deepEqual([all[broken].value, all[broken].isEncodingProblem], ['ok \ufffd\ufffd bytes', true])
    assert.deepEqual([all[klingon].value.trim(), all[klingon].isEncodingProblem], ['Qapla', true])
  })

  it('truncates body values at maxBodyValueBytes without splitting a character', async () => {
    const parts = await one({ properties: ['textBody'] })
    const text = parts.textBody[0].partId
    const cut = (await one({ properties: ['bodyValues'], fetchTextBodyValues: true, maxBodyValueBytes: 5 })).bodyValues
    // "Hallö" is 6 bytes: the ö does not fit
    assert.deepEqual(cut[text], { value: 'Hall', isEncodingProblem: false, isTruncated: true })
    const whole = (await one({ properties: ['bodyValues'], fetchTextBodyValues: true, maxBodyValueBytes: 0 }))
      .bodyValues
    assert.equal(whole[text].isTruncated, false)
  })

  it('answers metadata-only properties without reading the message and reports unknown ids', async () => {
    const r = only(
      await h.call([
        ['Email/get', { accountId: A, ids: [id, 'missing'], properties: ['size', 'receivedAt', 'blobId'] }, 'g'],
      ]),
    )
    assert.deepEqual(Object.keys(r.list[0]).toSorted(), ['blobId', 'id', 'receivedAt', 'size'])
    assert.equal(r.list[0].receivedAt, '2026-11-03T14:00:00Z')
    assert.deepEqual(r.notFound, ['missing'])
  })
})

describe('SearchSnippet/get', () => {
  let h: Harness
  let ids: string[]
  const LONG = `${'Filler words before the match. '.repeat(10)}The secret ingredient is cardamom & <love>.`
  before(async () => {
    h = await harness()
    await h.deliver(message({ subject: 'Cardamom <buns> & tea', body: LONG, id: 'snip1' }), { date: 2 })
    await h.deliver(message({ subject: 'Nothing here', body: 'plain words only', id: 'snip2' }), { date: 1 })
    ids = only(await h.call([['Email/query', { accountId: A }, 'q']])).ids
  })
  after(() => h.close())

  const snippets = async (filter: Json, emailIds: Json = ids) =>
    only(await h.call([['SearchSnippet/get', { accountId: A, filter, emailIds }, 's']]))

  it('marks the terms in the subject and a preview around the first body match, HTML-escaped', async () => {
    const r = await snippets({ text: 'cardamom' })
    const [first, second] = r.list
    assert.equal(first.subject, '<mark>Cardamom</mark> &lt;buns&gt; &amp; tea')
    assert.match(first.preview, /^.{0,60}The secret ingredient is <mark>cardamom<\/mark> &amp; &lt;love&gt;\.$/)
    assert.ok(!first.preview.startsWith('Filler words before the match. Filler words before the match. Filler'))
    assert.deepEqual(second, { emailId: ids[1], subject: null, preview: null })
    assert.equal(r.notFound, null)
  })

  it('takes subject terms from subject conditions and body terms from body conditions', async () => {
    const [first] = (
      await snippets({ operator: 'AND', conditions: [{ subject: 'tea' }, { body: 'secret ingredient' }] })
    ).list
    assert.equal(first.subject, 'Cardamom &lt;buns&gt; &amp; <mark>tea</mark>')
    assert.match(first.preview, /The <mark>secret<\/mark> <mark>ingredient<\/mark> is/)
  })

  it('highlights nothing for negated terms, a filter without text, or no filter', async () => {
    for (const filter of [{ operator: 'NOT', conditions: [{ text: 'cardamom' }] }, { hasKeyword: '$seen' }, null]) {
      const [first] = (await snippets(filter)).list
      assert.deepEqual([first.subject, first.preview], [null, null], JSON.stringify(filter))
    }
    const [first] = (await snippets({ operator: 'OR' })).list
    assert.equal(first.subject, null)
  })

  it('previews the start of the body when only the subject matches', async () => {
    const [first] = (await snippets({ operator: 'OR', conditions: [{ subject: 'buns' }, { body: 'absent' }] })).list
    assert.equal(first.subject, 'Cardamom &lt;<mark>buns</mark>&gt; &amp; tea')
    assert.equal(first.preview, null)
  })

  it('resolves creation ids, reports unknown ids and checks its arguments', async () => {
    const drafts = only(
      await h.call([['Mailbox/get', { accountId: A, ids: null, properties: ['role'] }, 'm']]),
    ).list.find((m: Json) => m.role === 'drafts').id
    const [, s] = await h.call([
      [
        'Email/set',
        {
          accountId: A,
          create: {
            c: {
              mailboxIds: { [drafts]: true },
              subject: 'fresh cardamom',
              textBody: [{ partId: 't' }],
              bodyValues: { t: { value: 'x' } },
            },
          },
        },
        'e',
      ],
      ['SearchSnippet/get', { accountId: A, filter: { subject: 'fresh' }, emailIds: ['#c', 'missing'] }, 's'],
    ])
    assert.equal(s[1].list[0].subject, '<mark>fresh</mark> cardamom')
    assert.deepEqual(s[1].notFound, ['missing'])
    const err = async (args: Json) => (await h.call([['SearchSnippet/get', { accountId: A, ...args }, 's']]))[0][1].type
    assert.equal(await err({ filter: null }), 'invalidArguments')
    assert.equal(await err({ filter: 'x', emailIds: ids }), 'invalidArguments')
    assert.equal(await err({ emailIds: Array.from({ length: 10_000 }, (_, i) => `e${i}`) }), 'requestTooLarge')
  })
})
