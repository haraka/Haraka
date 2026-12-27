import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  base64Lines,
  binary,
  bytesOf,
  concat,
  decodeBody,
  decodeText,
  decodeWords,
  fromBase64,
  header,
  parseEntity,
  parseParams,
  parts,
  quotable,
  readable,
  split,
} from '../../src/webmail/smime/mime.ts'
import { lock, unlock, WrongPassphrase } from '../../src/webmail/smime/vault.ts'

const utf8 = (s: string) => new TextEncoder().encode(s)

test('split: folded fields, the body after the empty line, LF-only input, no header, no body', () => {
  const s = split(bytesOf('Subject: a\r\n b\r\nX: 1\r\n\r\nbody\r\n'))
  assert.deepEqual(
    s.fields.map((f) => f.name),
    ['subject', 'x'],
  )
  assert.equal(header(s.fields, 'subject'), 'a b')
  assert.equal(binary(s.body), 'body\r\n')
  assert.equal(binary(split(bytesOf('A: 1\n\nb')).body), 'b')
  assert.equal(split(bytesOf('\r\nonly body')).fields.length, 0)
  assert.equal(binary(split(bytesOf('\nb')).body), 'b')
  const headOnly = split(bytesOf('A: 1\r\n'))
  assert.equal(headOnly.body.length, 0)
  assert.equal(header(headOnly.fields, 'b'), undefined)
})

test('parameters: quoted, RFC 2231 continuations and charsets', () => {
  const ct = parseParams('Multipart/Mixed; boundary="a \\"b\\""; charset=utf-8')
  assert.equal(ct.type, 'multipart/mixed')
  assert.equal(ct.params.get('boundary'), 'a "b"')
  const d = parseParams("attachment; filename*0*=utf-8''%E2%82%AC; filename*1=uro.txt")
  assert.equal(d.params.get('filename'), '€uro.txt')
  assert.equal(parseParams("x; name*=iso-8859-1'en'caf%E9").params.get('name'), 'café')
  assert.equal(parseParams('text/plain').params.size, 0)
  assert.equal(parseParams('x; name*0=plain; name*1*=%41').params.get('name'), 'plainA')
  assert.equal(parseParams("x; name*=''%41").params.get('name'), 'A')
  assert.equal(parseParams('x; name*1=b').params.get('name'), 'b')
})

test('parameters: a __proto__ continuation is a parameter, never a write to Object.prototype', () => {
  const ct = parseParams('application/pkcs7-mime; __proto__*0=a; __proto__*5*=%41; constructor*0=c')
  assert.equal(ct.params.get('__proto__'), 'aA')
  assert.equal(ct.params.get('constructor'), 'c')
  assert.equal(Object.hasOwn(Object.prototype, '0'), false)
  assert.equal(Object.hasOwn(Object.prototype, '5'), false)
})

test('multipart parts are the bytes between delimiters; the CRLF before a delimiter is the delimiter’s', () => {
  const body = bytesOf('preamble\r\n--b\r\nA: 1\r\n\r\none\r\n--b\r\n\r\ntwo\r\n--b--\r\nepilogue')
  assert.deepEqual(parts(body, 'b').map(binary), ['A: 1\r\n\r\none', '\r\ntwo'])
  assert.deepEqual(parts(bytesOf('x--b in a line\r\n--b\r\nz\r\n--b--'), 'b').map(binary), ['z'])
  assert.deepEqual(parts(bytesOf('--b'), 'b'), [])
  assert.deepEqual(parts(bytesOf('--b\none\n--b\ntwo'), 'b').map(binary), ['one'])
})

test('bodies decode from base64 and quoted-printable; text by charset, unknown charsets as UTF-8', () => {
  assert.equal(binary(decodeBody(bytesOf('aGk=\r\n'), 'Base64')), 'hi')
  assert.equal(decodeText(decodeBody(bytesOf('caf=C3=A9 =\r\nau lait'), 'quoted-printable'), 'utf-8'), 'café au lait')
  assert.equal(binary(decodeBody(bytesOf('raw'), undefined)), 'raw')
  assert.equal(decodeText(bytesOf('\xe9'), 'iso-8859-1'), 'é')
  assert.equal(decodeText(utf8('é'), 'x-unknown'), 'é')
  assert.equal(binary(fromBase64(base64Lines(new Uint8Array(100).fill(65)).replace(/\r\n/g, ''))), 'A'.repeat(100))
  assert.equal(base64Lines(new Uint8Array(100)).split('\r\n')[0]?.length, 76)
})

