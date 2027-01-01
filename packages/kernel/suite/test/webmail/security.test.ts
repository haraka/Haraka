import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { AUTH_RESULTS } from '../../src/webmail/cal/invite.ts'
import type { Email } from '../../src/webmail/jmap/types.ts'
import { RECEIVED, securityOf } from '../../src/webmail/security.ts'

const OURS = ['mail.example']

const email = (o: { from?: string; ar?: string[]; received?: string[] }): Email =>
  ({
    from: o.from === undefined ? [{ name: null, email: 'news@shop.example' }] : [{ name: null, email: o.from }],
    ...(o.ar === undefined ? {} : { [AUTH_RESULTS]: o.ar }),
    ...(o.received === undefined ? {} : { [RECEIVED]: o.received }),
  }) as unknown as Email

const ours = (results: string) => ` mail.example;\r\n\t${results}`

const TLS_HOP =
  ' from mta.shop.example (mta.shop.example [192.0.2.7])\r\n\tby mail.example (Haraka) with ESMTPS id 6F1B\r\n\t(envelope-from <bounce@shop.example>)\r\n\ttls TLS_AES_256_GCM_SHA384;\r\n\tThu, 31 Dec 2026 09:00:00 +0000'

describe('authentication results of this server', () => {
  it('DMARC pass is verified, with the domain each method checked', () => {
    const s = securityOf(
      email({
        ar: [
          ours(
            'dkim=pass header.d=shop.example header.s=s1;\r\n\tspf=pass smtp.mailfrom=bounce@shop.example;\r\n\tdmarc=pass header.from=shop.example',
          ),
        ],
      }),
      OURS,
    )
    assert.equal(s.level, 'verified')
    assert.deepEqual(s.spf, { result: 'pass', domain: 'shop.example' })
    assert.deepEqual(s.dkim, { result: 'pass', domain: 'shop.example' })
    assert.deepEqual(s.dmarc, { result: 'pass', domain: 'shop.example' })
  })

  it('reads several methods, comments and a repeated DKIM result', () => {
    const s = securityOf(
      email({
        ar: [
          ` mail.example (Haraka) ;\r\n\tdkim=fail (bad signature; spf=pass) header.d=esp.example;\r\n\tdkim=pass header.d=shop.example;\r\n\tspf=softfail (domain does not designate) smtp.mailfrom=shop.example;\r\n\tarc=none;\r\n\tdmarc=pass (p=none) header.from=shop.example`,
        ],
      }),
      OURS,
    )
    assert.deepEqual(s.dkim, { result: 'pass', domain: 'shop.example' })
    assert.deepEqual(s.spf, { result: 'fail', domain: 'shop.example' })
    assert.equal(s.level, 'verified')
  })

  it('a DMARC failure is failed', () => {
    const s = securityOf(
      email({ ar: [ours('spf=fail smtp.mailfrom=shop.example; dkim=none; dmarc=fail header.from=shop.example')] }),
      OURS,
    )
    assert.equal(s.level, 'failed')
    assert.equal(s.dmarc.result, 'fail')
    assert.equal(s.dkim.result, 'none')
  })

  it('aligned DKIM or SPF pass is verified without a DMARC result; unaligned or failing results are partial', () => {
    assert.equal(securityOf(email({ ar: [ours('dkim=pass header.d=shop.example')] }), OURS).level, 'verified')
    assert.equal(securityOf(email({ ar: [ours('spf=pass smtp.mailfrom=a@shop.example')] }), OURS).level, 'verified')
    assert.equal(securityOf(email({ ar: [ours('dkim=pass header.d=esp.example')] }), OURS).level, 'partial')
    assert.equal(securityOf(email({ ar: [ours('spf=pass smtp.mailfrom=a@esp.example')] }), OURS).level, 'partial')
    assert.equal(securityOf(email({ ar: [ours('spf=fail smtp.mailfrom=shop.example')] }), OURS).level, 'partial')
    assert.equal(
      securityOf(
        email({ ar: [ours('spf=pass smtp.mailfrom=a@esp.example; dmarc=none header.from=shop.example')] }),
        OURS,
      ).level,
      'partial',
    )
  })

  it('none, neutral and the error results are not a pass or a fail', () => {
    const s = securityOf(
      email({ ar: [ours('spf=neutral smtp.mailfrom=shop.example; dkim=temperror; dmarc=permerror')] }),
      OURS,
    )
    assert.equal(s.spf.result, 'none')
    assert.equal(s.dkim.result, 'unknown')
    assert.equal(s.dmarc.result, 'unknown')
    assert.equal(s.level, 'unknown')
  })

  it('a field without a result, or a message without one, is unknown', () => {
    for (const e of [
      email({ ar: [ours('none')] }),
      email({ ar: [ours('auth=pass')] }),
      email({ ar: [ours('spf=none; dkim=none; dmarc=none')] }),
      email({ ar: [] }),
      email({}),
    ])
      assert.equal(securityOf(e, OURS).level, 'unknown')
    const noFrom = email({ from: 'undisclosed', ar: [ours('spf=pass smtp.mailfrom=shop.example')] })
    assert.equal(securityOf(noFrom, OURS).level, 'partial')
    assert.deepEqual(securityOf(email({}), OURS).spf, { result: 'unknown', domain: null })
  })

  it('reads spaces and tabs around = and ; , folded lines and upper case', () => {
    const s = securityOf(
      email({
        ar: [
          ' MAIL.Example ;\r\n  SPF = PASS   smtp.mailfrom =\tbounce@Shop.Example ;\r\n\tdkim\r\n\t=\r\n\tpass header.d = shop.example;\r\n\tDMARC = pass header.from = shop.example',
        ],
      }),
      OURS,
    )
    assert.equal(s.level, 'verified')
    assert.deepEqual(s.spf, { result: 'pass', domain: 'shop.example' })
    assert.deepEqual(s.dkim, { result: 'pass', domain: 'shop.example' })
  })
})

