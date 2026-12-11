import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { TenantId } from '#core'
import {
  attachmentPart,
  crlf,
  encodePhrase,
  encodeText,
  headerFields,
  MessageError,
  mimeBody,
  quotedPrintable,
  rfc5322Date,
} from '../../src/bulk-inject/mime.ts'
import { parseInjectRequest, RequestError } from '../../src/bulk-inject/request.ts'
import { maySendAs, parseTokens, TokenConfigError, tokenOf } from '../../src/bulk-inject/tokens.ts'
import { sha } from './support.ts'

describe('tokens', () => {
  const hash = sha('secret')
  it('reads [token:<name>] sections and finds a token by its bearer secret', () => {
    const tokens = parseTokens({
      main: { rate: '5' },
      'token:a': { secret_sha256: hash.toUpperCase(), tenant: '', domains: 'A.example b.example', rate: '7' },
    })
    assert.deepEqual(tokens.get(hash), {
      name: 'a',
      tenant: null,
      domains: ['a.example', 'b.example'],
      pools: [],
      rate: 7,
    })
    assert.equal(tokenOf(tokens, 'Bearer secret')?.name, 'a')
    assert.equal(tokenOf(tokens, 'bearer  secret ')?.name, 'a')
    for (const header of [null, 'Basic c2VjcmV0', 'Bearer', 'Bearer secret extra', 'Bearer other'])
      assert.equal(tokenOf(tokens, header), null, String(header))
  })
  it('refuses a bad token section', () => {
    for (const section of [
      { secret_sha256: 'short' },
      { secret_sha256: hash, rate: '0' },
      { secret_sha256: hash, rate: 'many' },
      { secret_sha256: hash, colour: 'blue' },
      'not a section',
    ])
      assert.throws(() => parseTokens({ 'token:x': section }), TokenConfigError, JSON.stringify(section))
    assert.throws(
      () => parseTokens({ 'token:x': { secret_sha256: hash }, 'token:y': { secret_sha256: hash } }),
      /the same secret as \[token:x\]/,
    )
  })
  it('lets the nearest directory domain decide, else the listed domains', async () => {
    const token = { name: 't', tenant: 'a' as TenantId, domains: ['listed.example'], pools: [], rate: null }
    const owners = new Map([
      ['a.example', 'a'],
      ['b.example', 'b'],
      ['a.b.example', 'a'],
    ])
    const owner = async (d: string) => (owners.has(d) ? { tenant: (owners.get(d) as TenantId) ?? null } : null)
    const may = (d: string) => maySendAs(token, d, owner)
    assert.equal(await may('A.EXAMPLE'), true)
    assert.equal(await may('x.a.b.example'), true, 'a.b.example is the nearest')
    assert.equal(await may('x.b.example'), false)
    assert.equal(await may('listed.example'), true)
    assert.equal(await may('example'), false)
  })
})

