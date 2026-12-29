import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  bodyText,
  textToHtml,
  draftEmail,
  draftFromEmail,
  emptyDraft,
  formatAddress,
  formatAddresses,
  forwardDraft,
  forwardSubject,
  invalidAddresses,
  isDraftEmpty,
  isEmail,
  mailtoDraft,
  parseAddresses,
  pickIdentity,
  recipients,
  replyDraft,
  replySubject,
  richDraft,
  signatureBlock,
  signatureHtml,
  signatureText,
  swapBcc,
  swapTail,
  unsubscribeOf,
} from '../../src/webmail/compose.ts'
import type { Email, Identity } from '../../src/webmail/jmap/types.ts'

const me: Identity = {
  id: 'I1',
  name: 'Alice',
  email: 'alice@example.com',
  replyTo: null,
  bcc: null,
  textSignature: 'Alice\nExample Ltd',
  htmlSignature: '',
  mayDelete: false,
}
const work: Identity = {
  ...me,
  id: 'I2',
  email: 'alice@work.example',
  textSignature: '',
  replyTo: [{ name: null, email: 'team@work.example' }],
}

const email = (over: Partial<Email> = {}): Email => ({
  id: 'E1',
  blobId: 'B1',
  threadId: 'T1',
  mailboxIds: { M: true },
  keywords: {},
  size: 10,
  receivedAt: '2026-11-28T09:00:00Z',
  sentAt: '2026-11-28T09:00:00Z',
  messageId: ['m1@x'],
  inReplyTo: ['m0@x'],
  references: ['m0@x'],
  from: [{ name: 'Bob', email: 'bob@x.net' }],
  to: [
    { name: 'Alice', email: 'alice@work.example' },
    { name: 'Carol', email: 'carol@x.net' },
  ],
  cc: [
    { name: null, email: 'dave@x.net' },
    { name: null, email: 'ALICE@example.com' },
  ],
  replyTo: null,
  subject: 'Plans',
  hasAttachment: true,
  preview: '',
  textBody: [{ partId: '1', blobId: null, size: 0, name: null, type: 'text/plain' }],
  htmlBody: [{ partId: '2', blobId: null, size: 0, name: null, type: 'text/html' }],
  attachments: [
    { partId: '3', blobId: 'A1', size: 5, name: 'a.pdf', type: 'application/pdf', disposition: 'attachment' },
    { partId: '4', blobId: 'A2', size: 6, name: null, type: 'image/png', disposition: 'inline', cid: 'img1' },
    { partId: '5', blobId: null, size: 0, name: 'gone', type: 'x/y' },
  ],
  bodyValues: { '1': { value: 'Line one\n> older\n' }, '2': { value: '<p>html</p>' } },
  ...over,
})

describe('addresses', () => {
  test('parse the forms people type', () => {
    assert.deepEqual(
      parseAddresses('Ann <a@x.org>, "Last, First" <b@x.org>; c@x.org,, "Q \\"Z\\"" <d@x.org>, <e@x.org>'),
      [
        { name: 'Ann', email: 'a@x.org' },
        { name: 'Last, First', email: 'b@x.org' },
        { name: null, email: 'c@x.org' },
        { name: 'Q "Z"', email: 'd@x.org' },
        { name: null, email: 'e@x.org' },
      ],
    )
    assert.deepEqual(parseAddresses('Half <typed'), [{ name: 'Half', email: 'typed' }])
    assert.deepEqual(parseAddresses('a <b> <c>'), [{ name: 'a <b>', email: 'c' }])
    assert.deepEqual(parseAddresses('x> <y'), [{ name: 'x>', email: 'y' }])
    assert.deepEqual(parseAddresses('<>'), [{ name: null, email: '' }])
    const lts = '<'.repeat(1 << 16)
    const [hostile] = parseAddresses(`${lts}\u2028>`)
    assert.equal(hostile?.name, null)
    assert.equal(hostile?.email.length, lts.length - 1)
  })

  test('format, validate, recipients', () => {
    assert.equal(formatAddress({ name: 'Last, First', email: 'b@x' }), '"Last, First" <b@x>')
    assert.equal(formatAddress({ name: 'Q "Z"', email: 'b@x' }), '"Q \\"Z\\"" <b@x>')
    assert.equal(formatAddress({ name: 'Ann', email: 'a@x' }), 'Ann <a@x>')
    assert.equal(formatAddress({ name: null, email: 'a@x' }), 'a@x')
    assert.equal(formatAddresses(null), '')
    assert.equal(isEmail('a@b.co'), true)
    assert.equal(isEmail('a@b'), false)
    assert.equal(isEmail('a@b..co'), false)
    assert.equal(isEmail(`a@${'.b'.repeat(1 << 16)}`), false)
    assert.deepEqual(invalidAddresses('ok@x.org, bad, Name <also bad>'), ['bad', 'also bad'])
    const d = { ...emptyDraft(), to: 'a@x.org, A@x.org', cc: 'b@x.org', bcc: 'c@x.org, b@x.org' }
    assert.deepEqual(recipients(d), ['a@x.org', 'b@x.org', 'c@x.org'])
  })
})

