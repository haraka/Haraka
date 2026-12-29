import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  hasEightBitHeader,
  surrogateBodyStructure,
  surrogateEnvelope,
  surrogateHeader,
  surrogateSlice,
} from '#store/surrogate'

const header = (...lines: string[]): Uint8Array => Buffer.from(`${lines.join('\r\n')}\r\n\r\n`)
const surrogate = (...lines: string[]): string =>
  Buffer.from(surrogateHeader(header(...lines)) as Uint8Array).toString()
const INVALID = '<invalid@internationalized-address.invalid>'

describe('RFC 6858 surrogate header', () => {
  it('leaves an ASCII header block alone', () => {
    assert.equal(surrogateHeader(header('From: a@example.org', 'Subject: x')), null)
  })

  it('replaces an internationalized address by an invalid one that names it, whatever the part that is not ASCII', () => {
    const out = surrogate('From: Jürgen <jürgen@example.org>, ok@example.org, <anna@bücher.example>')
    assert.doesNotMatch(out, /\P{ASCII}/u)
    assert.equal(out.split(INVALID).length, 3)
    assert.match(out, /, ok@example\.org, /)
    const word = /=\?UTF-8\?B\?([^?]+)\?=/.exec(out)?.[1] as string
    assert.equal(Buffer.from(word, 'base64').toString(), 'Jürgen <jürgen@example.org>')
  })

  it('names the address without its comments, whether the address is bare or in angle brackets', () => {
    const decoded = (field: string) => {
      const word = /=\?UTF-8\?B\?([^?]+)\?=/.exec(surrogate(field))?.[1] as string
      return Buffer.from(word, 'base64').toString()
    }
    assert.equal(decoded('From: jürgen@example.org (Jürgen)'), 'jürgen@example.org')
    assert.equal(decoded('From: Anna (Ö) <anna@bücher.example>'), 'Anna <anna@bücher.example>')
  })

  it('keeps an ASCII address and encodes its display name as RFC 2047', () => {
    const out = surrogate('To: "Zoë Müller" <zoe@example.org>')
    assert.match(out, /^To: =\?UTF-8\?B\?[^?]+\?= <zoe@example\.org>\r\n\r\n$/)
  })

  it('replaces a group holding text that is not ASCII as one invalid address', () => {
    assert.match(
      surrogate('Cc: Büro: a@example.org, b@example.org;'),
      new RegExp(`^Cc: =\\?UTF-8\\?B\\?[^?]+\\?= ${INVALID}`),
    )
  })

  it('covers Return-Path and the Resent fields, and no field outside the RFC 6858 list', () => {
    const out = surrogate(
      'Return-Path: <jürgen@example.org>',
      'Resent-From: jürgen@example.org',
      'Delivered-To: jürgen@example.org',
    )
    assert.match(out, new RegExp(`^Return-Path: .*${INVALID}`, 'm'))
    assert.match(out, new RegExp(`^Resent-From: .*${INVALID}`, 'm'))
    assert.doesNotMatch(out, /Delivered-To/)
  })

  it('encodes Subject as RFC 2047 and excises other fields that are not ASCII', () => {
    const out = surrogate('Subject: Grüße', 'X-Custom: Müller', 'Message-ID: <a@example.org>')
    assert.match(out, /^Subject: =\?UTF-8\?B\?R3LDvMOfZQ==\?=\r\n/)
    assert.doesNotMatch(out, /X-Custom/)
    assert.match(out, /Message-ID: <a@example\.org>/)
  })

  it('excises a MIME parameter that is not ASCII and keeps the others, in a folded field too', () => {
    const out = surrogate(
      'Content-Type: text/plain; charset=utf-8;',
      ' name="Grüße.txt"',
      'Content-Disposition: attachment; filename="ü"; size=3',
    )
    assert.match(out, /^Content-Type: text\/plain; charset=utf-8\r\n/m)
    assert.match(out, /^Content-Disposition: attachment; size=3\r\n/m)
  })

  it('excises a Content-Type whose type is not ASCII', () => {
    assert.equal(surrogate('Content-Type: tëxt/plain; charset=utf-8', 'Subject: x'), 'Subject: x\r\n\r\n')
  })

  it('excises a field whose name is not ASCII or that has no name', () => {
    assert.equal(surrogate('Grüße: x', ': ü', 'no colon ü', 'Subject: Ü'), 'Subject: =?UTF-8?B?w5w=?=\r\n\r\n')
  })

  it('leaves only the blank line when every field is excised, and nothing when there was no blank line', () => {
    assert.equal(surrogate('X-Custom: Müller'), '\r\n')
    assert.equal(Buffer.from(surrogateHeader(Buffer.from('X-Custom: Müller\n')) as Uint8Array).length, 0)
  })

  it('keeps LF line ends and a header block without a blank line', () => {
    const out = Buffer.from(
      surrogateHeader(Buffer.from('Subject: Grüße\nTo: a@example.org\n')) as Uint8Array,
    ).toString()
    assert.match(out, /^Subject: =\?UTF-8\?B\?[^?]+\?=\nTo: a@example\.org\n$/)
  })
})

