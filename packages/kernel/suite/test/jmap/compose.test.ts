import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { fold } from '../../src/jmap/mail/compose.ts'
import { ALICE, type Harness, harness, type Json, message, only } from './support.ts'

const A = ALICE.accountId
const BODY_PROPS = [
  'partId',
  'blobId',
  'size',
  'name',
  'type',
  'charset',
  'disposition',
  'cid',
  'language',
  'location',
  'subParts',
]

describe('Email/set create (RFC 8621 §4.6)', () => {
  let h: Harness
  let drafts: string
  before(async () => {
    h = await harness({ now: () => Date.UTC(2026, 10, 29, 8, 30, 0) })
    const boxes = only(await h.call([['Mailbox/get', { accountId: A, ids: null }, 'm']])).list as Json[]
    drafts = boxes.find((m) => m.role === 'drafts').id
  })
  after(() => h.close())

  /** Creates one email; returns its created entry or its SetError. */
  async function create(email: Json): Promise<{ created?: Json; error?: Json }> {
    const r = only(
      await h.call([['Email/set', { accountId: A, create: { c: { mailboxIds: { [drafts]: true }, ...email } } }, 's']]),
    )
    return { created: r.created?.c, error: r.notCreated?.c }
  }

  async function refused(email: Json, property?: string): Promise<Json> {
    const { created, error } = await create(email)
    assert.equal(created, undefined, `created ${JSON.stringify(email)}`)
    assert.equal(error.type, 'invalidProperties', JSON.stringify(error))
    if (property) assert.deepEqual(error.properties, [property])
    return error
  }

  const raw = async (blobId: string) => {
    const res = await h.fetch(`/jmap/download/${A}/${blobId}/m.eml?accept=message/rfc822`)
    assert.equal(res.status, 200)
    return Buffer.from(await res.arrayBuffer()).toString('latin1')
  }

  async function get(id: string, properties: string[], extra: Json = {}): Promise<Json> {
    return only(
      await h.call([['Email/get', { accountId: A, ids: [id], properties, bodyProperties: BODY_PROPS, ...extra }, 'g']]),
    ).list[0]
  }

  /** Header section of a raw message, unfolded, as [name, value] pairs. */
  const headerSection = (text: string) =>
    (text.split('\r\n\r\n')[0] as string)
      .replace(/\r\n(?=[ \t])/g, '')
      .split('\r\n')
      .map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1)])

  it('a control character in a Subject or display name goes out as an encoded word', async () => {
    const { created } = await create({ from: [{ name: 'Eve\x01', email: 'eve@example.org' }], subject: 'a\0b' })
    const text = await raw(created?.blobId)
    const head = text.split('\r\n\r\n')[0] as string
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the assertion is about control characters
    assert.doesNotMatch(head, /[\x00-\x08\x0b\x0c\x0e-\x1f]/)
    assert.match(head, /^Subject: =\?UTF-8\?B\?YQBi\?=$/m)
    assert.match(head, /^From: =\?UTF-8\?B\?RXZlAQ==\?= <eve@example\.org>$/m)
  })

  it('round-trips the convenience properties', async () => {
    const email = {
      from: [{ name: 'Doe, John', email: 'john@example.org' }],
      sender: [{ name: null, email: 'secretary@example.org' }],
      replyTo: [{ name: '=?not encoded?=', email: 'reply@example.org' }],
      to: [
        { name: 'Zoë Ünïcødé', email: 'zoe@example.org' },
        { name: 'Plain Name', email: 'plain@example.org' },
        { name: 'double  space', email: 'pad@example.org' },
      ],
      cc: [{ name: 'Say "hi" \\ there', email: 'cc@example.org' }],
      bcc: [{ email: 'hidden@example.org' }],
      subject: `Ein sehr langer Betreff mit Umlauten: ${'äöü '.repeat(30)}Ende`,
      sentAt: '2026-11-02T10:00:00-08:00',
      messageId: ['id.1@example.org'],
      inReplyTo: ['parent@example.org'],
      references: ['root@example.org', 'parent@example.org'],
      textBody: [{ partId: 't', type: 'text/plain' }],
      bodyValues: { t: { value: 'Hello' } },
    }
    const { created } = await create(email)
    assert.ok(created.id && created.blobId && created.threadId && created.size > 0)
    const props = ['from', 'sender', 'replyTo', 'to', 'cc', 'subject', 'sentAt', 'messageId', 'inReplyTo']
    const got = await get(created.id, [...props, 'references', 'bcc'])
    for (const p of props) assert.deepEqual(got[p], (email as Json)[p] ?? null, p)
    assert.deepEqual(got.bcc, [{ name: null, email: 'hidden@example.org' }])
    assert.deepEqual(got.references, email.references)
    const text = await raw(created.blobId)
    for (const line of text.split('\r\n\r\n')[0]?.split('\r\n') ?? []) assert.ok(line.length <= 78, line)
    for (const word of text.match(/=\?[^?]+\?B\?[^?]*\?=/g) ?? []) assert.ok(word.length <= 75, word)
    assert.match(text, /^Date: Mon, 2 Nov 2026 10:00:00 -0800$/m)
    assert.match(text, /^Message-ID: <id\.1@example\.org>$/m)
    assert.match(text, /^Cc: "Say \\"hi\\" \\\\ there" <cc@example\.org>$/m)
    assert.match(text, /^From: "Doe, John" <john@example\.org>$/m)
    assert.match(text, /^Reply-To: =\?UTF-8\?B\?/m)
  })

  it('generates Date and Message-ID when the client gives neither', async () => {
    const { created } = await create({ subject: 'no body at all' })
    const text = await raw(created.blobId)
    assert.match(text, /^Date: Sun, 29 Nov 2026 08:30:00 \+0000$/m)
    assert.match(text, /^Message-ID: <[0-9a-f]{24}@test\.example>$/m)
    assert.match(text, /^Content-Type: text\/plain; charset=utf-8$/m)
    const got = await get(created.id, ['sentAt', 'textBody', 'subject', 'receivedAt'])
    assert.equal(got.sentAt, '2026-11-29T08:30:00Z')
    assert.equal(got.receivedAt, '2026-11-29T08:30:00Z')
    assert.equal(got.subject, 'no body at all')
    assert.equal(got.textBody.length, 1)
  })

  it('writes and reads back every header:Name:asForm', async () => {
    const email = {
      'header:X-Raw': '  keep   this\r\n\tfolded raw',
      'header:X-Text:asText': 'Grüße =?x?= text',
      'header:X-Addr:asAddresses': [{ name: 'Ann', email: 'ann@example.org' }, { email: 'bob@example.org' }],
      'header:X-Group:asGroupedAddresses': [
        { name: null, addresses: [{ name: 'Solo', email: 'solo@example.org' }] },
        {
          name: 'Friends',
          addresses: [
            { name: null, email: 'f1@example.org' },
            { name: 'Fritz Ö', email: 'f2@example.org' },
          ],
        },
        { name: 'Undisclosed recipients', addresses: [] },
      ],
      'header:X-Ids:asMessageIds': ['a@example.org', 'b@example.org'],
      'header:X-When:asDate': '2026-03-04T05:06:07+05:30',
      'header:List-Unsubscribe:asURLs': ['mailto:leave@example.org', 'https://example.org/leave?u=1'],
      'header:X-Many:all': [' one', ' two'],
      'header:X-Dates:asDate:all': ['2026-01-01T00:00:00Z', '2026-07-01T12:00:00.250Z'],
      'header:X-Null': null,
      subject: 'forms',
    }
    const { created, error } = await create(email)
    assert.equal(error, undefined, JSON.stringify(error))
    const props = Object.keys(email).filter((k) => k !== 'header:X-Null')
    const got = await get(created.id, [...props, 'header:X-Many', 'header:X-Raw:all', 'header:X-Group:asAddresses'])
    assert.equal(got['header:X-Raw'], '  keep   this\r\n\tfolded raw')
    assert.deepEqual(got['header:X-Raw:all'], ['  keep   this\r\n\tfolded raw'])
    assert.equal(got['header:X-Text:asText'], 'Grüße =?x?= text')
    assert.deepEqual(got['header:X-Addr:asAddresses'], [
      { name: 'Ann', email: 'ann@example.org' },
      { name: null, email: 'bob@example.org' },
    ])
    assert.deepEqual(got['header:X-Group:asGroupedAddresses'], email['header:X-Group:asGroupedAddresses'])
    assert.deepEqual(
      got['header:X-Group:asAddresses'].map((a: Json) => a.email),
      ['solo@example.org', 'f1@example.org', 'f2@example.org'],
    )
    assert.deepEqual(got['header:X-Ids:asMessageIds'], email['header:X-Ids:asMessageIds'])
    assert.equal(got['header:X-When:asDate'], '2026-03-04T05:06:07+05:30')
    assert.deepEqual(got['header:List-Unsubscribe:asURLs'], email['header:List-Unsubscribe:asURLs'])
    assert.deepEqual(got['header:X-Many:all'], [' one', ' two'])
    assert.equal(got['header:X-Many'], ' two')
    assert.deepEqual(got['header:X-Dates:asDate:all'], ['2026-01-01T00:00:00Z', '2026-07-01T12:00:00Z'])
    const fields = headerSection(await raw(created.blobId))
    assert.ok(!fields.some(([n]) => n === 'X-Null'))
    assert.deepEqual(
      fields.filter(([n]) => n === 'X-Many').map(([, v]) => v),
      [' one', ' two'],
    )
  })

  it('refuses two properties for one header field', async () => {
    await refused({ from: [{ email: 'a@example.org' }], 'header:From:asAddresses': [{ email: 'b@example.org' }] })
    await refused({ 'header:Subject': ' x', 'header:subject:asText': 'y' })
    await refused({ 'header:X-A': ' 1', 'header:x-a:all': [' 2'] })
    await refused({ subject: 'x', 'header:SUBJECT:asText': 'y' }, 'subject')
  })

  it('refuses headers, Content-* fields on the Email and forbidden forms', async () => {
    await refused({ headers: [{ name: 'X-A', value: ' 1' }] }, 'headers')
    await refused({ 'header:Content-Type': ' text/html' }, 'header:Content-Type')
    await refused({ 'header:Content-Transfer-Encoding': ' 8bit' }, 'header:Content-Transfer-Encoding')
    await refused({ 'header:From:asText': 'me' }, 'header:From:asText')
    await refused({ 'header:Subject:asAddresses': [] }, 'header:Subject:asAddresses')
    await refused({ 'header:Received:asText': 'x' }, 'header:Received:asText')
    await refused({ 'header:X-A:asNothing': 'x' }, 'header:X-A:asNothing')
    await refused({ 'header:X-A:asRaw:asText': 'x' }, 'header:X-A:asRaw:asText')
    await refused({ 'header:Bad Name': ' x' }, 'header:Bad Name')
  })

  it('refuses values that do not fit their form', async () => {
    const bad: [string, unknown][] = [
      ['header:X-A', ' line\r\nInjected: yes'],
      ['header:X-A', ' bare\nlf'],
      ['header:X-A', ' bare\rcr'],
      ['header:X-A', 42],
      ['header:X-A:asText', 'two\r\nlines'],
      ['header:X-A:asText', 7],
      ['header:X-A:asAddresses', 'a@example.org'],
      ['header:X-A:asAddresses', [{ name: 'no email' }]],
      ['header:X-A:asAddresses', [{ email: 'a@example.org>, evil@example.org' }]],
      ['header:X-A:asAddresses', [{ name: 'a\r\nb', email: 'a@example.org' }]],
      ['header:X-A:asGroupedAddresses', 'x'],
      ['header:X-A:asGroupedAddresses', [null]],
      ['header:X-A:asGroupedAddresses', [{ addresses: [] }]],
      ['header:X-A:asGroupedAddresses', [{ name: 'g\nh', addresses: [] }]],
      ['header:X-A:asGroupedAddresses', [{ name: 'G', addresses: 'x' }]],
      ['header:X-A:asMessageIds', ['has space@example.org']],
      ['header:X-A:asMessageIds', '<a@b>'],
      ['header:X-A:asDate', 1],
      ['header:X-A:asDate', '2026-02-30T00:00:00Z'],
      ['header:X-A:asDate', '2026-01-01T24:00:00Z'],
      ['header:X-A:asDate', '2026-01-01T00:00:00+25:00'],
      ['header:X-A:asDate', '2026-01-01 00:00:00Z'],
      ['header:X-A:asURLs', ['has space']],
      ['header:X-A:asURLs', 'x'],
      ['header:X-A:all', ' not a list'],
      ['sentAt', 'yesterday'],
      ['subject', ['x']],
      ['to', [{ email: 'x' }, 'y']],
    ]
    for (const [property, value] of bad) await refused({ [property]: value }, property)
  })

  it('refuses server-set and unknown properties', async () => {
    for (const p of ['id', 'blobId', 'threadId', 'size', 'hasAttachment', 'preview']) await refused({ [p]: 'x' }, p)
    await refused({ nope: 1 }, 'nope')
  })

  it('builds multipart/alternative from textBody and htmlBody', async () => {
    const { created } = await create({
      subject: 'alt',
      textBody: [{ partId: 't' }],
      htmlBody: [{ partId: 'h', type: 'TEXT/HTML' }],
      bodyValues: { t: { value: 'plain\nsecond line' }, h: { value: '<p>html</p>', isTruncated: false } },
    })
    const text = await raw(created.blobId)
    assert.match(text, /^Content-Type: multipart\/alternative; boundary="=_[0-9a-f]+"$/m)
    const got = await get(created.id, ['textBody', 'htmlBody', 'attachments', 'bodyValues', 'bodyStructure'], {
      fetchAllBodyValues: true,
    })
    assert.equal(got.bodyStructure.type, 'multipart/alternative')
    assert.deepEqual(
      got.bodyStructure.subParts.map((p: Json) => p.type),
      ['text/plain', 'text/html'],
    )
    assert.equal(got.bodyValues[got.textBody[0].partId].value, 'plain\nsecond line')
    assert.equal(got.bodyValues[got.htmlBody[0].partId].value, '<p>html</p>')
    assert.deepEqual(got.attachments, [])
  })

  it('builds html-only, related with inline cid parts, and mixed with attachments', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
    const up = await h.fetch(`/jmap/upload/${A}/`, {
      method: 'POST',
      body: png,
      headers: { 'content-type': 'image/png' },
    })
    const blobId = ((await up.json()) as Json).blobId
    const longName = `Bericht über das Jahr ${'sehr '.repeat(20)}lang.pdf`
    const { created, error } = await create({
      subject: 'related',
      htmlBody: [{ partId: 'h' }],
      bodyValues: { h: { value: '<img src="cid:logo@x">' } },
      attachments: [
        { blobId, type: 'image/png', cid: 'logo@x', disposition: 'inline', name: 'logo.png' },
        { blobId, type: 'application/pdf', name: longName, size: 999 },
        { blobId, type: 'image/png', cid: 'not-inline@x', disposition: 'attachment', name: 'a b.png' },
        { blobId, type: 'text/csv', charset: 'iso-8859-1', language: ['de', 'en-GB'], location: 'https://e.org/x.csv' },
      ],
    })
    assert.equal(error, undefined, JSON.stringify(error))
    const text = await raw(created.blobId)
    assert.match(text, /^Content-Type: multipart\/mixed; boundary=/m)
    assert.match(text, /^Content-Type: multipart\/related; boundary="[^"]+";\s+type="text\/html"$/m)
    assert.match(text, /filename\*0\*=utf-8''Bericht%20%C3%BCber/)
    for (const line of text.split('\r\n').filter((l) => !/^[A-Za-z0-9+/=]+$/.test(l)))
      assert.ok(line.length <= 78, line)
    const got = await get(created.id, ['bodyStructure', 'htmlBody', 'attachments', 'hasAttachment'])
    const [related, ...files] = got.bodyStructure.subParts
    assert.equal(related.type, 'multipart/related')
    assert.equal(related.subParts[1].cid, 'logo@x')
    assert.equal(related.subParts[1].disposition, 'inline')
    assert.equal(related.subParts[1].name, 'logo.png')
    assert.equal(related.subParts[1].size, png.length)
    assert.deepEqual(
      files.map((p: Json) => [p.type, p.name, p.disposition]),
      [
        ['application/pdf', longName, 'attachment'],
        ['image/png', 'a b.png', 'attachment'],
        ['text/csv', null, null],
      ],
    )
    assert.equal(files[2].charset, 'iso-8859-1')
    assert.deepEqual(files[2].language, ['de', 'en-GB'])
    assert.equal(files[2].location, 'https://e.org/x.csv')
    assert.equal(got.hasAttachment, true)
    const pdf = await h.fetch(`/jmap/download/${A}/${files[0].blobId}/x.pdf`)
    assert.deepEqual(Buffer.from(await pdf.arrayBuffer()), png)
  })

  it('attaches a message/rfc822 blob unencoded', async () => {
    await h.deliver(message({ subject: 'attached 7bit', id: 'inner7@example.org' }))
    await h.deliver(message({ subject: 'attached 8bit', id: 'inner8@example.org', body: 'Grüße' }))
    const q = only(await h.call([['Email/query', { accountId: A, filter: { subject: 'attached' } }, 'q']])).ids
    const inner = only(await h.call([['Email/get', { accountId: A, ids: q, properties: ['blobId', 'subject'] }, 'g']]))
      .list as Json[]
    const { created } = await create({
      subject: 'fwd',
      textBody: [{ partId: 't' }],
      bodyValues: { t: { value: 'see attached' } },
      attachments: inner.map((e) => ({ blobId: e.blobId, type: 'message/rfc822', name: `${e.subject}.eml` })),
    })
    const text = await raw(created.blobId)
    assert.match(text, /^Content-Transfer-Encoding: 7bit\r\n/m)
    assert.match(text, /^Content-Transfer-Encoding: 8bit\r\n/m)
    assert.doesNotMatch(text, /Content-Type: message\/rfc822[^\r]*\r\n(?:[^\r]+\r\n)*Content-Transfer-Encoding: base64/)
    const got = await get(created.id, ['attachments'])
    assert.deepEqual(
      got.attachments.map((p: Json) => p.type),
      ['message/rfc822', 'message/rfc822'],
    )
    const parsed = only(
      await h.call([
        ['Email/parse', { accountId: A, blobIds: [got.attachments[1].blobId], properties: ['subject'] }, 'p'],
      ]),
    )
    assert.ok(Object.values(parsed.parsed).some((e: Json) => e.subject.startsWith('attached')))
  })

  it('builds a bodyStructure tree with its own part headers', async () => {
    const { created, error } = await create({
      subject: 'tree',
      bodyValues: { t: { value: 'text' }, h: { value: '<b>html</b>' }, n: { value: 'note' } },
      bodyStructure: {
        type: 'multipart/mixed',
        'header:X-Part-Root': ' root',
        subParts: [
          {
            type: 'multipart/alternative',
            cid: 'alt@x',
            subParts: [
              { partId: 't', type: 'text/plain', 'header:Content-Description': ' the text' },
              { partId: 'h', type: 'text/html' },
            ],
          },
          { partId: 'n', type: 'text/plain', disposition: 'attachment', name: 'note.txt', 'header:X-Note:asText': 'Ü' },
          { type: 'multipart/related', subParts: [{ partId: 'h', type: 'text/html' }] },
        ],
      },
    })
    assert.equal(error, undefined, JSON.stringify(error))
    const text = await raw(created.blobId)
    assert.match(text, /^X-Part-Root: root$/m)
    assert.match(text, /^Content-Description: the text$/m)
    assert.match(text, /^X-Note: =\?UTF-8\?B\?w5w=\?=$/m)
    assert.match(text, /^Content-ID: <alt@x>$/m)
    assert.match(text, /multipart\/related; boundary="[^"]+";\s+type="text\/html"/)
    const got = await get(created.id, ['bodyStructure', 'header:X-Part-Root', 'textBody', 'attachments'], {
      bodyProperties: ['type', 'partId', 'name', 'header:Content-Description', 'header:X-Note:asText', 'subParts'],
    })
    assert.equal(got['header:X-Part-Root'], ' root')
    const [alt, note] = got.bodyStructure.subParts
    assert.equal(alt.subParts[0]['header:Content-Description'], ' the text')
    assert.equal(note['header:X-Note:asText'], 'Ü')
    assert.equal(note.name, 'note.txt')
  })

  it('refuses malformed body parts', async () => {
    const tv = { t: { value: 'x' } }
    const cases: [Json, string][] = [
      [
        { textBody: [{ partId: 't', 'header:Content-Type': ' text/html' }], bodyValues: tv },
        'textBody/0/header:Content-Type',
      ],
      [
        { textBody: [{ partId: 't', 'header:Content-Transfer-Encoding': ' 8bit' }], bodyValues: tv },
        'textBody/0/header:Content-Transfer-Encoding',
      ],
      [{ textBody: [{ partId: 't', headers: [] }], bodyValues: tv }, 'textBody/0/headers'],
      [
        { textBody: [{ partId: 't', 'header:Content-ID': ' <a@b>', cid: 'a@b' }], bodyValues: tv },
        'textBody/0/header:Content-ID',
      ],
      [{ textBody: [{ partId: 't', 'header:From:asText': 'x' }], bodyValues: tv }, 'textBody/0/header:From:asText'],
      [
        { 'header:X-A': ' 1', textBody: [{ partId: 't', 'header:x-a': ' 2' }], bodyValues: tv },
        'textBody/0/header:x-a',
      ],
      [
        { 'header:X-A': ' 1', bodyStructure: { partId: 't', 'header:X-A': ' 2' }, bodyValues: tv },
        'bodyStructure/header:X-A',
      ],
      [
        { bodyStructure: { type: 'multipart/mixed', 'header:Content-Type': ' x', subParts: [] } },
        'bodyStructure/header:Content-Type',
      ],
      [{ textBody: [{ partId: 't', blobId: 'b' }], bodyValues: tv }, 'textBody/0/blobId'],
      [{ textBody: [{ partId: 't', charset: 'utf-8' }], bodyValues: tv }, 'textBody/0/charset'],
      [{ textBody: [{ partId: 't', size: 1 }], bodyValues: tv }, 'textBody/0/size'],
      [{ textBody: [{ partId: 'missing' }], bodyValues: tv }, 'textBody/0/partId'],
      [{ attachments: [{ partId: 't', type: 'image/png' }], bodyValues: tv }, 'attachments/0/type'],
      [{ textBody: [{ type: 'text/plain' }] }, 'textBody/0'],
      [{ textBody: [{ partId: 't', nope: 1 }], bodyValues: tv }, 'textBody/0/nope'],
      [{ textBody: [{ partId: 't', type: 'text/plain\r\nBcc: x@y' }], bodyValues: tv }, 'textBody/0/type'],
      [{ attachments: [{ partId: 't', type: 'text/plain', cid: '<a@b>' }], bodyValues: tv }, 'attachments/0/cid'],
      [
        { attachments: [{ partId: 't', type: 'text/plain', disposition: 'a b' }], bodyValues: tv },
        'attachments/0/disposition',
      ],
      [
        { attachments: [{ partId: 't', type: 'text/plain', language: 'en' }], bodyValues: tv },
        'attachments/0/language',
      ],
      [
        { attachments: [{ partId: 't', type: 'text/plain', location: 'a b' }], bodyValues: tv },
        'attachments/0/location',
      ],
      [{ attachments: [{ partId: 't', type: 'text/plain', name: 'a\r\nb' }], bodyValues: tv }, 'attachments/0/name'],
      [{ attachments: [{ partId: 't', type: 'text/plain', name: 7 }], bodyValues: tv }, 'attachments/0/name'],
      [{ attachments: [{ partId: 7 }], bodyValues: tv }, 'attachments/0/partId'],
      [{ textBody: [{ partId: 't' }, { partId: 't' }], bodyValues: tv }, 'textBody'],
      [{ textBody: [{ partId: 't', type: 'text/html' }], bodyValues: tv }, 'textBody'],
      [{ htmlBody: [{ partId: 't', type: 'text/plain' }], bodyValues: tv }, 'htmlBody'],
      [{ htmlBody: [{ partId: 't' }, { partId: 't' }], bodyValues: tv }, 'htmlBody'],
      [{ textBody: 'x' }, 'textBody'],
      [{ attachments: ['x'] }, 'attachments'],
      [{ textBody: [{ partId: 't' }], bodyStructure: { partId: 't' }, bodyValues: tv }, 'textBody'],
      [{ bodyStructure: 'x' }, 'bodyStructure'],
      [{ bodyStructure: { type: 'multipart/mixed' } }, 'bodyStructure/subParts'],
      [{ bodyStructure: { type: 'text/plain', subParts: [] } }, 'bodyStructure/subParts'],
      [
        { bodyStructure: { type: 'multipart/mixed', partId: 't', subParts: [] }, bodyValues: tv },
        'bodyStructure/partId',
      ],
      [
        { bodyStructure: { type: 'multipart/mixed', subParts: [{ partId: 't', size: 2 }] }, bodyValues: tv },
        'bodyStructure/subParts/0/size',
      ],
      [
        { textBody: [{ partId: 't' }], bodyValues: { t: { value: 'x', isTruncated: true } } },
        'bodyValues/t/isTruncated',
      ],
      [
        { textBody: [{ partId: 't' }], bodyValues: { t: { value: 'x', isEncodingProblem: true } } },
        'bodyValues/t/isEncodingProblem',
      ],
      [{ textBody: [{ partId: 't' }], bodyValues: { t: { value: 1 } } }, 'bodyValues/t'],
      [{ textBody: [{ partId: 't' }], bodyValues: { t: 'x' } }, 'bodyValues/t'],
      [{ bodyValues: [] }, 'bodyValues'],
      [{ textBody: [{ partId: 't' }], bodyValues: { t: { value: 'x' }, u: { value: 'y' } } }, 'bodyValues/u'],
    ]
    for (const [email, property] of cases) await refused(email, property)
  })

  it('reports every unknown blob as blobNotFound', async () => {
    const { error } = await create({ attachments: [{ blobId: 'no-such-blob', type: 'image/png' }] })
    assert.equal(error.type, 'blobNotFound')
    assert.deepEqual(error.notFound, ['no-such-blob'])
  })

  it('quoted-printable-encodes what 7bit cannot carry', async () => {
    const values: Record<string, string> = {
      long: `${'a'.repeat(1000)}\nshort`,
      trailing: 'é space at end \ntab at end\t\nnext',
      equals: `a=b ${'é'.repeat(40)} ${'='.repeat(30)}`,
      cr: 'lone\rcr',
      nul: 'nul\u0000byte',
      boundary: `${'x'.repeat(74)}é${'y'.repeat(80)}`,
      plain: 'tabs\tare fine\r\nin 7bit, so is a trailing space ',
    }
    for (const [name, value] of Object.entries(values)) {
      const { created } = await create({ textBody: [{ partId: 't' }], bodyValues: { t: { value } } })
      const text = await raw(created.blobId)
      const body = text.slice(text.indexOf('\r\n\r\n') + 4)
      assert.match(
        text,
        name === 'plain' ? /Content-Transfer-Encoding: 7bit/ : /Content-Transfer-Encoding: quoted-printable/,
      )
      for (const line of body.split('\r\n')) assert.ok(line.length <= 76 || name === 'plain', `${name}: ${line}`)
      const got = await get(created.id, ['bodyValues', 'textBody'], { fetchTextBodyValues: true })
      assert.equal(got.bodyValues[got.textBody[0].partId].value, value.replace(/\r\n/g, '\n'), name)
    }
  })

  it('folds at whitespace where it can, and attaches empty blobs and short non-ASCII names', async () => {
    const up = await h.fetch(`/jmap/upload/${A}/`, { method: 'POST', body: new Uint8Array(0) })
    const empty = ((await up.json()) as Json).blobId
    const word = 'x'.repeat(100)
    const { created, error } = await create({
      subject: `${word} end`,
      'header:X-Unbreakable:asText': word,
      attachments: [{ blobId: empty, type: 'application/octet-stream', name: "naïve's (1)*.txt" }],
    })
    assert.equal(error, undefined, JSON.stringify(error))
    const text = await raw(created.blobId)
    assert.match(text, /^Subject:\r\n x{100}\r\n end$/m)
    assert.match(text, /^X-Unbreakable:\r\n x{100}$/m)
    assert.match(text, /filename\*=utf-8''na%C3%AFve%27s%20%281%29%2A\.txt/)
    const got = await get(created.id, ['subject', 'attachments'])
    assert.equal(got.subject, `${word} end`)
    assert.equal(got.attachments[0].name, "naïve's (1)*.txt")
    assert.equal(got.attachments[0].size, 0)
  })
})

describe('fold', () => {
  it('never writes a line of only white space (RFC 5322 §3.2.2), which would end the header block', () => {
    for (const line of [
      `Subject: ${'a'.repeat(70)}${' '.repeat(10)}`,
      `To: ${'b'.repeat(74)}${' '.repeat(82)}c`,
      `X: ${' '.repeat(200)}`,
    ]) {
      const lines = fold(line).split('\r\n')
      assert.equal(lines.join(''), line)
      for (const l of lines) assert.match(l, /[^ \t]/, JSON.stringify(lines))
    }
  })
})