test('subjects', () => {
  assert.equal(replySubject('Hi'), 'Re: Hi')
  assert.equal(replySubject('RE: Hi'), 'RE: Hi')
  assert.equal(replySubject('AW: Hi'), 'AW: Hi')
  assert.equal(replySubject(null), 'Re: ')
  assert.equal(forwardSubject('Hi'), 'Fwd: Hi')
  assert.equal(forwardSubject('Fw: Hi'), 'Fw: Hi')
  assert.equal(forwardSubject(null), 'Fwd: ')
})

test('bodyText prefers text/plain, else HTML as text', () => {
  assert.equal(bodyText(email()), 'Line one\n> older\n')
  assert.equal(
    bodyText(email({ textBody: [{ partId: '2', blobId: null, size: 0, name: null, type: 'text/html' }] })),
    'html',
  )
  assert.equal(
    bodyText(
      email({
        textBody: undefined,
        htmlBody: [{ partId: null, blobId: null, size: 0, name: null, type: 'text/html' }],
      }),
    ),
    '',
  )
  assert.equal(bodyText(email({ bodyValues: undefined })), '')
})

test('identity choice and signatures', () => {
  assert.equal(pickIdentity(email(), [me, work])?.id, 'I2')
  assert.equal(pickIdentity(email({ to: null, cc: null }), [me, work])?.id, 'I1')
  assert.equal(signatureBlock(me), '\n\n-- \nAlice\nExample Ltd')
  assert.equal(signatureBlock(work), '')
  assert.equal(signatureBlock(undefined), '')
  assert.equal(emptyDraft(me).body, '\n\n-- \nAlice\nExample Ltd')
  assert.equal(emptyDraft().identityId, null)
})

describe('reply', () => {
  const opts = { identities: [me, work], timeZone: 'UTC', locale: 'en-GB' }

  test('reply goes to the sender, threads, quotes, signs with the addressed identity', () => {
    const d = replyDraft(email(), false, opts)
    assert.equal(d.identityId, 'I2')
    assert.equal(d.to, 'Bob <bob@x.net>')
    assert.equal(d.cc, '')
    assert.equal(d.subject, 'Re: Plans')
    assert.deepEqual(d.inReplyTo, ['m1@x'])
    assert.deepEqual(d.references, ['m0@x', 'm1@x'])
    assert.match(d.body, /^\n\nOn .*28 November 2026.*, Bob <bob@x.net> wrote:\n> Line one\n>> older$/)
    assert.deepEqual(d.replyOf, { emailId: 'E1', keyword: '$answered' })
  })

  test('reply all copies everyone except me, once', () => {
    const d = replyDraft(
      email({
        replyTo: [{ name: 'List', email: 'list@x.net' }],
        cc: [
          { name: null, email: 'carol@x.net' },
          { name: null, email: 'dave@x.net' },
        ],
      }),
      true,
      opts,
    )
    assert.equal(d.to, 'List <list@x.net>')
    assert.equal(d.cc, 'Carol <carol@x.net>, dave@x.net')
  })

  test('replying to my own sent message goes to its recipients', () => {
    const d = replyDraft(email({ from: [{ name: 'Alice', email: 'alice@example.com' }], cc: null }), true, opts)
    assert.equal(d.to, 'Alice <alice@work.example>, Carol <carol@x.net>')
    assert.equal(d.cc, '')
  })

  test('reply all drops my address written with the other form of its domain', () => {
    const idn: Identity = { ...me, email: 'ben@xn--bcher-kva.example' }
    const d = replyDraft(
      email({
        from: [{ name: 'Pia', email: 'pia@x.net' }],
        to: [{ name: null, email: 'ben@xn--bcher-kva.example' }],
        cc: [
          { name: null, email: 'BEN@bücher.example' },
          { name: null, email: 'cy@x.net' },
        ],
      }),
      true,
      { identities: [idn], timeZone: 'UTC', locale: 'en-GB' },
    )
    assert.equal(d.to, 'Pia <pia@x.net>')
    assert.equal(d.cc, 'cy@x.net')
  })

  test('references fall back to In-Reply-To', () => {
    const d = replyDraft(email({ references: null }), false, opts)
    assert.deepEqual(d.references, ['m0@x', 'm1@x'])
    const f2 = forwardDraft(email({ references: null }), opts)
    assert.deepEqual(f2.references, ['m1@x'])
    assert.equal(bodyText(email({ textBody: undefined, htmlBody: undefined })), '')
  })

  test('no sender, no message-id', () => {
    const d = replyDraft(
      email({ from: null, messageId: null, references: null, inReplyTo: null, sentAt: null, cc: undefined }),
      false,
      opts,
    )
    assert.match(d.body, /someone wrote/)
    assert.equal(d.inReplyTo, null)
    assert.equal(d.references, null)
    assert.equal(d.to, '')
  })

  test('forward carries the header block and real attachments', () => {
    const d = forwardDraft(email(), opts)
    assert.equal(d.subject, 'Fwd: Plans')
    assert.match(
      d.body,
      /---------- Forwarded message ----------\nFrom: Bob <bob@x.net>\nDate: .*\nSubject: Plans\nTo: Alice <alice@work.example>, Carol <carol@x.net>\nCc: dave@x.net, ALICE@example.com\n\nLine one/,
    )
    assert.deepEqual(
      d.attachments.map((a) => [a.blobId, a.name, a.disposition, a.cid]),
      [
        ['A1', 'a.pdf', 'attachment', null],
        ['A2', 'attachment', 'inline', 'img1'],
      ],
    )
    assert.deepEqual(d.references, ['m0@x', 'm1@x'])
    const bare = forwardDraft(
      email({ cc: [], messageId: [], attachments: undefined, subject: null, sentAt: null }),
      opts,
    )
    assert.doesNotMatch(bare.body, /Cc:/)
    assert.equal(bare.references, null)
    assert.equal(bare.attachments.length, 0)
  })
})

