import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { canonicalDomain, parseDomain } from 'haraka/idna'
import { derivedProperty } from '#idna/protocol'
import { displayDomain } from 'haraka/idna/display'

/** RFC 3492 §6.3 on a U-label: the independent encoder for A-labels that UTS 46 would map or refuse. */
function punycodeEncode(input: string): string {
  const points = [...input].map((c) => c.codePointAt(0) as number)
  const basic = points.filter((c) => c < 0x80)
  let out = String.fromCodePoint(...basic)
  let handled = basic.length
  if (basic.length > 0) out += '-'
  const digit = (d: number) => String.fromCharCode(d < 26 ? d + 97 : d + 22)
  const adapt = (delta: number, count: number, first: boolean) => {
    let d = first ? Math.floor(delta / 700) : delta >> 1
    d += Math.floor(d / count)
    let k = 0
    for (; d > 455; k += 36) d = Math.floor(d / 35)
    return k + Math.floor((36 * d) / (d + 38))
  }
  let n = 128
  let delta = 0
  let bias = 72
  while (handled < points.length) {
    const m = Math.min(...points.filter((c) => c >= n))
    delta += (m - n) * (handled + 1)
    n = m
    for (const c of points) {
      if (c < n) delta++
      if (c !== n) continue
      let q = delta
      for (let k = 36; ; k += 36) {
        const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias
        if (q < t) break
        out += digit(t + ((q - t) % (36 - t)))
        q = Math.floor((q - t) / (36 - t))
      }
      out += digit(q)
      bias = adapt(delta, handled + 1, handled === basic.length)
      delta = 0
      handled++
    }
    delta++
    n++
  }
  return out
}

const aLabel = (uLabel: string) => `xn--${punycodeEncode(uLabel)}`
const reason = (name: string): string => {
  const r = parseDomain(name)
  assert.equal(r.ok, false, `${name} is accepted as ${r.ok ? r.domain : ''}`)
  return r.ok ? '' : r.reason
}

describe('RFC 5892 derived property', () => {
  it('classifies code points as the RFC 5892 table does', () => {
    const expected: Record<string, string> = {
      a: 'PVALID',
      '-': 'PVALID',
      '7': 'PVALID',
      A: 'DISALLOWED',
      ß: 'PVALID',
      ς: 'PVALID',
      ё: 'PVALID',
      '\u3007': 'PVALID',
      '\u00b7': 'CONTEXTO',
      '\u0661': 'CONTEXTO',
      '\u06f1': 'CONTEXTO',
      '\u30fb': 'CONTEXTO',
      '\u200c': 'CONTEXTJ',
      '\u200d': 'CONTEXTJ',
      '\u0640': 'DISALLOWED',
      ǅ: 'DISALLOWED',
      ſ: 'DISALLOWED',
      ａ: 'DISALLOWED',
      '\u1100': 'DISALLOWED',
      '\u00a0': 'DISALLOWED',
      '\u00ad': 'DISALLOWED',
      '\u2603': 'DISALLOWED',
      '😀': 'DISALLOWED',
      Ꭰ: 'PVALID',
    }
    for (const [c, property] of Object.entries(expected)) assert.equal(derivedProperty(c), property, c)
  })
})

