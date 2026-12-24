import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { currentLocale, defineNamespace, registerCatalog, setLocale, setStrict } from 'haraka/i18n'
import {
  AppLocale,
  chooseLocale,
  DEFAULT_KEY,
  DEVICE_KEY,
  type LocaleEnv,
  pageLanguage,
} from '../../src/webmail/locale.ts'

let count = 0

/** A namespace of its own for each test: a catalog loads once per process, and some tests need to see it load. */
function fixture(mode: 'ready' | 'hold' | 'broken' = 'ready') {
  const name = `test.locale-demo-${++count}`
  const demo = defineNamespace(name, { hello: 'Hello', files: { one: '{count} file', other: '{count} files' } })
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  registerCatalog(name, 'fr-CA', async () => {
    if (mode === 'broken') throw new Error('chunk is gone')
    if (mode === 'hold') await gate
    return { default: { hello: 'Bonjour', files: { one: '{count} fichier', other: '{count} fichiers' } } }
  })
  return { demo, release, names: () => [name] }
}

function env(over: Partial<LocaleEnv> & { stored?: Record<string, string> } = {}) {
  const items = new Map(Object.entries(over.stored ?? {}))
  const root = { lang: 'en', dir: '' }
  const kept: string[] = []
  const e: LocaleEnv = {
    storage: {
      getItem: (k) => items.get(k) ?? null,
      setItem: (k, v) => void items.set(k, v),
      removeItem: (k) => void items.delete(k),
    },
    search: '',
    languages: ['en-US'],
    root,
    remember: async (l) => void kept.push(l),
    ...over,
  }
  return { e, items, root, kept }
}

afterEach(() => {
  setLocale('en')
  setStrict(undefined)
})

describe('chooseLocale', () => {
  it('goes ?lang=, the setting, the device, the browser, English', () => {
    assert.equal(chooseLocale({ search: '?lang=fr', account: 'en', device: 'en', languages: ['en'] }), 'fr-CA')
    assert.equal(chooseLocale({ account: 'fr-CA', device: 'en', languages: ['en'] }), 'fr-CA')
    assert.equal(chooseLocale({ account: '', device: 'fr-CA', languages: ['en'] }), 'fr-CA')
    assert.equal(chooseLocale({ languages: ['de-DE', 'fr-FR', 'en'] }), 'fr-CA')
    assert.equal(chooseLocale({ languages: ['de'] }), 'en')
    assert.equal(chooseLocale({}), 'en')
  })

  it('uses the default of the person’s domain, else the server’s, only when no browser language has a catalog', () => {
    assert.equal(chooseLocale({ languages: ['de-DE'], defaultLanguage: 'fr-CA' }), 'fr-CA')
    assert.equal(chooseLocale({ languages: [], defaultLanguage: 'fr-CA' }), 'fr-CA')
    assert.equal(chooseLocale({ languages: ['en-US'], defaultLanguage: 'fr-CA' }), 'en')
    assert.equal(chooseLocale({ languages: ['de', 'es', 'fr-FR'], defaultLanguage: 'en' }), 'fr-CA')
    assert.equal(chooseLocale({ languages: ['de'], defaultLanguage: 'de' }), 'en', 'no catalog: not a default')
    assert.equal(chooseLocale({ languages: ['de'], defaultLanguage: '' }), 'en')
    assert.equal(chooseLocale({ languages: ['de'] }), 'en')
  })

  it('puts the person’s choices and the page’s language above the default', () => {
    assert.equal(chooseLocale({ account: 'en', languages: ['de'], defaultLanguage: 'fr-CA' }), 'en')
    assert.equal(chooseLocale({ device: 'en', languages: ['de'], defaultLanguage: 'fr-CA' }), 'en')
    assert.equal(chooseLocale({ page: 'en', languages: ['de'], defaultLanguage: 'fr-CA' }), 'en')
    assert.equal(chooseLocale({ search: '?lang=en', languages: ['de'], defaultLanguage: 'fr-CA' }), 'en')
  })

  it('puts the language the server chose for the page below the visitor’s own choices and above the browser’s', () => {
    assert.equal(chooseLocale({ page: 'fr-CA', languages: ['en-US'] }), 'fr-CA')
    assert.equal(chooseLocale({ page: 'en', languages: ['fr-CA'] }), 'en')
    assert.equal(chooseLocale({ page: 'fr-CA', device: 'en' }), 'en')
    assert.equal(chooseLocale({ page: 'fr-CA', search: '?lang=en' }), 'en')
    assert.equal(chooseLocale({ page: 'de', languages: ['fr'] }), 'fr-CA')
  })

  it('takes the pseudo-locale only from ?lang=', () => {
    assert.equal(chooseLocale({ search: '?x=1&lang=en-XA' }), 'en-XA')
    assert.equal(chooseLocale({ search: '?lang=EN-xa', account: 'fr-CA' }), 'en-XA')
    assert.equal(chooseLocale({ account: 'en-XA', device: 'en-XA', languages: ['en-XA'] }), 'en')
  })
})

