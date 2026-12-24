import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
  currentLocale,
  defineNamespace,
  escapeHtml,
  fillSlots,
  isStrict,
  loadCatalogs,
  loadedCatalog,
  markup,
  namespaces,
  placeholders,
  pluralForm,
  pseudoize,
  registerCatalog,
  setLocale,
  setStrict,
  type Translation,
} from '#i18n'

const en = {
  save: 'Save',
  greet: 'Hello, {name}',
  files: { one: '{count} file', other: '{count} files' },
  items: { one: '{count} item', many: '{count} million items', other: '{count} items' },
  accept: 'Read the {terms} first, {name}.',
  braces: 'Use { braces } and {} as text',
} as const

const fr: Translation<typeof en> = {
  save: 'Enregistrer',
  greet: 'Bonjour, {name}',
  files: { one: '{count} fichier', other: '{count} fichiers' },
  items: { one: '{count} élément', many: '{count} millions d’éléments', other: '{count} éléments' },
  accept: 'Lisez d’abord les {terms}, {name}.',
  braces: 'Utilisez { accolades } et {} comme texte',
}

const mail = defineNamespace('test-mail', en, { dynamicPrefixes: ['status.'] })
registerCatalog('test-mail', 'fr-CA', async () => ({ default: fr }))

afterEach(() => {
  setStrict(undefined)
  setLocale('en')
})

describe('t', () => {
  it('fills placeholders and formats numbers as quantities in the locale', () => {
    assert.equal(mail.in('en').t('greet', { name: 'Ann' }), 'Hello, Ann')
    assert.equal(mail.in('en').t('files', { count: 1234 }), '1,234 files')
    assert.equal(mail.in('en').t('greet', { name: '2026' }), 'Hello, 2026')
  })

  it('selects English plural forms for 0, 1 and 2', () => {
    const t = mail.in('en').t
    assert.deepEqual(
      [0, 1, 2].map((count) => t('files', { count })),
      ['0 files', '1 file', '2 files'],
    )
  })

  it('leaves braces that do not name a placeholder as text', () => {
    assert.equal(mail.in('en').t('braces'), 'Use { braces } and {} as text')
  })

  it('selects fr-CA plural forms: one covers 0, 1 and 1.5; millions use many', async () => {
    assert.deepEqual(await loadCatalogs('fr-CA', ['test-mail']), [])
    const t = mail.in('fr-CA').t
    assert.deepEqual(
      [0, 1, 1.5, 2].map((count) => t('files', { count })),
      ['0 fichier', '1 fichier', '1,5 fichier', '2 fichiers'],
    )
    assert.equal(t('items', { count: 2_000_000 }).replaceAll(/\s/g, ' '), '2 000 000 millions d’éléments')
    assert.equal(t('items', { count: 5 }), '5 éléments')
    assert.equal(mail.in('en').t('items', { count: 2_000_000 }), '2,000,000 items')
  })

  it('follows setLocale for the namespace itself', async () => {
    await loadCatalogs('fr-CA', ['test-mail'])
    assert.equal(mail.t('save'), 'Save')
    setLocale('fr-CA')
    assert.equal(currentLocale(), 'fr-CA')
    assert.equal(mail.t('save'), 'Enregistrer')
    assert.deepEqual(mail.parts('greet', { name: 'Ann' }), ['Bonjour, Ann'])
  })

  it('has typed keys and typed placeholders', () => {
    assert.throws(() => {
      // @ts-expect-error not a key of the catalog
      mail.t('nope')
    }, /no key "nope" in test-mail/)
    assert.throws(() => {
      // @ts-expect-error `name` is required
      mail.t('greet')
    }, /no value for \{name\}/)
    assert.throws(() => {
      // @ts-expect-error `count` is required by a plural message
      mail.t('files', {})
    }, /numeric count/)
    assert.throws(() => {
      // @ts-expect-error a plural count must be a number
      mail.in('en').t('files', { count: '2' })
    }, /numeric count/)
    // @ts-expect-error a message without placeholders takes no values
    assert.equal(mail.t('save', { name: 'x' }), 'Save')
    const bad: Translation<typeof en> = {
      ...fr,
      // @ts-expect-error a translation cannot turn a plural message into a string
      files: 'fichiers',
    }
    // @ts-expect-error a translation cannot leave a key out
    const missing: Translation<typeof en> = { save: 'Enregistrer' }
    assert.ok(bad && missing)
  })
})

