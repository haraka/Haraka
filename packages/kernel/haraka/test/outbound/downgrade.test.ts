import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { downgradeAddress } from '../../src/outbound/address.ts'
import { BodySource, downgradeHead, hasUtf8Headers } from '../../src/outbound/downgrade.ts'

const down = (head: string) => {
  const r = downgradeHead(Buffer.from(head))
  return 'head' in r ? r.head.toString() : `refused: ${r.refused}`
}
const stream = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const chunk of chunks) c.enqueue(Buffer.from(chunk))
      c.close()
    },
  })
const text = async (s: ReadableStream<Uint8Array>) => {
  const parts: Uint8Array[] = []
  for await (const c of s) parts.push(c)
  return Buffer.concat(parts).toString()
}

describe('RFC 6531 §3.7 downgrade', () => {
  it('writes the domain of an address with an ASCII local part as the A-label', () => {
    assert.equal(downgradeAddress('x@BÜCHER.example'), 'x@xn--bcher-kva.example')
    assert.equal(downgradeAddress('x@xn--bcher-kva.example'), 'x@xn--bcher-kva.example')
    assert.equal(downgradeAddress('jörg@xn--bcher-kva.example'), null)
  })

  it('leaves an ASCII header block as it is', () => {
    assert.equal(down('Subject: ok\r\nTo: a@b.example\r\n'), 'Subject: ok\r\nTo: a@b.example\r\n')
  })

  it('encodes display names and comments, and writes domains as A-labels', () => {
    assert.equal(
      down('To: "Zoë, Müller" <z@BÜCHER.example>, plain@例え.テスト (Büro)\r\n'),
      'To: =?UTF-8?B?Wm/DqywgTcO8bGxlcg==?= <z@xn--bcher-kva.example>, plain@xn--r8jz45g.xn--zckzah (=?UTF-8?B?QsO8cm8=?=)\r\n',
    )
    assert.equal(down('From: Jörg <a@b.example>\r\n'), 'From: =?UTF-8?B?SsO2cmc=?= <a@b.example>\r\n')
  })

  it('encodes an unstructured field in words of at most 75 characters, on folded lines', () => {
    const out = down(`Subject: ${'Grüße '.repeat(30)}\r\nX-Note: ünï\r\n`)
    const lines = out.split('\r\n')
    assert.ok(lines.length > 4)
    for (const word of out.match(/=\?UTF-8\?B\?[^?]+\?=/g) ?? []) assert.ok(word.length <= 75, word)
    assert.match(out, /^Subject: =\?UTF-8\?B\?[^?]+\?=\r\n =\?UTF-8\?B\?/)
    assert.match(out, /X-Note: =\?UTF-8\?B\?w7xuw68=\?=\r\n$/)
  })

  it('writes the domain of a message id and a reference as the A-label', () => {
    assert.equal(
      down('Message-ID: <1@bücher.example>\r\nReferences: <a@bücher.example>\r\n <b@x.example>\r\n'),
      'Message-ID: <1@xn--bcher-kva.example>\r\nReferences: <a@xn--bcher-kva.example> <b@x.example>\r\n',
    )
  })

  it('refuses what has no ASCII form, naming the field', () => {
    assert.equal(down('To: <jörg@b.example>\r\n'), 'refused: To: jörg@b.example has a local part that is not ASCII')
    assert.equal(down('To: jörg@b.example\r\n'), 'refused: To: jörg@b.example has a local part that is not ASCII')
    assert.match(down('To: g: ü@b.example;\r\n'), /^refused: To: an address group/)
    assert.match(down('Content-Type: text/plain; name="é.txt"\r\n'), /^refused: Content-Type /)
    assert.match(down('Subject\u00e9: x\r\n'), /^refused: header field name /)
  })

  it('leaves legacy 8-bit headers that are not UTF-8 alone', () => {
    const legacy = Buffer.from('Subject: caf\xe9\r\n', 'latin1')
    assert.equal(hasUtf8Headers(legacy), false)
    assert.deepEqual(downgradeHead(legacy), { head: legacy })
    assert.equal(hasUtf8Headers(Buffer.from('Subject: café\r\n')), true)
  })

  it('keeps the message whole around a replaced header block, and a retry sees the same bytes', async () => {
    const source = new BodySource(stream('Subject: a\r', '\n\r\nbo', 'dy'))
    const head = await source.head()
    assert.equal(head?.toString(), 'Subject: a\r\n')
    assert.equal((await source.head())?.toString(), 'Subject: a\r\n')
    assert.equal(await text(source.stream(Buffer.from('Subject: b\r\n'))), 'Subject: b\r\n\r\nbody')
  })

  it('returns the stream untouched when its head was not read, and null for no header block', async () => {
    assert.equal(await text(new BodySource(stream('Subject: a\r\n\r\nx')).stream()), 'Subject: a\r\n\r\nx')
    const none = new BodySource(stream('x'.repeat(40)), 16)
    assert.equal(await none.head(), null)
    assert.equal(await text(none.stream()), 'x'.repeat(40))
    assert.equal(await new BodySource(stream('\r\nbody')).head().then((h) => h?.length), 0)
    assert.equal(await new BodySource(stream('A: b\n\nbody')).head().then((h) => h?.toString()), 'A: b\n')
  })
})