describe('mime', () => {
  it('quoted-printable keeps lines within 76 characters and never splits an escape', () => {
    const qp = quotedPrintable(`${'é'.repeat(40)}\r\n${'a'.repeat(100)} \r\nend\t`)
    for (const line of qp.split('\r\n')) assert.ok(line.length <= 76, line)
    assert.doesNotMatch(qp, /=[0-9A-F]?=\r\n/)
    assert.match(qp, /a=20\r\nend=09$/)
    assert.equal(
      Buffer.from(
        qp.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_m, h) => String.fromCharCode(Number.parseInt(h, 16))),
        'latin1',
      ).toString(),
      `${'é'.repeat(40)}\r\n${'a'.repeat(100)} \r\nend\t`,
    )
  })
  it('encodes unstructured text and display names that need it', () => {
    assert.equal(encodeText('Subject', 'plain'), 'plain')
    assert.match(encodeText('Subject', 'déjà vu'), /^=\?UTF-8\?B\?/)
    assert.match(encodeText('Subject', '=?utf-8?q?looks?='), /^=\?UTF-8\?B\?/)
    assert.match(encodeText('Subject', 'x'.repeat(1000)), /\r\n =\?UTF-8\?B\?/)
    assert.throws(() => encodeText('Subject', 'a\tb'), MessageError)
    assert.equal(encodePhrase('Acme News'), 'Acme News')
    assert.equal(encodePhrase('Acme, Inc. "HQ"'), '"Acme, Inc. \\"HQ\\""')
    assert.match(encodePhrase('Ünïcode'), /^=\?UTF-8\?B\?/)
    assert.throws(() => encodePhrase('a\nb'), MessageError)
  })
  it('names an attachment with RFC 2231 when needed', () => {
    const part = attachmentPart({
      filename: "résumé (1)'s.pdf",
      contentType: 'application/pdf',
      data: new Uint8Array([1]),
      contentId: null,
    })
    assert.match(part, /filename\*=UTF-8''r%C3%A9sum%C3%A9%20%281%29%27s\.pdf/)
    assert.match(
      attachmentPart({ filename: 'a"b.txt', contentType: 'text/plain', data: new Uint8Array(), contentId: null }),
      /filename\*=UTF-8''a%22b\.txt\r\n\r\n$/,
    )
  })
  it('sends short ASCII text as 7bit and the rest as quoted-printable', () => {
    assert.match(
      mimeBody({ text: 'hello\nworld', html: null, attachments: [] }),
      /^Content-Type: text\/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\nhello\r\nworld$/,
    )
    assert.match(
      mimeBody({ text: null, html: `<p>${'x'.repeat(1000)}</p>`, attachments: [] }),
      /^Content-Type: text\/html.*\r\nContent-Transfer-Encoding: quoted-printable/,
    )
  })
  it('reads folded header fields', () => {
    assert.deepEqual(headerFields('Subject: a\r\n b\r\nFROM:x@y\r\n\r\nbody'), [
      { name: 'subject', value: 'a b' },
      { name: 'from', value: 'x@y' },
    ])
    assert.throws(() => headerFields(' leading fold\r\n\r\n'), MessageError)
    assert.equal(crlf('a\nb\rc\r\nd'), 'a\r\nb\r\nc\r\nd')
    assert.equal(rfc5322Date(0), 'Thu, 01 Jan 1970 00:00:00 +0000')
  })
})

describe('request', () => {
  const base = {
    envelope_from: 'b@a.example',
    content: { from: 'n@a.example', subject: 's', text: 't' },
    recipients: ['r@x.example'],
  }
  const parse = (over: Record<string, unknown>, headerKey: string | null = null) =>
    parseInjectRequest({ ...base, ...over }, 5, headerKey)
  it('reads the defaults', () => {
    const r = parse({})
    assert.equal(r.dialect, 'handlebars')
    assert.equal(r.campaign, null)
    assert.equal(r.unsubscribe, null)
    assert.deepEqual(r.recipients, [{ email: 'r@x.example', name: null, substitutions: {} }])
    assert.deepEqual(r.content.kind === 'structured' && r.content.attachments, [])
    assert.equal(parse({ idempotency_key: null }, 'h').idempotencyKey, 'h')
  })
  it('refuses each malformed field', () => {
    const content = base.content
    for (const over of [
      { envelope_from: 5 },
      { content: 'x' },
      { content: { raw: 'x', subject: 's' } },
      { content: { raw: 7 } },
      { content: { ...content, from: 5 } },
      { content: { ...content, from: { email: 'n@a.example', label: 'x' } } },
      { content: { ...content, headers: [] } },
      { content: { ...content, headers: { 'X-A': 5 } } },
      { content: { ...content, attachments: {} } },
      { content: { ...content, attachments: ['x'] } },
      { content: { ...content, attachments: [{ filename: 'a', content: 'QQ==', content_type: 'text' }] } },
      { content: { ...content, attachments: [{ filename: 'a', content: 'QQ==', content_id: '<x>' }] } },
      { content: { ...content, attachments: [{ filename: 'a', content: 'QQ=' }] } },
      { content: { ...content, attachments: [{ filename: 'a\n', content: 'QQ==' }] } },
      { recipients: Array(6).fill('r@x.example') },
      { recipients: [{ email: 'r@x.example', substitutions: [] }] },
      { recipients: [{ email: 'r@x.example', extra: 1 }] },
      { substitutions: 'x' },
      { unsubscribe: 'https://x' },
      { unsubscribe: { builtin: false } },
      { idempotency_key: 'x'.repeat(256) },
    ])
      assert.throws(() => parse(over), RequestError, JSON.stringify(over))
  })
})
