import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { decodeWords, parseAddresses } from '@haraka/message-index'
import { binaryPart, buildMail, mailDate, type MailInput, textPart } from '../../src/mail-builder.ts'
import { decodeEncodedWords, decodeQuotedPrintable, isSevenBit, mimeTree, parse } from './support.ts'

const NOW = Date.UTC(2026, 11, 24, 15, 30, 5)
const base: MailInput = {
  from: { name: 'Haraka', email: 'noreply@example.test' },
  to: 'alice@example.test',
  subject: 'Hello',
  text: 'Hi.',
  now: NOW,
  messageId: '<m1@example.test>',
}
const build = (over: Partial<MailInput> = {}) => buildMail({ ...base, ...over })
const FRENCH = 'Élodie a répondu à l’invitation de Gérard : c’est confirmé pour l’événement'

/** The text of each header value as a mail client shows it. */
const shown = (raw: Uint8Array, name: string) => decodeEncodedWords(parse(raw).header(name) ?? '')

describe('buildMail headers', () => {
  it('writes the basic fields in CRLF lines, with a numeric-zone Date', () => {
    const raw = Buffer.from(build({ auto: 'auto-generated' })).toString()
    assert.equal(
      raw,
      [
        'From: Haraka <noreply@example.test>',
        'To: alice@example.test',
        'Subject: Hello',
        'Date: Thu, 24 Dec 2026 15:30:05 +0000',
        'Message-ID: <m1@example.test>',
        'Auto-Submitted: auto-generated',
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: 7bit',
        '',
        'Hi.',
        '',
      ].join('\r\n'),
    )
    assert.doesNotMatch(raw, /(^|[^\r])\n/)
  })

  it('writes Content-Language only when a language is given', () => {
    assert.equal(parse(build()).header('Content-Language'), undefined)
    assert.equal(parse(build({ language: 'fr-CA' })).header('Content-Language'), 'fr-CA')
  })

  it('draws a Message-ID in the sender domain when none is given', () => {
    const id = parse(build({ messageId: undefined })).header('Message-ID')
    assert.match(id ?? '', /^<[0-9a-f]{24}@example\.test>$/)
  })

  it('takes extra headers in order before Auto-Submitted', () => {
    const raw = parse(
      build({
        auto: 'auto-replied',
        headers: [
          ['Reply-To', '<r@example.test>'],
          ['List-Id', 'Team <team.example.test>'],
        ],
      }),
    )
    assert.deepEqual(raw.fields.map(([n]) => n).slice(4, 9), [
      'Message-ID',
      'Reply-To',
      'List-Id',
      'Auto-Submitted',
      'MIME-Version',
    ])
  })

  it('formats several recipients and a Sender', () => {
    const raw = parse(
      build({ sender: 'delegate@example.test', to: ['a@example.test', { name: 'Zoë', email: 'z@example.test' }] }),
    )
    assert.equal(raw.header('Sender'), 'delegate@example.test')
    const to = parseAddresses(raw.header('To') ?? '')
    assert.deepEqual(
      to.map((a) => `${a.mailbox}@${a.host}`),
      ['a@example.test', 'z@example.test'],
    )
    assert.equal(decodeWords(to[1]?.name ?? ''), 'Zoë')
  })

  it('writes the Date in UTC with a numeric zone', () => {
    assert.equal(mailDate(Date.UTC(2026, 0, 2, 3, 4, 5)), 'Fri, 02 Jan 2026 03:04:05 +0000')
    assert.throws(() => mailDate(Number.NaN), RangeError)
  })
})

