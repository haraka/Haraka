import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { displayLocaleOf, languageForPerson, matchLocale, negotiate, parseAcceptLanguage, resolveLocale } from '#i18n'

describe('resolveLocale', () => {
  it('maps every French tag to fr-CA and everything else to en', () => {
    for (const tag of ['fr', 'fr-CA', 'fr-FR', 'FR_be', 'fr-Latn-CH']) assert.equal(resolveLocale(tag), 'fr-CA', tag)
    for (const tag of ['en', 'en-GB', 'EN_us', 'de', 'frx', 'zh-Hant', '', undefined, null])
      assert.equal(resolveLocale(tag), 'en', String(tag))
  })

  it('tells an unsupported language from English', () => {
    assert.equal(matchLocale('de'), undefined)
    assert.equal(matchLocale('en-AU'), 'en')
    assert.equal(matchLocale(`fr-${'x'.repeat(40)}`), undefined)
  })
})

describe('parseAcceptLanguage', () => {
  it('sorts by q and keeps header order within one q', () => {
    assert.deepEqual(parseAcceptLanguage('fr-FR;q=0.9,en;q=0.8'), [
      { tag: 'fr-FR', q: 0.9 },
      { tag: 'en', q: 0.8 },
    ])
    assert.deepEqual(
      parseAcceptLanguage('en;q=0.5, de, fr-CA;q=0.5, es').map((r) => r.tag),
      ['de', 'es', 'en', 'fr-CA'],
    )
  })

  it('reads spaces, upper case q and a q of 1', () => {
    assert.deepEqual(parseAcceptLanguage(' fr ; Q = 0.7 ,en;q=1.000'), [
      { tag: 'en', q: 1 },
      { tag: 'fr', q: 0.7 },
    ])
  })

  it('drops wildcards, q=0 and junk', () => {
    assert.deepEqual(parseAcceptLanguage(''), [])
    assert.deepEqual(parseAcceptLanguage('*'), [])
    assert.deepEqual(parseAcceptLanguage('*;q=0.5, fr;q=0, en;q=0'), [])
    assert.deepEqual(
      parseAcceptLanguage('fr;q=abc, de;q=1.5, es;q=0.1234, it;x=1, ;q=1, ,, en_US, pt;q=, ja;q=.5, ko;q=-1, nl;q=1.'),
      [
        { tag: 'nl', q: 1 },
        { tag: 'ja', q: 0.5 },
      ],
    )
    assert.deepEqual(parseAcceptLanguage(undefined), [])
    assert.deepEqual(parseAcceptLanguage(null), [])
  })

  it('stops at a bounded number of entries and stays fast on a very long header', () => {
    const long = `${'x'.repeat(1_000_000)},fr`
    assert.deepEqual(parseAcceptLanguage(long), [{ tag: 'fr', q: 1 }])
    const many = Array.from({ length: 10_000 }, (_, i) => `l${i};q=0.5`).join(',')
    assert.equal(parseAcceptLanguage(many).length, 32)
    assert.deepEqual(parseAcceptLanguage(`${';'.repeat(100_000)}fr`), [])
  })
})