test('draftEmail builds an Email/set create object; draftFromEmail reverses it', () => {
  const d = {
    ...emptyDraft(work),
    to: 'Bob <bob@x.net>',
    cc: 'c@x.net',
    subject: 'S',
    body: 'B',
    attachments: [{ blobId: 'A', type: 't/x', name: 'n', size: 1, cid: 'c1' }],
    inReplyTo: ['m1@x'],
    references: ['m1@x'],
  }
  const e = draftEmail(d, work, 'D')
  assert.deepEqual(e, {
    mailboxIds: { D: true },
    keywords: { $draft: true, $seen: true },
    from: [{ name: 'Alice', email: 'alice@work.example' }],
    to: [{ name: 'Bob', email: 'bob@x.net' }],
    cc: [{ name: null, email: 'c@x.net' }],
    bcc: [],
    replyTo: [{ name: null, email: 'team@work.example' }],
    subject: 'S',
    inReplyTo: ['m1@x'],
    references: ['m1@x'],
    bodyValues: { body: { value: 'B' } },
    textBody: [{ partId: 'body', type: 'text/plain' }],
    attachments: [{ blobId: 'A', type: 't/x', name: 'n', disposition: 'attachment', cid: 'c1' }],
  })
  assert.deepEqual(draftEmail(emptyDraft(), undefined, 'D').from, [])
  assert.deepEqual(draftEmail(emptyDraft(), { ...me, name: '' }, 'D').from, [
    { name: null, email: 'alice@example.com' },
  ])
  const back = draftFromEmail(
    email({ to: [{ name: 'Bob', email: 'bob@x.net' }], cc: null, bcc: [{ name: null, email: 'z@x' }] }),
  )
  assert.equal(back.to, 'Bob <bob@x.net>')
  assert.equal(back.bcc, 'z@x')
  assert.equal(back.attachments.length, 2)
  const bare = draftFromEmail(
    email({
      subject: null,
      inReplyTo: null,
      references: null,
      attachments: undefined,
      to: null,
      cc: undefined,
      bcc: undefined,
    }),
  )
  assert.equal(bare.subject, '')
  assert.equal(bare.inReplyTo, null)
})

test('isDraftEmpty ignores an untouched signature', () => {
  assert.equal(isDraftEmpty(emptyDraft(me), signatureBlock(me)), true)
  assert.equal(isDraftEmpty({ ...emptyDraft(), body: 'x' }), false)
  assert.equal(isDraftEmpty({ ...emptyDraft(), to: 'a' }), false)
})