describe('RFC 6858 surrogate ENVELOPE and BODYSTRUCTURE', () => {
  const address = (mailbox: string, host: string, name: string | null = null) => ({ name, adl: null, mailbox, host })
  const envelope = {
    date: 'Mon, 28 Dec 2026 10:00:00 +0000',
    subject: 'Grüße',
    from: [address('jürgen', 'bücher.example', 'Jürgen')],
    sender: null,
    replyTo: null,
    to: [address('anna', 'xn--bcher-kva.example', 'Anna Ö')],
    cc: null,
    bcc: null,
    inReplyTo: '<ü@example.org>',
    messageId: '<a@example.org>',
  }

  it('is the same object when it is ASCII', () => {
    const ascii = { ...envelope, subject: 'x', from: null, to: [address('a', 'example.org')], inReplyTo: null }
    assert.equal(surrogateEnvelope(ascii), ascii)
  })

  it('has invalid addresses, an encoded subject and name, and no non-ASCII reference', () => {
    const out = surrogateEnvelope(envelope)
    assert.deepEqual(out.from?.[0]?.mailbox, 'invalid')
    assert.match(out.from?.[0]?.host as string, /\.invalid$/)
    assert.match(out.subject as string, /^=\?UTF-8\?B\?/)
    assert.match(out.to?.[0]?.name as string, /^=\?UTF-8\?B\?/)
    assert.equal(out.to?.[0]?.mailbox, 'anna')
    assert.equal(out.inReplyTo, null)
    assert.equal(out.messageId, envelope.messageId)
    assert.doesNotMatch(JSON.stringify(out), /\\u00|\P{ASCII}/u)
  })

  it('has an invalid address with no host for a group start, and names an address without a mailbox', () => {
    const out = surrogateEnvelope({
      ...envelope,
      from: [{ name: null, adl: null, mailbox: 'Büro', host: null }],
      to: [{ name: null, adl: null, mailbox: null, host: 'bücher.example' }],
    })
    assert.deepEqual(out.from, [{ name: null, adl: null, mailbox: 'invalid', host: null }])
    assert.equal(out.to?.[0]?.mailbox, 'invalid')
    assert.equal(out.to?.[0]?.host, 'internationalized-address.invalid')
    const word = /=\?UTF-8\?B\?([^?]+)\?=/.exec(out.to?.[0]?.name as string)?.[1] as string
    assert.equal(Buffer.from(word, 'base64').toString(), '@bücher.example')
  })

  it('writes a BODYSTRUCTURE parameter that is not ASCII in its RFC 2231 form and drops a description', () => {
    const single = {
      kind: 'single' as const,
      type: 'text',
      subtype: 'plain',
      params: [['name', 'Grüße.txt']] as const,
      id: null,
      description: 'Grüße',
      encoding: '7bit',
      size: 1,
      lines: 1,
      message: null,
      ext: {
        md5: null,
        disposition: { type: 'attachment', params: [['filename', 'ü']] as const },
        language: null,
        location: null,
      },
    }
    const out = surrogateBodyStructure({
      kind: 'multipart',
      parts: [single],
      subtype: 'mixed',
      ext: { ...single.ext, params: [] },
    })
    assert.doesNotMatch(JSON.stringify(out), /\\u00/)
    assert.match(JSON.stringify(out), /"filename\*","UTF-8''%C3%BC"/)
    assert.match(JSON.stringify(out), /"name\*","UTF-8''Gr%C3%BC%C3%9Fe\.txt"/)
    assert.match(JSON.stringify(out), /"description":null/)
  })
})