test('encoded words (RFC 2047) and raw UTF-8 header text', () => {
  assert.equal(decodeWords('=?UTF-8?B?4oKs?= =?iso-8859-1?Q?caf=E9_au?= lait'), '€café au lait')
  assert.equal(decodeWords(binary(utf8('Grüße'))), 'Grüße')
})

const entity = (lines: string[]) => bytesOf(lines.join('\r\n'))

test('readable: alternative picks HTML, plain text kept for the text view; attachments listed', () => {
  const e = parseEntity(
    entity([
      'Content-Type: multipart/mixed; boundary=m',
      '',
      '--m',
      'Content-Type: multipart/alternative; boundary=a',
      '',
      '--a',
      'Content-Type: text/plain',
      '',
      'plain',
      '--a',
      'Content-Type: text/html',
      '',
      '<b>html</b>',
      '--a--',
      '--m',
      'Content-Type: application/pdf; name="=?UTF-8?Q?r=C3=A9sum=C3=A9.pdf?="',
      'Content-Transfer-Encoding: base64',
      '',
      'JVBERg==',
      '--m--',
    ]),
  )
  const r = readable(e)
  assert.equal(r.html, '<b>html</b>')
  assert.equal(r.text, 'plain')
  assert.deepEqual(
    r.attachments.map((a) => [a.name, a.type, binary(a.body)]),
    [['résumé.pdf', 'application/pdf', '%PDF']],
  )
})

test('readable: related keeps its inline parts by Content-ID; mixed plain text becomes HTML next to HTML', () => {
  const r = readable(
    parseEntity(
      entity([
        'Content-Type: multipart/mixed; boundary=m',
        '',
        '--m',
        'Content-Type: multipart/related; boundary=r',
        '',
        '--r',
        'Content-Type: text/html',
        '',
        '<img src="cid:dot">',
        '--r',
        'Content-Type: image/png',
        'Content-ID: <dot>',
        '',
        'png',
        '--r--',
        '--m',
        'Content-Type: text/plain',
        '',
        'a < b',
        '--m--',
      ]),
    ),
  )
  assert.equal(r.html, '<img src="cid:dot"><hr><pre>a &lt; b</pre>')
  assert.equal(r.text, 'a < b')
  assert.equal(r.attachments[0]?.cid, 'dot')
})

test('readable: plain only; no HTML; an attachment-disposition text part stays an attachment', () => {
  const r = readable(
    parseEntity(
      entity([
        'Content-Type: multipart/mixed; boundary=m',
        '',
        '--m',
        '',
        'default type',
        '--m',
        'Content-Type: text/plain',
        'Content-Disposition: attachment; filename=notes.txt',
        '',
        'notes',
        '--m--',
      ]),
    ),
  )
  assert.equal(r.html, null)
  assert.equal(r.text, 'default type')
  assert.equal(r.attachments[0]?.name, 'notes.txt')
})

test('quotable: the plain text, else an HTML-only message as text', () => {
  const html = readable(parseEntity(entity(['Content-Type: text/html', '', '<p>The plan is to meet at noon</p>'])))
  assert.equal(html.text, '')
  assert.match(quotable(html), /^\s*The plan is to meet at noon\s*$/)
  assert.equal(quotable(readable(parseEntity(entity(['Content-Type: text/plain', '', 'plain'])))), 'plain')
})

test('nesting past the limit is a leaf, not a stack overflow', () => {
  let e = 'Content-Type: text/plain\r\n\r\nleaf'
  for (let i = 0; i < 30; i++) e = `Content-Type: multipart/mixed; boundary=b${i}\r\n\r\n--b${i}\r\n${e}\r\n--b${i}--`
  const r = readable(parseEntity(bytesOf(e)))
  assert.equal(r.attachments.length, 1)
  assert.equal(r.attachments[0]?.type, 'multipart/mixed')
})

test('concat joins byte arrays', () => {
  assert.equal(binary(concat(bytesOf('a'), bytesOf('bc'))), 'abc')
})

test('vault: the passphrase unlocks the sealed key; a wrong one is refused', async () => {
  const secret = utf8('pkcs8 bytes')
  const sealed = await lock(secret, 'correct horse', 1000)
  assert.equal(sealed.iterations, 1000)
  assert.notDeepEqual(sealed.data.subarray(0, secret.length), secret)
  assert.deepEqual(await unlock(sealed, 'correct horse'), secret)
  await assert.rejects(unlock(sealed, 'wrong'), WrongPassphrase)
})