describe('parts', () => {
  it('returns text and a slot for each placeholder without a value', () => {
    assert.deepEqual(mail.in('en').parts('accept', { name: 'Ann' }), ['Read the ', { slot: 'terms' }, ' first, Ann.'])
    assert.deepEqual(mail.in('en').parts('files', { count: 3 }), ['3 files'])
    assert.deepEqual(mail.in('en').parts('accept'), ['Read the ', { slot: 'terms' }, ' first, ', { slot: 'name' }, '.'])
  })

  it('puts elements in the slots', () => {
    const parts = mail.in('en').parts('accept', { name: 'Ann' })
    assert.deepEqual(fillSlots(parts, { terms: 42 }), ['Read the ', 42, ' first, Ann.'])
    assert.deepEqual(fillSlots(parts, {}), ['Read the ', '{terms}', ' first, Ann.'])
  })

  it('writes a message as HTML: the text escaped, the slots as given', () => {
    const parts = mail.in('en').parts('accept', { name: 'Ann <&>' })
    assert.equal(
      markup(parts, { terms: '<a href="/t">terms</a>' }),
      'Read the <a href="/t">terms</a> first, Ann &lt;&amp;&gt;.',
    )
    assert.equal(markup(parts, {}), 'Read the {terms} first, Ann &lt;&amp;&gt;.')
    assert.equal(escapeHtml(`"it's"`), '&quot;it&#39;s&quot;')
  })
})

describe('missing translations', () => {
  it('throw in strict mode and fall back to English in production', async () => {
    const lazy = defineNamespace('test-lazy', { k: 'English' })
    setStrict(true)
    assert.throws(() => lazy.in('fr-CA').t('k'), /not loaded for fr-CA/)
    setStrict(false)
    assert.equal(lazy.in('fr-CA').t('k'), 'English')
    const sparse = defineNamespace('test-sparse', { a: 'A text', b: 'B {x}' })
    registerCatalog('test-sparse', 'fr-CA', async () => ({ default: { a: 'Un texte' } }))
    assert.equal(sparse.in('fr-CA').t('a'), 'A text')
    await loadCatalogs('fr-CA', ['test-sparse'])
    assert.equal(sparse.in('fr-CA').t('a'), 'Un texte')
    assert.equal(sparse.in('fr-CA').t('b', { x: '!' }), 'B !')
    setStrict(true)
    assert.throws(() => sparse.in('fr-CA').t('b', { x: '!' }), /no key "b" in test-sparse for fr-CA/)
    setStrict(false)
    // @ts-expect-error not a key
    assert.equal(sparse.t('c'), 'c')
    // @ts-expect-error not a key
    assert.equal(sparse.in('fr-CA').t('c'), 'c')
    // @ts-expect-error `x` is required
    assert.equal(sparse.in('en').t('b'), 'B {x}')
  })

  it('does not find a key through the prototype', () => {
    setStrict(false)
    // @ts-expect-error not a key
    assert.equal(mail.in('en').t('constructor'), 'constructor')
  })

  it('is strict under node --test, unless the environment says otherwise', () => {
    const saved = process.env.HARAKA_I18N_STRICT
    const context = process.env.NODE_TEST_CONTEXT
    try {
      delete process.env.HARAKA_I18N_STRICT
      assert.equal(isStrict(), true)
      process.env.HARAKA_I18N_STRICT = '0'
      assert.equal(isStrict(), false)
      delete process.env.HARAKA_I18N_STRICT
      delete process.env.NODE_TEST_CONTEXT
      assert.equal(isStrict(), false)
      const browserLike = globalThis as { process?: unknown }
      const realProcess = browserLike.process
      browserLike.process = undefined
      try {
        assert.equal(isStrict(), false)
      } finally {
        browserLike.process = realProcess
      }
      process.env.HARAKA_I18N_STRICT = '1'
      assert.equal(isStrict(), true)
    } finally {
      if (saved === undefined) delete process.env.HARAKA_I18N_STRICT
      else process.env.HARAKA_I18N_STRICT = saved
      if (context !== undefined) process.env.NODE_TEST_CONTEXT = context
    }
  })
})