describe('RFC 6858 surrogate BODYSTRUCTURE extension', () => {
  const part = (ext: { language: readonly string[] | null; location: string | null }) => ({
    kind: 'single' as const,
    type: 'text',
    subtype: 'plain',
    params: [] as const,
    id: null,
    description: null as string | null,
    encoding: '7bit',
    size: 1,
    lines: 1,
    message: null,
    ext: { md5: null, disposition: null, ...ext },
  })
  const extOf = (b: ReturnType<typeof surrogateBodyStructure>) => (b.kind === 'single' ? b.ext : null)

  it('keeps an ASCII language and location, and the same object when nothing changes', () => {
    const ascii = part({ language: ['en', 'de'], location: 'http://example.org/a' })
    assert.equal(surrogateBodyStructure(ascii), ascii)
    const none = part({ language: null, location: null })
    assert.equal(surrogateBodyStructure(none), none)
  })

  it('rewrites the body of an embedded message, and keeps the same object when it is ASCII', () => {
    const ascii = part({ language: null, location: null })
    const envelope = {
      date: null,
      subject: 'x',
      from: null,
      sender: null,
      replyTo: null,
      to: null,
      cc: null,
      bcc: null,
      inReplyTo: null,
      messageId: null,
    }
    const embedded = (body: typeof ascii) => ({
      ...part({ language: null, location: null }),
      type: 'message',
      subtype: 'rfc822',
      message: { envelope, body },
    })
    const same = embedded(ascii)
    assert.equal(surrogateBodyStructure(same), same)
    const out = surrogateBodyStructure(embedded({ ...ascii, description: 'Grüße' }))
    assert.equal(out.kind === 'single' && out.message?.body.kind === 'single' && out.message.body.description, null)
  })

  it('drops a language tag and a location that are not ASCII, and the whole language when none is left', () => {
    assert.deepEqual(
      extOf(surrogateBodyStructure(part({ language: ['en', '日本'], location: 'http://bücher.example/' }))),
      {
        md5: null,
        disposition: null,
        language: ['en'],
        location: null,
      },
    )
    assert.equal(extOf(surrogateBodyStructure(part({ language: ['日本'], location: null })))?.language, null)
  })
})

describe('surrogateSlice', () => {
  const raw = Buffer.from('0123456789abcdefghij')
  const open = async (start: number, end: number) => new Blob([raw.subarray(start, end)]).stream()
  const read = async (s: ReadableStream<Uint8Array>) => new Response(s).text()
  const within = { start: 2, end: 18 }
  const replacements = [
    { start: 4, end: 6, bytes: Buffer.from('XXXXX') },
    { start: 10, end: 12, bytes: Buffer.from('') },
  ]

  it('counts offsets in the surrogate: every slice is that range of the whole', async () => {
    const full = await read(surrogateSlice(open, within, replacements, 0, 17))
    assert.equal(full, `23XXXXX6789${raw.subarray(12, 18)}`)
    for (const [from, to] of [
      [0, 3],
      [1, 8],
      [2, 2],
      [7, 17],
      [10, 17],
    ] as const)
      assert.equal(
        await read(surrogateSlice(open, within, replacements, from, to)),
        full.slice(from, to),
        `${from}-${to}`,
      )
  })
})

describe('hasEightBitHeader', () => {
  const stream = (text: string) => new Blob([Buffer.from(text)]).stream()
  it('looks at the header block only', async () => {
    assert.equal(await hasEightBitHeader(stream('Subject: Grüße\r\n\r\nbody')), true)
    assert.equal(await hasEightBitHeader(stream('Subject: x\r\n\r\nGrüße')), false)
    assert.equal(await hasEightBitHeader(stream('Subject: x\n\nGrüße')), false)
  })
})