describe('encoded Subject', () => {
  const subjects = [
    'Message en attente d’approbation pour team@example.com',
    FRENCH,
    FRENCH.repeat(4),
    '日本語のとても長い件名'.repeat(12),
    '😀 emoji 😀'.repeat(20),
    'é'.repeat(200),
  ]

  for (const subject of subjects) {
    it(`folds into valid encoded words and decodes back: ${subject.slice(0, 24)}…`, () => {
      const raw = build({ subject })
      const head = Buffer.from(raw).toString('latin1').split('\r\n\r\n')[0] as string
      for (const line of head.split('\r\n')) {
        assert.ok(line.length <= 78, `line of ${line.length}: ${line}`)
        for (const word of line.match(/=\?[^?]+\?[BQ]\?[^?]*\?=/gi) ?? []) assert.ok(word.length <= 75, word)
      }
      assert.ok(isSevenBit(head), 'headers are 7-bit')
      assert.equal(shown(raw, 'Subject'), subject)
      assert.equal(decodeWords(parse(raw).header('Subject') ?? ''), subject)
      // each word is a whole number of UTF-8 sequences
      for (const [, , , text] of (parse(raw).header('Subject') ?? '').matchAll(
        /=\?([^?]+)\?(B)\?([^?]*)\?=/g,
      ) as Iterable<string[]>)
        new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(text as string, 'base64'))
    })
  }

  it('leaves an ASCII Subject readable and folds one that is long', () => {
    assert.equal(parse(build()).header('Subject'), 'Hello')
    const long = `Quarterly planning ${'review '.repeat(20)}end`
    const raw = build({ subject: long })
    assert.ok(
      Buffer.from(raw)
        .toString()
        .split('\r\n')
        .every((l) => l.length <= 78),
    )
    assert.equal(parse(raw).header('Subject')?.replaceAll('  ', ' '), long.replaceAll('  ', ' '))
  })

  it('encodes ASCII text that looks like an encoded word, so no reader decodes it into something else', () => {
    const raw = build({ subject: '=?UTF-8?B?SGk=?= there' })
    assert.equal(shown(raw, 'Subject'), '=?UTF-8?B?SGk=?= there')
    assert.doesNotMatch(Buffer.from(raw).toString(), /^Subject: =\?UTF-8\?B\?SGk=\?= there/m)
  })
})

describe('display names', () => {
  const names = [
    'Élodie Tremblay',
    'O’Neil, Jean "JJ"',
    'Dr. J. Smith',
    'Haraka on mail.example.test',
    'back\\slash',
    'x'.repeat(10) + ' é'.repeat(60),
  ]
  for (const name of names) {
    it(`round trips ${name.slice(0, 30)}`, () => {
      const raw = build({ from: { name, email: 'noreply@example.test' }, to: { name, email: 'a@example.test' } })
      for (const field of ['From', 'To']) {
        const [a] = parseAddresses(parse(raw).header(field) ?? '')
        assert.equal(`${a?.mailbox}@${a?.host}`, field === 'From' ? 'noreply@example.test' : 'a@example.test')
        assert.equal(decodeWords(a?.name ?? ''), name)
      }
      assert.ok(
        Buffer.from(raw)
          .toString()
          .split('\r\n\r\n')[0]
          ?.split('\r\n')
          .every((l) => l.length <= 78),
      )
    })
  }
})

describe('header injection', () => {
  const evil = 'x\r\nBcc: evil@example.test\r\n\r\nbody'
  const fieldNames = (raw: Uint8Array) => parse(raw).fields.map(([n]) => n.toLowerCase())

  it('keeps a line break in the Subject or a display name inside one header', () => {
    const raw = build({
      subject: evil,
      from: { name: evil, email: 'a@example.test' },
      to: { name: evil, email: 'b@example.test' },
    })
    assert.ok(!fieldNames(raw).includes('bcc'))
    assert.equal(Buffer.from(raw).toString().split('\r\n\r\n').length, 2)
  })

  it('refuses a control character in an address, header, Message-ID or language', () => {
    assert.throws(() => build({ to: 'a@example.test\r\nBcc: evil@example.test' }), /control character/)
    assert.throws(() => build({ from: 'a@example.test\n' }), /control character/)
    assert.throws(() => build({ sender: { email: 'a@example.test\r' } }), /control character/)
    assert.throws(() => build({ headers: [['X-A', 'v\r\nBcc: e@example.test']] }), /control character/)
    assert.throws(() => build({ headers: [['X-A\r\nBcc', 'v']] }), /header name/)
    assert.throws(() => build({ headers: [['X A', 'v']] }), /header name/)
    assert.throws(() => build({ messageId: '<a@b>\r\nBcc: e@example.test' }), /control character/)
    assert.throws(() => build({ messageId: 'no-brackets@example.test' }), /Message-ID/)
    assert.throws(() => build({ language: 'fr\r\nBcc: e@example.test' }), /language/)
    assert.throws(() => build({ language: 'not a tag' }), /language/)
    assert.throws(() => build({ to: [] }), /recipient/)
  })

  it('keeps a body that looks like headers or a boundary in the body', () => {
    const raw = build({ text: 'Subject: pwned\r\n\r\n--boundary\r\n.\r\n' })
    assert.deepEqual(Object.fromEntries(parse(raw).fields.filter(([n]) => n === 'Subject')), { Subject: 'Hello' })
  })
})