describe('registry', () => {
  it('lists namespaces with their locales and loaded catalogs', async () => {
    const info = namespaces().find((n) => n.name === 'test-mail')
    assert.deepEqual(info?.locales, ['fr-CA'])
    assert.deepEqual(info?.dynamicPrefixes, ['status.'])
    assert.equal(info?.en, en)
    await loadCatalogs('fr-CA', ['test-mail'])
    assert.equal(loadedCatalog('test-mail', 'fr-CA'), fr)
  })

  it('reports the namespaces whose catalog fails to load and renders them in English', async () => {
    defineNamespace('test-broken', { k: 'English' })
    registerCatalog('test-broken', 'fr-CA', () => Promise.reject(new Error('chunk gone')))
    defineNamespace('test-unregistered', { k: 'English' })
    setStrict(false)
    assert.deepEqual(await loadCatalogs('fr-CA', ['test-broken', 'test-mail', 'test-unregistered']), [
      'test-broken',
      'test-unregistered',
    ])
    assert.equal(loadedCatalog('test-broken', 'fr-CA'), undefined)
    assert.equal(defineNamespace('test-x', { k: 'v' }).in('fr-CA').t('k'), 'v')
  })

  it('loads English and the pseudo-locale at once', async () => {
    assert.deepEqual(await loadCatalogs('en', ['test-mail']), [])
    assert.deepEqual(await loadCatalogs('en-XA', ['test-mail']), [])
  })

  it('refuses bad names, duplicates and a second or English catalog', () => {
    for (const bad of ['', 'Mail', 'a b', 'a..b', '.a', 'a.', '1a', 'a_b'])
      assert.throws(() => defineNamespace(bad, {}), /bad namespace name/, bad)
    assert.throws(() => defineNamespace('test-mail', {}), /defined twice/)
    assert.throws(() => registerCatalog('test-mail', 'fr-CA', async () => ({ default: fr })), /already/)
    assert.throws(() => registerCatalog('test-mail', 'en', async () => ({ default: en })), /English is defined/)
    assert.throws(() => registerCatalog('test-nope', 'fr-CA', async () => ({ default: fr })), /unknown namespace/)
    assert.throws(() => loadedCatalog('test-nope', 'fr-CA'), /unknown namespace/)
  })

  it('names a plugin namespace plugin.<name>', () => {
    const plugin = defineNamespace('plugin.spf-report', { title: 'SPF report' })
    assert.equal(plugin.name, 'plugin.spf-report')
    assert.equal(plugin.in('en').t('title'), 'SPF report')
  })
})

describe('pseudo-locale', () => {
  it('accents, pads by about 30% and brackets English, leaving placeholders alone', () => {
    const text = 'Delete {name} now'
    const out = pseudoize(text)
    assert.equal(out, '[Ðéĺéţé {name} ñóŵ lor]')
    assert.ok(out.length >= text.length * 1.3)
  })

  it('renders through a namespace, selecting the English plural form', () => {
    const t = mail.in('en-XA').t
    assert.equal(t('greet', { name: 'Ann' }), '[Ĥéĺĺó, Ann lo]')
    assert.ok(t('files', { count: 1 }).startsWith('[1 ƒíĺé'))
    assert.ok(t('files', { count: 2 }).startsWith('[2 ƒíĺéš'))
    assert.deepEqual(
      mail
        .in('en-XA')
        .parts('accept', { name: 'Ann' })
        .filter((p) => typeof p !== 'string'),
      [{ slot: 'terms' }],
    )
  })

  it('pads a long message with as much filler as it needs', () => {
    const long = 'word '.repeat(100)
    const out = pseudoize(long)
    assert.ok(out.length > long.length * 1.29)
  })
})

describe('message helpers', () => {
  it('lists the placeholders of a message, count first for a plural', () => {
    assert.deepEqual(placeholders('{b} and {a} and {b}'), ['b', 'a'])
    assert.deepEqual(placeholders({ one: '{n} file for {who}', other: '{n} files', many: '{big}' }), [
      'count',
      'n',
      'who',
      'big',
    ])
    assert.deepEqual(placeholders('plain'), [])
    assert.deepEqual(placeholders('{A_b1} {x-y} {9}'), ['A_b1', '9'])
  })

  it('returns a plain message for any count', () => {
    assert.equal(pluralForm('en', 'text', undefined), 'text')
  })
})