describe('negotiate', () => {
  it('is English with nothing to go on', () => {
    assert.equal(negotiate({}), 'en')
    assert.equal(negotiate({ explicit: '', device: null, accept: '', override: undefined, serverDefault: '' }), 'en')
  })

  it('prefers ?lang=, the account, the device, the owner override, the browser, the domain, then the server', () => {
    const all = {
      explicit: 'en',
      account: 'fr',
      device: 'fr',
      override: 'fr',
      accept: 'fr',
      domainDefault: 'fr',
      serverDefault: 'fr',
    }
    assert.equal(negotiate(all), 'en')
    assert.equal(negotiate({ ...all, explicit: undefined, account: 'en' }), 'en')
    assert.equal(negotiate({ ...all, explicit: null, account: '', device: 'en' }), 'en')
    assert.equal(negotiate({ ...all, explicit: '', account: '', device: '', override: 'en' }), 'en')
    assert.equal(negotiate({ ...all, explicit: '', account: '', device: '', override: '', accept: 'en' }), 'en')
    assert.equal(negotiate({ accept: 'fr', domainDefault: 'en', serverDefault: 'fr' }), 'fr-CA')
    assert.equal(negotiate({ domainDefault: 'en', serverDefault: 'fr-CA' }), 'en')
    assert.equal(negotiate({ domainDefault: '', serverDefault: 'fr-CA' }), 'fr-CA')
  })

  it("lets a person's own setting beat the device, and the device beat the owner's override", () => {
    assert.equal(negotiate({ account: 'fr-CA', device: 'en', override: 'en', accept: 'en' }), 'fr-CA')
    assert.equal(negotiate({ account: 'de', device: 'fr', override: 'en' }), 'fr-CA')
  })

  it("lets the owner's override beat the browser language and lose to the visitor's own choice", () => {
    assert.equal(negotiate({ override: 'en', accept: 'fr-CA,fr;q=0.9' }), 'en')
    assert.equal(negotiate({ override: 'fr-CA', accept: 'en-US' }), 'fr-CA')
    assert.equal(negotiate({ device: 'fr-CA', override: 'en', accept: 'en' }), 'fr-CA')
    assert.equal(negotiate({ explicit: 'en', device: 'fr-CA', override: 'fr-CA' }), 'en')
  })

  it('skips a source in a language without a catalog', () => {
    assert.equal(negotiate({ explicit: 'de', device: 'fr' }), 'fr-CA')
    assert.equal(negotiate({ accept: 'de, ja;q=0.9, fr;q=0.5', serverDefault: 'en' }), 'fr-CA')
    assert.equal(negotiate({ accept: 'de', domainDefault: 'xx', serverDefault: 'fr' }), 'fr-CA')
    assert.equal(negotiate({ accept: '*', serverDefault: 'xx' }), 'en')
  })

  it('reads navigator.languages in order and a garbage header as no opinion', () => {
    assert.equal(negotiate({ accept: ['de-DE', 'fr-FR', 'en-US'] }), 'fr-CA')
    assert.equal(negotiate({ accept: ['en-US', 'fr'] }), 'en')
    assert.equal(negotiate({ accept: [] }), 'en')
    assert.equal(negotiate({ accept: ';;;,,,\u0000q=' }), 'en')
  })
})

describe('languageForPerson', () => {
  it('is the account, then the domain default, then the server default, then English', () => {
    assert.equal(languageForPerson({ account: 'fr', domainDefault: 'en', serverDefault: 'en' }), 'fr-CA')
    assert.equal(languageForPerson({ account: '', domainDefault: 'fr', serverDefault: 'en' }), 'fr-CA')
    assert.equal(languageForPerson({ account: 'en', domainDefault: 'fr', serverDefault: 'fr' }), 'en')
    assert.equal(languageForPerson({ account: null, domainDefault: undefined, serverDefault: 'fr-CA' }), 'fr-CA')
    assert.equal(languageForPerson({ domainDefault: 'de', serverDefault: 'ja' }), 'en')
    assert.equal(languageForPerson({}), 'en')
  })
})

describe('displayLocaleOf', () => {
  const at = (query: string) => new Request(`https://mail.example/page${query}`)

  it('keeps the negotiated language', () => {
    assert.equal(displayLocaleOf(at(''), 'fr-CA'), 'fr-CA')
    assert.equal(displayLocaleOf(at('?lang=fr'), 'fr-CA'), 'fr-CA')
    assert.equal(displayLocaleOf(at('?lang=en-GB'), 'en'), 'en')
  })

  it('shows the pseudo-locale for ?lang=en-XA in any case', () => {
    assert.equal(displayLocaleOf(at('?lang=en-XA'), 'en'), 'en-XA')
    assert.equal(displayLocaleOf(at('?lang=EN-xa'), 'fr-CA'), 'en-XA')
  })
})
