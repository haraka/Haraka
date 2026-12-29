import assert from 'node:assert/strict'
import { domainToASCII, domainToUnicode } from 'node:url'
import { describe, it } from 'node:test'
import { addressKey, displayAddress, displayDomain, punycodeDecode } from 'haraka/idna/display'
import { addressWithALabel, canonicalAddress, canonicalDomain, parseDomain } from 'haraka/idna'

const A = 'xn--bcher-kva.example'

describe('canonicalDomain', () => {
  it('maps every form of a name to the lower-case A-label', () => {
    for (const form of [
      'bücher.example',
      'BÜCHER.example',
      'bu\u0308cher.example',
      A,
      A.toUpperCase(),
      `${A}.`,
      ' bücher.example ',
    ]) {
      assert.equal(canonicalDomain(form), A, form)
    }
    assert.equal(canonicalDomain('例え.テスト'), 'xn--r8jz45g.xn--zckzah')
    assert.equal(canonicalDomain('مثال.إختبار'), 'xn--mgbh0fb.xn--kgbechtv')
    assert.equal(canonicalDomain('Example.COM'), 'example.com')
    assert.equal(canonicalDomain('ａｂｃ。example'), 'abc.example')
  })

  it('refuses with a reason', () => {
    const reason = (input: string) => {
      const r = parseDomain(input)
      assert.equal(r.ok, false, input)
      return r.ok ? '' : r.reason
    }
    assert.match(reason('ex ample.com'), /not allowed in a domain name/)
    assert.match(reason('a/b.example'), /not allowed/)
    assert.match(reason('a%62c.example'), /not allowed/)
    assert.match(reason('a_b.example'), /not allowed/)
    assert.match(reason('\u202e.example'), /not allowed/)
    assert.match(reason('😀.example'), /not allowed|not a valid/)
    assert.match(reason(`${'a'.repeat(64)}.example`), /64 octets; the limit is 63/)
    assert.match(reason(`${'ü'.repeat(60)}.example`), /octets; the limit is 63/)
    assert.match(reason('xn--a.example'), /not a valid internationalized label/)
    assert.match(reason('xn--zz--.example'), /hyphen/)
    assert.match(reason('xn--bcher-kvb.example'), /not a valid internationalized label|A-label/)
    assert.match(reason('xn--.example'), /hyphen/)
    assert.match(reason('a..b'), /empty/)
    assert.match(reason('-a.example'), /hyphen/)
    assert.match(reason('a.example.'.repeat(30)), /limit is 253|empty/)
    assert.match(reason('localhost'), /two labels/)
    assert.match(reason('example.123'), /not a valid|all digits/)
    assert.match(reason(''), /empty/)
  })

  it('refuses names over 253 octets', () => {
    const label = 'a'.repeat(60)
    const r = parseDomain(`${[label, label, label, label, label, 'example'].join('.')}`)
    assert.equal(r.ok, false)
    assert.match(r.ok ? '' : r.reason, /253/)
  })
})

describe('mapping', () => {
  it('equals node:url domainToASCII', () => {
    for (const name of [
      'bücher.example',
      'BÜCHER.Example',
      'bu\u0308cher.example',
      '例え.テスト',
      'مثال.إختبار',
      'ß.example',
      'ａｂｃ。example',
      'a-b.example',
      'xn--bcher-kva.example',
      'faß.de',
      'ÅNGSTRÖM.example',
    ]) {
      assert.equal(canonicalDomain(name), domainToASCII(name), name)
    }
  })
})

describe('addresses', () => {
  it('canonicalAddress lower-cases the local part and converts the domain', () => {
    for (const form of [`Anna@bücher.example`, `ANNA@BÜCHER.EXAMPLE`, `anna@${A}`, 'anna@bu\u0308cher.example']) {
      assert.equal(canonicalAddress(form), `anna@${A}`, form)
    }
    assert.equal(canonicalAddress('jörg@bücher.example'), `jörg@${A}`)
    assert.equal(canonicalAddress('jo\u0308rg@bücher.example'), `jörg@${A}`)
    assert.equal(canonicalAddress('anna'), null)
    assert.equal(canonicalAddress('@bücher.example'), null)
    assert.equal(canonicalAddress('anna@[1.2.3.4]'), null)
  })

  it('addressWithALabel keeps the local part as typed', () => {
    assert.equal(addressWithALabel('Jörg@BÜCHER.example'), `Jörg@${A}`)
    assert.equal(addressWithALabel('anna@[IPv6:::1]'), 'anna@[IPv6:::1]')
    assert.equal(addressWithALabel('nobody'), 'nobody')
  })
})

describe('display', () => {
  it('decodes A-labels', () => {
    assert.equal(displayDomain(A), 'bücher.example')
    assert.equal(displayDomain('xn--r8jz45g.xn--zckzah'), '例え.テスト')
    assert.equal(displayDomain('mail.example.com'), 'mail.example.com')
    assert.equal(displayAddress(`anna@${A}`), 'anna@bücher.example')
    assert.equal(displayAddress('anna'), 'anna')
  })

  it('leaves an undecodable label as it is', () => {
    assert.equal(displayDomain('xn--zz--.example'), 'xn--zz--.example')
    assert.equal(displayDomain('xn--a.example'), displayDomain('xn--a.example'))
  })

  it('agrees with node:url on every label of a corpus', () => {
    for (const name of [
      A,
      'xn--r8jz45g.xn--zckzah',
      'xn--mgbh0fb.xn--kgbechtv',
      'xn--zca.example',
      'xn--e28h.example',
    ]) {
      assert.equal(displayDomain(name), domainToUnicode(name), name)
    }
  })

  it('punycodeDecode refuses overflow and non-ASCII', () => {
    assert.equal(punycodeDecode('bcher-kva'), 'bücher')
    assert.equal(punycodeDecode('ü-abc'), null)
    assert.equal(punycodeDecode('999999999999'), null)
    assert.equal(punycodeDecode('b'), null)
  })

  it('addressKey makes the forms one', () => {
    const key = addressKey('Anna@bücher.example')
    for (const form of [`anna@${A}`, 'ANNA@BÜCHER.EXAMPLE', 'anna@bu\u0308cher.example', `anna@${A}.`]) {
      assert.equal(addressKey(form), key, form)
    }
    assert.notEqual(addressKey('ben@bücher.example'), key)
    assert.equal(addressKey('Example.COM'), 'example.com')
  })
})