describe('a quoted value that ends in =', () => {
  it('does not take the next property for its value', () => {
    const s = securityOf(email({ ar: [ours('dkim=pass header.i="@a=" header.d=shop.example')] }), OURS)
    assert.deepEqual(s.dkim, { result: 'pass', domain: 'shop.example' })
  })
})

describe('authentication results a sender wrote', () => {
  const claim =
    'dkim=pass header.d=shop.example; spf=pass smtp.mailfrom=shop.example; dmarc=pass header.from=shop.example'
  const unknown = (e: Email) => {
    const s = securityOf(e, OURS)
    assert.equal(s.level, 'unknown')
    for (const m of [s.spf, s.dkim, s.dmarc]) assert.equal(m.result, 'unknown')
  }

  it('another authserv-id on top is ignored', () => {
    unknown(email({ ar: [` evil.example; ${claim}`] }))
    unknown(email({ ar: [` mail.example.evil.example; ${claim}`] }))
    unknown(email({ ar: [` evil.example (mail.example); ${claim}`] }))
  })

  it('a field below ours is ignored, and one forged above it cannot exist as ours', () => {
    const s = securityOf(
      email({
        ar: [
          ours('spf=fail smtp.mailfrom=shop.example; dmarc=fail header.from=shop.example'),
          ` mail.example; ${claim}`,
        ],
      }),
      OURS,
    )
    assert.equal(s.level, 'failed')
    unknown(email({ ar: [` evil.example; ${claim}`, ours(claim)] }))
  })

  it('no trusted authserv-id means no result is trusted', () => {
    assert.equal(securityOf(email({ ar: [ours(claim)] }), []).level, 'unknown')
  })

  it('text in a comment or a quoted value is not a result', () => {
    const s = securityOf(
      email({
        ar: [
          ours(
            'spf=fail smtp.mailfrom=shop.example (dmarc=pass header.from=shop.example); dkim=none header.i="@x; dkim=pass header.d=shop.example"',
          ),
        ],
      }),
      OURS,
    )
    assert.equal(s.dmarc.result, 'unknown')
    assert.equal(s.dkim.result, 'none')
  })
})

describe('transport security', () => {
  it('ESMTPS in the top Received field of this server is TLS', () => {
    assert.equal(securityOf(email({ received: [TLS_HOP] }), OURS).tls, 'tls')
    assert.equal(securityOf(email({ received: [TLS_HOP.replace('ESMTPS', 'ESMTPSA')] }), OURS).tls, 'tls')
    assert.equal(securityOf(email({ received: [TLS_HOP.replace('ESMTPS', 'esmtps')] }), OURS).tls, 'tls')
    assert.equal(securityOf(email({ received: [TLS_HOP.replace('ESMTPS', 'UTF8SMTPS')] }), OURS).tls, 'tls')
  })

  it('ESMTP without S is a connection without TLS', () => {
    assert.equal(securityOf(email({ received: [TLS_HOP.replace('ESMTPS', 'ESMTP')] }), OURS).tls, 'plain')
    assert.equal(securityOf(email({ received: [TLS_HOP.replace('ESMTPS', 'SMTP')] }), OURS).tls, 'plain')
  })

  it('no Received field, another keyword or a Received field of another host records nothing', () => {
    assert.equal(securityOf(email({}), OURS).tls, 'unknown')
    assert.equal(securityOf(email({ received: [] }), OURS).tls, 'unknown')
    assert.equal(securityOf(email({ received: [TLS_HOP.replace('ESMTPS', 'HTTP')] }), OURS).tls, 'unknown')
    assert.equal(
      securityOf(email({ received: [TLS_HOP.replace('mail.example', 'other.example')] }), OURS).tls,
      'unknown',
    )
    assert.equal(securityOf(email({ received: [TLS_HOP] }), []).tls, 'unknown')
  })

  it('only the top field counts: a sender cannot add TLS below, or hide plain text above', () => {
    const plain = TLS_HOP.replace('ESMTPS', 'ESMTP')
    assert.equal(securityOf(email({ received: [plain, TLS_HOP] }), OURS).tls, 'plain')
    assert.equal(securityOf(email({ received: [' from a by b with x', TLS_HOP] }), OURS).tls, 'unknown')
  })

  it('reads the clauses, not text in a comment or in the HELO name', () => {
    const helo = ' from by (x [192.0.2.1] by mail.example with ESMTPS)\r\n\tby other.example with ESMTP id 1;\r\n\tnow'
    assert.equal(securityOf(email({ received: [helo] }), OURS).tls, 'unknown')
    const comment = ' from x (by mail.example with ESMTPS)\r\n\tby mail.example (Haraka) with ESMTP id 1;\r\n\tnow'
    assert.equal(securityOf(email({ received: [comment] }), OURS).tls, 'plain')
    const date = ' from x\r\n\tby mail.example with ESMTP id 1; by other.example with ESMTPS'
    assert.equal(securityOf(email({ received: [date] }), OURS).tls, 'plain')
  })
})