describe('body encoding', () => {
  const bodyOf = (raw: Uint8Array) => parse(raw).body
  const encodingOf = (raw: Uint8Array) => parse(raw).header('Content-Transfer-Encoding')

  it('sends printable ASCII as 7bit text, unchanged, with CRLF line ends', () => {
    const raw = build({ text: 'one\ntwo\r\nthree\twith tab\n' })
    assert.equal(encodingOf(raw), '7bit')
    assert.equal(bodyOf(raw).toString(), 'one\r\ntwo\r\nthree\twith tab\r\n')
  })

  it('adds the final line break once', () => {
    assert.equal(bodyOf(build({ text: 'a' })).toString(), 'a\r\n')
    assert.equal(bodyOf(build({ text: 'a\n' })).toString(), 'a\r\n')
    assert.equal(bodyOf(build({ text: 'a\n\n' })).toString(), 'a\r\n\r\n')
  })

  it('sends accented text as quoted-printable that decodes back and has no 8-bit byte', async () => {
    const text = `${FRENCH}\nBonjour, votre mot de passe a été modifié le 24 décembre. Si vous n’êtes pas à l’origine de ce changement, communiquez avec votre administrateur sans tarder.\n`
    const raw = build({ text, language: 'fr-CA' })
    assert.equal(encodingOf(raw), 'quoted-printable')
    assert.ok(bodyOf(raw).every((b) => b < 0x80))
    for (const line of bodyOf(raw).toString().split('\r\n')) assert.ok(line.length <= 76, line)
    assert.equal(
      decodeQuotedPrintable(bodyOf(raw).toString().replace(/\r\n$/, '')).toString(),
      text.replace(/\n/g, '\r\n').replace(/\r\n$/, ''),
    )
    const tree = await mimeTree(raw)
    assert.equal(tree.root.transferEncoding, 'quoted-printable')
    assert.deepEqual(tree.root.language, ['fr-CA'])
    assert.equal((await tree.decoded(tree.root)).toString(), text.replace(/\n/g, '\r\n'))
  })

  it('sends a line over 998 characters as quoted-printable, also in ASCII', async () => {
    const text = `${'a'.repeat(2500)}\nshort\n`
    const raw = build({ text })
    assert.equal(encodingOf(raw), 'quoted-printable')
    assert.ok(
      bodyOf(raw)
        .toString()
        .split('\r\n')
        .every((l) => l.length <= 76),
    )
    assert.equal(
      (await (await mimeTree(raw)).decoded((await mimeTree(raw)).root)).toString(),
      text.replace(/\n/g, '\r\n'),
    )
  })

  it('sends a long accented line, a line of 998 characters and one of 999', async () => {
    for (const text of [`${'é'.repeat(1500)}\n`, `${'a'.repeat(998)}\n`, `${'a'.repeat(999)}\n`]) {
      const raw = build({ text })
      assert.ok(bodyOf(raw).every((b) => b < 0x80))
      assert.ok(
        bodyOf(raw)
          .toString()
          .split('\r\n')
          .every((l) => l.length <= 998),
      )
      const tree = await mimeTree(raw)
      assert.equal((await tree.decoded(tree.root)).toString(), text.replace(/\n/g, '\r\n'))
    }
    assert.equal(encodingOf(build({ text: `${'a'.repeat(998)}\n` })), '7bit')
    assert.equal(encodingOf(build({ text: `${'a'.repeat(999)}\n` })), 'quoted-printable')
  })

  it('uses base64 when it is shorter than quoted-printable', async () => {
    const text = `${'日本語のテキスト'.repeat(30)}\n`
    const raw = build({ text })
    assert.equal(encodingOf(raw), 'base64')
    assert.ok(
      bodyOf(raw)
        .toString()
        .split('\r\n')
        .every((l) => l.length <= 76),
    )
    const tree = await mimeTree(raw)
    assert.equal((await tree.decoded(tree.root)).toString(), text.replace(/\n/g, '\r\n'))
  })

  it('escapes control characters other than tab in the body', () => {
    const raw = build({ text: 'a\x07b\x00c\rd\n' })
    assert.equal(encodingOf(raw), 'quoted-printable')
    assert.equal(
      decodeQuotedPrintable(bodyOf(raw).toString().replace(/\r\n$/, '')).toString('latin1'),
      'a\x07b\x00c\r\nd',
    )
  })

  describe('quoted-printable edge cases', () => {
    const cases: Record<string, string> = {
      'trailing space': 'Bonjour, voici le café \nnext\n',
      'trailing tab': 'Bonjour, voici le café\t\nnext\n',
      'equals sign': 'Bonjour: x = y é = z\n',
      'dot line': 'Bonjour, voici une première ligne\n.\n..\n.x\n',
      'dot after a soft break': `${'a'.repeat(70)}é.\n.\n`,
      'a break right before the limit': `${'a'.repeat(73)}é${'b'.repeat(30)}\n`,
      'every split offset': Array.from({ length: 12 }, (_, i) => `${'a'.repeat(70 + i)}é=é=\n`).join(''),
      'blank lines': 'Bonjour, voici une première ligne\n\n\nune autre é\n',
      'From line': 'From me, voici une première ligne é\n>From you\n',
      'space run at the soft break': `${'a '.repeat(36)}é   \n`,
    }
    for (const [name, text] of Object.entries(cases)) {
      it(name, () => {
        const raw = build({ text })
        const body = bodyOf(raw).toString()
        assert.equal(encodingOf(raw), 'quoted-printable')
        assert.ok(bodyOf(raw).every((b) => b < 0x80))
        for (const line of body.split('\r\n')) {
          assert.ok(line.length <= 76, line)
          assert.doesNotMatch(line, /[ \t]$/)
        }
        assert.equal(
          decodeQuotedPrintable(body.replace(/\r\n$/, '')).toString(),
          text.replace(/\n/g, '\r\n').replace(/\r\n$/, ''),
        )
      })
    }
  })
})