test('rich drafts: text/html beside the text form; a saved HTML draft comes back as HTML', () => {
  const d = { ...emptyDraft(me), to: 'b@x.org', body: 'Hi', html: '<p>Hi</p>' }
  const e = draftEmail(d, me, 'D')
  assert.deepEqual(e.bodyValues, { body: { value: 'Hi' }, html: { value: '<p>Hi</p>' } })
  assert.deepEqual(e.htmlBody, [{ partId: 'html', type: 'text/html' }])
  assert.equal('htmlBody' in draftEmail({ ...d, html: null }, me, 'D'), false)
  assert.equal(draftFromEmail(email()).html, '<p>html</p>')
  assert.equal(
    draftFromEmail(email({ htmlBody: [{ partId: '1', blobId: null, size: 0, name: null, type: 'text/plain' }] })).html,
    null,
  )
  assert.equal(draftFromEmail(email({ bodyValues: {} })).html, null)
})

test('textToHtml escapes and turns > quotes into cite blockquotes', () => {
  assert.equal(textToHtml('a <b> & c\nnext'), 'a &lt;b&gt; &amp; c<br>next')
  assert.equal(
    textToHtml('On x wrote:\r\n> one\n> two\n>> deep\nend'),
    'On x wrote:<blockquote type="cite">one<br>two<blockquote type="cite">deep</blockquote></blockquote>end',
  )
  assert.equal(textToHtml('> "q"'), '<blockquote type="cite">&quot;q&quot;</blockquote>')
})

describe('unsubscribeOf (List-Unsubscribe, RFC 2369)', () => {
  const opts = { identities: [me, work] }
  const of = (urls: string[] | null | undefined) =>
    unsubscribeOf(email({ 'header:List-Unsubscribe:asURLs': urls }), opts)
  test('prefers the HTTPS page, then a message to the mailto address', () => {
    assert.deepEqual(of(['mailto:l+unsubscribe@x.net', 'https://x.net/u?t=1']), {
      kind: 'web',
      url: 'https://x.net/u?t=1',
    })
    const mail = of(['mailto:l%2Bu@x.net?subject=stop&body=please'])
    assert.equal(mail?.kind, 'mail')
    const d = (mail as { draft: { to: string; subject: string; body: string; identityId: string | null } }).draft
    assert.deepEqual([d.to, d.subject, d.body, d.identityId], ['l+u@x.net', 'stop', 'please', 'I2'])
    assert.equal((of(['mailto:l@x.net']) as { draft: { subject: string } }).draft.subject, 'unsubscribe')
  })

  test('offers nothing for other schemes, bad URLs or no header', () => {
    assert.equal(of(['javascript:alert(1)', 'http://x.net/u', 'https://[bad', 'mailto:not an address']), null)
    assert.equal(of(['mailto:%E0%A4%A@x.net']), null)
    assert.equal(of(null), null)
    assert.equal(of(undefined), null)
  })
})

describe('mailtoDraft (RFC 6068)', () => {
  test('the address, subject, body, cc and bcc of a link', () => {
    const d = mailtoDraft(
      'mailto:a@x.net,b@x.net?subject=Hello%20there&body=Line%20one%0D%0ALine%20two&cc=c@x.net&bcc=d@x.net',
    )
    assert.equal(d.to, 'a@x.net, b@x.net')
    assert.equal(d.subject, 'Hello there')
    assert.equal(d.body, 'Line one\nLine two')
    assert.equal(d.cc, 'c@x.net')
    assert.equal(d.bcc, 'd@x.net')
  })

  test('a plus is a plus, a to field adds recipients, an unknown field is ignored', () => {
    const d = mailtoDraft('mailto:a+tag@x.net?to=b@x.net&subject=1+1&X-Other=y')
    assert.equal(d.to, 'a+tag@x.net, b@x.net')
    assert.equal(d.subject, '1+1')
  })

  test('a bare address, and malformed percent-encoding, still give a draft', () => {
    assert.equal(mailtoDraft('MAILTO:a@x.net').to, 'a@x.net')
    assert.equal(mailtoDraft('mailto:a@x.net?subject=100%').subject, '100%')
  })

  test('the body goes above the identity signature', () => {
    const d = mailtoDraft('mailto:a@x.net?body=Hi', { id: 'i', textSignature: 'Bye' } as never)
    assert.equal(d.body, 'Hi\n\n-- \nBye')
  })
})