describe('AppLocale', () => {
  it('starts in the language of the device and the browser, with the catalogs loaded and <html> set', async () => {
    const { demo, names } = fixture()
    const { e, root } = env({ languages: ['fr-CA'], names })
    assert.equal(await new AppLocale(e).start(), 'fr-CA')
    assert.deepEqual([root.lang, root.dir], ['fr-CA', 'ltr'])
    assert.equal(currentLocale(), 'fr-CA')
    assert.equal(demo.t('hello'), 'Bonjour')
    assert.equal(demo.t('files', { count: 2 }), '2 fichiers')
  })

  it('shows nothing in a language before its catalogs are loaded', async () => {
    const { demo, names, release } = fixture('hold')
    const { e, root } = env({ stored: { [DEVICE_KEY]: 'fr-CA' }, names })
    const app = new AppLocale(e)
    const started = app.start()
    await new Promise((r) => setImmediate(r))
    assert.equal(app.locale, 'en', 'still English while the chunk is on the way')
    assert.equal(root.lang, 'en')
    assert.equal(currentLocale(), 'en')
    release()
    assert.equal(await started, 'fr-CA')
    assert.equal(demo.t('hello'), 'Bonjour')
  })

  it('follows a change of the setting without a reload, and the device keeps it', async () => {
    const { demo, names } = fixture()
    const { e, items, root, kept } = env({ names })
    const app = new AppLocale(e)
    await app.start()
    assert.equal(demo.t('hello'), 'Hello')
    await app.setAccount('fr-CA')
    assert.deepEqual([app.locale, root.lang, items.get(DEVICE_KEY)], ['fr-CA', 'fr-CA', 'fr-CA'])
    assert.equal(demo.t('hello'), 'Bonjour')
    await app.setAccount('en')
    assert.deepEqual([app.locale, root.lang, items.get(DEVICE_KEY)], ['en', 'en', 'en'])
    assert.deepEqual(kept, ['en', 'fr-CA', 'en'])
  })

  it('goes back to the browser’s language when the setting is automatic, and forgets the device’s', async () => {
    const { names } = fixture()
    const { e, items } = env({ languages: ['fr-CA'], stored: { [DEVICE_KEY]: 'en' }, names })
    const app = new AppLocale(e)
    assert.equal(await app.start(), 'en')
    assert.equal(await app.setAccount(''), 'fr-CA')
    assert.equal(items.has(DEVICE_KEY), false)
  })

  it('lets ?lang= win without remembering it, for the device or the service worker', async () => {
    const { demo, names } = fixture()
    const { e, items, kept } = env({ search: '?lang=en-XA', names })
    const app = new AppLocale(e)
    assert.equal(await app.start(), 'en-XA')
    assert.equal(demo.t('hello'), demo.in('en-XA').t('hello'))
    assert.notEqual(demo.t('hello'), 'Hello')
    await app.setAccount('fr-CA')
    assert.equal(app.locale, 'en-XA')
    assert.equal(items.get(DEVICE_KEY), 'fr-CA')
    assert.deepEqual(kept, ['en', 'fr-CA'])
  })

  it('applies the latest of two quick changes', async () => {
    const { names, release } = fixture('hold')
    const { e } = env({ names })
    const app = new AppLocale(e)
    const start = app.start()
    const first = app.setAccount('fr-CA')
    const second = app.setAccount('en')
    release()
    await Promise.all([start, first, second])
    assert.equal(app.locale, 'en')
    assert.equal(currentLocale(), 'en')
  })

  it('shows English for a catalog that fails to load and keeps going', async () => {
    const { demo, names } = fixture('broken')
    setStrict(false)
    const { e, root } = env({ languages: ['fr-CA'], names })
    assert.equal(await new AppLocale(e).start(), 'fr-CA')
    assert.equal(root.lang, 'fr-CA')
    assert.equal(demo.t('hello'), 'Hello')
  })

  it('loads every registered namespace when it is not told which, and works without a service worker', async () => {
    const { demo } = fixture()
    const { e } = env({ languages: ['fr-CA'], remember: undefined })
    assert.equal(await new AppLocale(e).start(), 'fr-CA')
    assert.equal(demo.t('hello'), 'Bonjour')
  })

  it('takes the default of the session when the browser has no language with a catalog, and remembers it for the next start', async () => {
    const { demo, names } = fixture()
    const { e, items, kept } = env({ languages: ['de-DE'], names })
    const app = new AppLocale(e)
    assert.equal(await app.start(), 'en', 'before the session names a default')
    assert.equal(await app.setAccount('', 'fr-CA'), 'fr-CA')
    assert.equal(demo.t('hello'), 'Bonjour')
    assert.equal(items.get(DEFAULT_KEY), 'fr-CA')
    assert.equal(kept.at(-1), 'fr-CA', 'the service worker writes in it')
    // the next start paints it at once, with no session yet
    const next = new AppLocale(env({ languages: ['de-DE'], names, stored: { [DEFAULT_KEY]: 'fr-CA' } }).e)
    assert.equal(await next.start(), 'fr-CA')
  })

  it('keeps the default when only the setting changes, replaces it when the session names another, and drops it when it names none', async () => {
    const { names } = fixture()
    const { e, items } = env({ languages: ['de'], names })
    const app = new AppLocale(e)
    await app.setAccount('', 'fr-CA')
    assert.equal(await app.setAccount(''), 'fr-CA')
    assert.equal(await app.setAccount('en'), 'en')
    assert.equal(await app.setAccount('', 'en'), 'en')
    assert.equal(items.get(DEFAULT_KEY), 'en')
    assert.equal(await app.setAccount('', ''), 'en')
    assert.equal(items.has(DEFAULT_KEY), false)
  })

  it('lets a browser that says English keep English under a French default', async () => {
    const { names } = fixture()
    const { e } = env({ languages: ['en-US'], names, stored: { [DEFAULT_KEY]: 'fr-CA' } })
    assert.equal(await new AppLocale(e).start(), 'en')
  })

  it('tells subscribers when the language changes', async () => {
    const { names } = fixture()
    const { e } = env({ names })
    const app = new AppLocale(e)
    const seen: string[] = []
    app.store.subscribe(() => seen.push(app.locale))
    await app.setAccount('fr-CA')
    await app.setAccount('en')
    assert.deepEqual(seen, ['fr-CA', 'en'])
  })
})

describe('pageLanguage', () => {
  const root = (lang?: string) => ({ dataset: { lang } })
  it('reads window.__LANG__, else data-lang of <html>, and only a language with a catalog', () => {
    assert.equal(pageLanguage({ __LANG__: 'fr-CA' }, root('en')), 'fr-CA')
    assert.equal(pageLanguage({}, root('fr')), 'fr')
    assert.equal(pageLanguage({}, root()), null)
    assert.equal(pageLanguage({}, root('')), null)
    assert.equal(pageLanguage({ __LANG__: 'de' }, root()), null)
    assert.equal(pageLanguage({ __LANG__: 7 }, root('en')), 'en')
  })

  it('starts the page in the language the server chose, over the browser’s', async () => {
    const { names } = fixture()
    const { e, root: html } = env({ page: 'fr-CA', languages: ['en-US'], names })
    assert.equal(await new AppLocale(e).start(), 'fr-CA')
    assert.equal(html.lang, 'fr-CA')
  })
})