describe('multipart', () => {
  it('writes parts with their own headers between boundaries, and Content-Language on the message', async () => {
    const raw = buildMail({
      ...base,
      text: undefined,
      language: 'fr-CA',
      multipart: {
        subtype: 'alternative',
        boundary: '=_b',
        parts: [
          textPart('Réunion', { language: 'fr-CA' }),
          binaryPart(
            ['Content-Type: text/calendar; charset=utf-8; method=REQUEST'],
            Buffer.from('BEGIN:VCALENDAR\r\n'),
          ),
        ],
      },
    })
    const tree = await mimeTree(raw)
    assert.equal(tree.root.contentType.type, 'multipart')
    assert.deepEqual(tree.root.language, ['fr-CA'])
    const [text, calendar] = tree.root.children
    assert.equal((await tree.decoded(text as never)).toString(), 'Réunion')
    assert.equal((await tree.decoded(calendar as never)).toString(), 'BEGIN:VCALENDAR\r\n')
    assert.deepEqual((text as never as { language: string[] }).language, ['fr-CA'])
    assert.match(Buffer.from(raw).toString(), /\r\n--=_b--\r\n$/)
  })

  it('draws a boundary when none is given', () => {
    const raw = Buffer.from(
      buildMail({ ...base, text: undefined, multipart: { subtype: 'mixed', parts: [textPart('a')] } }),
    ).toString()
    assert.match(raw, /boundary="=_[0-9a-f]{24}"/)
  })

  it('takes Content-Type parameters, and needs exactly one of text and multipart', () => {
    const raw = buildMail({
      ...base,
      text: undefined,
      multipart: {
        subtype: 'report',
        params: ['report-type=disposition-notification'],
        boundary: 'b',
        parts: [textPart('a')],
      },
    })
    assert.equal(
      parse(raw).header('Content-Type'),
      'multipart/report; report-type=disposition-notification; boundary="b"',
    )
    assert.throws(() => buildMail({ ...base, text: undefined }), /text or multipart/)
    assert.throws(() => buildMail({ ...base, multipart: { subtype: 'mixed', parts: [] } }), /text or multipart/)
  })

  it('base64-encodes a text part on request, in lines of 76', () => {
    const part = textPart('x'.repeat(200), { encoding: 'base64' })
    assert.deepEqual(part.headers, ['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64'])
    assert.ok(
      Buffer.from(part.body)
        .toString()
        .split('\r\n')
        .every((l) => l.length <= 76),
    )
  })
})