describe('identity Bcc and HTML signature', () => {
  const archive = { name: 'Archive', email: 'archive@example.com' }
  const withBcc: Identity = { ...me, bcc: [archive] }
  const html: Identity = { ...me, htmlSignature: '<p>Alice <b>Example</b></p>' }
  const clean = (h: string): string => h

  test('a new message, a reply and a forward start with the identity Bcc; mailto adds its own', () => {
    assert.equal(emptyDraft(withBcc).bcc, 'Archive <archive@example.com>')
    assert.equal(emptyDraft(me).bcc, '')
    const opts = { identities: [withBcc] }
    assert.equal(replyDraft(email(), false, opts).bcc, 'Archive <archive@example.com>')
    assert.equal(forwardDraft(email(), opts).bcc, 'Archive <archive@example.com>')
    assert.equal(mailtoDraft('mailto:a@x.net?bcc=z@x.net', withBcc).bcc, 'Archive <archive@example.com>, z@x.net')
    assert.equal(mailtoDraft('mailto:a@x.net', me).bcc, '')
  })

  test('swapBcc takes the old identity Bcc out and the new one in, keeping what the person typed', () => {
    const other: Identity = {
      ...me,
      bcc: [
        { name: null, email: 'ARCHIVE@example.com' },
        { name: null, email: 'n@x.net' },
      ],
    }
    assert.equal(swapBcc('Archive <archive@example.com>, z@x.net', withBcc, me), 'z@x.net')
    assert.equal(swapBcc('z@x.net', me, withBcc), 'z@x.net, Archive <archive@example.com>')
    assert.equal(swapBcc('z@x.net, archive@example.com', withBcc, other), 'z@x.net, ARCHIVE@example.com, n@x.net')
    assert.equal(swapBcc('half-typed, ', me, me), 'half-typed, ')
    assert.equal(swapBcc('', withBcc, me), '')
  })

  test('swapTail replaces the end, or adds one where there was none', () => {
    assert.equal(swapTail('Hi\n\n-- \nA', '\n\n-- \nA', '\n\n-- \nB'), 'Hi\n\n-- \nB')
    assert.equal(swapTail('Hi edited', '\n\n-- \nA', '\n\n-- \nB'), 'Hi edited')
    assert.equal(swapTail('Hi', '', '\n\n-- \nB'), 'Hi\n\n-- \nB')
  })

  test('rich text carries the HTML signature and its text form; without a cleaner it carries the plain one', () => {
    assert.equal(signatureHtml(html, clean), '<br><br><p>Alice <b>Example</b></p>')
    assert.equal(signatureText(html, clean), '\n\n-- \nAlice Example')
    assert.equal(signatureHtml(html), textToHtml(signatureBlock(html)))
    assert.equal(signatureText(html), signatureBlock(html))
    const draft = { ...emptyDraft(html), body: `Hi${signatureBlock(html)}` }
    const rich = richDraft(draft, html, clean)
    assert.equal(rich.html, 'Hi<br><br><p>Alice <b>Example</b></p>')
    assert.equal(rich.body, 'Hi\n\n-- \nAlice Example')
    assert.equal(richDraft(draft, html).html, textToHtml(draft.body))
    assert.equal(richDraft(draft, me, clean).html, textToHtml(draft.body))
  })

  test('rich text leaves a body alone when its plain signature was removed, or the HTML one is in it already', () => {
    const removed = { ...emptyDraft(html), body: 'Hi' }
    assert.equal(richDraft({ ...removed, body: 'Hi' }, { ...html, textSignature: 'Alice' }, clean).html, 'Hi')
    const bare: Identity = { ...html, textSignature: '' }
    const once = richDraft({ ...emptyDraft(bare), body: 'Hi' }, bare, clean)
    assert.equal(once.html, 'Hi<br><br><p>Alice <b>Example</b></p>')
    assert.equal(richDraft({ ...once, html: undefined }, bare, clean).html, textToHtml(once.body))
  })

  test('isDraftEmpty ignores the identity Bcc, not a changed one', () => {
    const bcc = formatAddresses([archive])
    const sig = signatureBlock(withBcc)
    assert.equal(isDraftEmpty(emptyDraft(withBcc), sig, bcc), true)
    assert.equal(isDraftEmpty({ ...emptyDraft(withBcc), bcc: 'other@x.net' }, sig, bcc), false)
    assert.equal(isDraftEmpty({ ...emptyDraft(withBcc), bcc: '' }, sig, bcc), false)
  })
})
