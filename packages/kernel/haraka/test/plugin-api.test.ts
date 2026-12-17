import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { buildAddress, definePlugin, parseAddress, v3HeadersDecoded } from 'haraka'
import { LegacyHeader } from '../src/legacy/compat.ts'
import { Headers } from '../src/smtp/headers.ts'
import { type Started, start } from './support.ts'

const SRS = `SRS0=HHH=TT=example.org=${'u'.repeat(60)}@forward.test`

describe('parseAddress and buildAddress (haraka)', () => {
  it('parses as the session parses MAIL FROM and RCPT TO: postel by default, brackets optional, <> is null', () => {
    const a = parseAddress('<Ann@Example.COM>')
    assert.deepEqual(
      [a.address, a.user, a.host, a.format()],
      ['Ann@Example.COM', 'Ann', 'example.com', '<Ann@Example.COM>'],
    )
    assert.equal(parseAddress('ann@example.com').address, 'ann@example.com')
    assert.equal(parseAddress(SRS).user?.length, 84, 'an SRS local part past 64 octets')
    assert.equal(parseAddress('<>').isNull(), true)
    assert.equal(parseAddress('').isNull(), true)
    assert.throws(() => parseAddress(SRS, { postel: false }), /local-part exceeds 64/)
    assert.throws(() => parseAddress('a@b@c.test'), /Invalid RFC-5321 address/)
    assert.throws(() => parseAddress('a@b.test>\r\nRCPT TO:<x@y.test'))
  })

  it('builds from a local part and a domain with the same checks', () => {
    const a = buildAddress('"a b"', 'Example.COM')
    assert.deepEqual([a.address, a.user, a.host, a.isNull()], ['"a b"@Example.COM', '"a b"', 'example.com', false])
    assert.equal(buildAddress('x'.repeat(70), 'b.test').user, 'x'.repeat(70))
    assert.throws(() => buildAddress('a b', 'b.test'), /Invalid RFC-5321 address/)
    assert.throws(() => buildAddress('a', 'b..test'), /Invalid RFC-5321 address/)
    assert.throws(() => buildAddress('x'.repeat(70), 'b.test', { postel: false }), /local-part exceeds 64/)
  })

  describe('in an envelope rewrite', () => {
    let s: Started
    const queued: string[][] = []
    before(async () => {
      const rewrite = definePlugin({
        name: 'rewrite',
        hooks: {
          rcpt(ctx) {
            ctx.txn.envelope.replaceRecipient(ctx.txn.rcpts.length - 1, buildAddress('helpme+fwd', 'Gmail.com'))
            ctx.txn.envelope.setMailFrom(parseAddress(SRS))
            ctx.session.setRelaying(true)
            return { action: 'accept' }
          },
          queue_outbound(ctx) {
            queued.push([ctx.txn.mailFrom?.address ?? '', ...ctx.txn.rcpts.map((r) => r.address.address)])
            return { id: 'test' }
          },
        },
      })
      s = await start({ plugins: ['rewrite'] }, { plugins: [rewrite] })
    })
    after(() => s.stop())

    it('replaceRecipient and setMailFrom take the constructed addresses', async () => {
      const c = s.server.inject('mx', { ip: '192.0.2.9', port: 1 })
      await c.read()
      const replies: string[] = []
      for (const line of ['EHLO c.test', 'MAIL FROM:<x@sender.test>', 'RCPT TO:<support@example.com>', 'DATA']) {
        c.write(`${line}\r\n`)
        replies.push((await c.read()).toString())
      }
      assert.match(replies.at(-1) as string, /^354 /, replies.join(''))
      c.write('Subject: s\r\n\r\nbody\r\n.\r\n')
      assert.match((await c.read()).toString(), /^250 /)
      await c.end()
      assert.deepEqual(queued, [[SRS, 'helpme+fwd@Gmail.com']])
    })
  })
})

describe('v3HeadersDecoded (haraka)', () => {
  const block = [
    'Subject: =?UTF-8?Q?Caf=C3=A9?=  ',
    'X-Spaced: value \t',
    'Content-Disposition: inline;',
    " filename*0*=UTF-8''%C3%A9t%C3%A9; filename*1*=.txt",
    'Received: from a',
    'Received: from b',
    'X-Empty:',
    '',
    '',
  ].join('\r\n')

  it("is the legacy layer's headers_decoded: no trimming, RFC 2231 parameters appended", () => {
    const headers = Headers.parse(block)
    const decoded = v3HeadersDecoded(headers)
    assert.deepEqual(decoded, new LegacyHeader(() => headers).headers_decoded)
    assert.deepEqual(
      { ...decoded },
      {
        subject: ['Café  '],
        'x-spaced': ['value \t'],
        'content-disposition': ['inline; filename*0*=UTF-8\'\'%C3%A9t%C3%A9; filename*1*=.txt filename="été.txt";'],
        received: ['from a', 'from b'],
        'x-empty': [''],
      },
    )
    assert.equal(Object.getPrototypeOf(decoded), null, 'a header named __proto__ is a key like any other')
  })
})