describe('IDNA2008 label rules (RFC 5891 §4.2, §5.4)', () => {
  it('accepts names that follow the rules, with the contextual characters', () => {
    const valid: Record<string, string> = {
      'straße.example': 'xn--strae-oqa.example',
      'ας.example': 'xn--mxa8a.example',
      'col·legi.example': `${aLabel('col·legi')}.example`,
      'ア・イ.example': `${aLabel('ア・イ')}.example`,
      'ג׳ד.example': `${aLabel('ג׳ד')}.example`,
      'می‌خواهم.example': `${aLabel('می‌خواهم')}.example`,
      'क्‍ष.example': `${aLabel('क्‍ष')}.example`,
      'مثال١٢٣.example': `${aLabel('مثال١٢٣')}.example`,
      'مثال۱۲۳.example': `${aLabel('مثال۱۲۳')}.example`,
      'שלום1.example': `${aLabel('שלום1')}.example`,
      'مثال.com': `${aLabel('مثال')}.com`,
      'a.مثال': `a.${aLabel('مثال')}`,
      '123abc.example': '123abc.example',
      'Ꭰ.example': `${aLabel('Ꭰ')}.example`,
    }
    for (const [name, a] of Object.entries(valid)) {
      const r = parseDomain(name)
      assert.ok(r.ok, `${name}: ${r.ok ? '' : r.reason}`)
      if (r.ok) assert.equal(r.domain, a, name)
    }
    assert.equal(canonicalDomain('͵α.example'), `${aLabel('͵α')}.example`)
  })

  it('keeps ß and the final sigma distinct from their transitional forms', () => {
    assert.equal(canonicalDomain('straße.example'), 'xn--strae-oqa.example')
    assert.notEqual(canonicalDomain('straße.example'), canonicalDomain('strasse.example'))
    assert.equal(displayDomain('xn--strae-oqa.example'), 'straße.example')
    assert.equal(displayDomain(canonicalDomain('ας.example') as string), 'ας.example')
  })

  it('round-trips an A-label through its U-label', () => {
    for (const name of [
      'bücher.example',
      '例え.テスト',
      'مثال.إختبار',
      'col·legi.example',
      'می‌خواهم.example',
      'ΑΣ.example',
    ]) {
      const a = canonicalDomain(name) as string
      assert.equal(canonicalDomain(displayDomain(a)), a, name)
    }
  })

  it('refuses a contextual character outside its rule', () => {
    assert.match(reason('a·b.example'), /U\+00B7/)
    assert.match(reason('·l.example'), /U\+00B7/)
    assert.match(reason('a͵.example'), /U\+0375/)
    assert.match(reason('a・b.example'), /U\+30FB/)
    assert.match(reason('a\u200db.example'), /not a valid|U\+200D/)
    assert.match(reason('a\u200cb.example'), /not a valid|U\+200C/)
    assert.match(reason(`${aLabel('a\u200db')}.example`), /U\+200D/)
    assert.match(reason(`${aLabel('a\u200cb')}.example`), /U\+200C/)
    assert.match(reason(`${aLabel('a׳')}.example`), /U\+05F3/)
    assert.match(reason(`${aLabel('a״')}.example`), /U\+05F4/)
    assert.match(reason(`${aLabel('م١۱')}.example`), /U\+0661|U\+06F1/)
    assert.match(reason(`${aLabel('م۱١')}.example`), /U\+0661|U\+06F1/)
  })

  it('refuses an A-label whose U-label breaks a rule, so it is no other form of a name', () => {
    assert.match(reason(`${aLabel('Ücher')}.example`), /U\+00DC|not a valid/)
    assert.match(reason(`${aLabel('bu\u0308cher')}.example`), /Normalization Form C/)
    assert.match(reason(`${aLabel('ab--ü')}.example`), /third and fourth/)
    assert.match(reason(`${aLabel('\u0301a')}.example`), /combining mark/)
    assert.match(reason(`${aLabel('a☃')}.example`), /U\+2603/)
    assert.match(reason(`${aLabel('a😀')}.example`), /U\+1F600/)
    assert.match(reason(`${aLabel('م\u0640م')}.example`), /U\+0640/)
    assert.match(reason(`${aLabel('\u1100a')}.example`), /U\+1100/)
    assert.match(reason(`${aLabel('ǅ')}.example`), /U\+01C5/)
    assert.match(reason('xn--abc-.example'), /hyphen/)
    assert.match(reason('xn--bcher-kva-.example'), /hyphen/)
  })

  it('refuses a label with hyphens in its third and fourth positions unless it is an A-label', () => {
    assert.match(reason('ab--c.example'), /third and fourth/)
    assert.match(reason('ab--ü.example'), /third and fourth|not a valid/)
    assert.ok(parseDomain('a-b--c.example').ok)
  })

  it('refuses a name with a right-to-left label unless every label follows the Bidi rule', () => {
    // Node 26's UTS 46 check refuses some of these names before ours, with the generic message
    const BIDI = /RFC 5893|not a valid internationalized domain name/
    assert.match(reason('مثال.1com'), BIDI)
    assert.match(reason(`${aLabel('ب1٢')}.example`), BIDI)
    assert.match(reason(`${aLabel('١مثال')}.example`), BIDI)
    assert.match(reason(`${aLabel('مثالa')}.example`), BIDI)
    assert.match(reason(`${aLabel('aمثال')}.example`), BIDI)
    assert.ok(parseDomain('123abc.example').ok)
  })
})
