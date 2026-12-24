import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { setLocale } from 'haraka/i18n'
import {
  AppLocale,
  chooseLocale,
  DEFAULT_KEY,
  DEVICE_KEY,
  DEVICE_OWNS_KEY,
  type LocaleEnv,
} from '../../src/webmail/locale.ts'

afterEach(() => setLocale('en'))

describe('the language of the admin UI', () => {
  it('goes ?lang=, the setting, the device, the browser, then the default the server reports, then English', () => {
    assert.equal(chooseLocale({ search: '?lang=en-XA', account: 'fr-CA', defaultLanguage: 'fr-CA' }), 'en-XA')
    assert.equal(chooseLocale({ account: 'en', device: 'fr-CA', languages: ['fr'], defaultLanguage: 'fr-CA' }), 'en')
    assert.equal(chooseLocale({ account: '', device: 'en', languages: ['fr'], defaultLanguage: 'fr-CA' }), 'en')
    assert.equal(chooseLocale({ device: '', languages: ['en-US'], defaultLanguage: 'fr-CA' }), 'en')
    assert.equal(chooseLocale({ languages: ['de'], defaultLanguage: 'fr-CA' }), 'fr-CA')
    assert.equal(chooseLocale({ languages: [], defaultLanguage: 'de' }), 'en')
    assert.equal(chooseLocale({ languages: [] }), 'en')
  })
})

function holder(languages: string[] = ['de'], stored: Record<string, string> = {}) {
  const items = new Map(Object.entries(stored))
  const env: LocaleEnv = {
    storage: {
      getItem: (k) => items.get(k) ?? null,
      setItem: (k, v) => void items.set(k, v),
      removeItem: (k) => void items.delete(k),
    },
    search: '',
    languages,
    root: { lang: 'en', dir: '' },
    names: () => [],
  }
  return { locale: new AppLocale(env), items, root: env.root }
}

describe('AppLocale for a person who signs in and out', () => {
  it('follows the default the server reports when the person and the browser name none, and remembers it on the device', async () => {
    const { locale, root, items } = holder()
    assert.equal(await locale.start(), 'en')
    assert.equal(await locale.setPerson('', 'fr-CA'), 'fr-CA')
    assert.equal(root.lang, 'fr-CA')
    assert.equal(items.get(DEFAULT_KEY), 'fr-CA')
    assert.equal(await locale.setPerson(null), 'fr-CA')
    assert.equal(await locale.setPerson(null, 'en'), 'en')
    assert.equal(root.lang, 'en')
  })

  it('mirrors an account setting on the device, and leaves the device alone when the sign-in has no account', async () => {
    const { locale, items } = holder(['en'])
    await locale.setPerson('fr-CA', 'fr-CA')
    assert.equal(items.get(DEVICE_KEY), 'fr-CA')
    await locale.setPerson(null)
    assert.equal(items.get(DEVICE_KEY), 'fr-CA')
    assert.equal(locale.locale, 'fr-CA')
    await locale.setPerson('', 'en')
    assert.equal(items.has(DEVICE_KEY), false)
    assert.equal(locale.locale, 'en')
  })

  it('says the device owns the choice from setDevice until an account setting replaces it', async () => {
    const { locale, items } = holder(['en'])
    assert.equal(locale.deviceOwns, false)
    await locale.setDevice('fr-CA')
    assert.equal(locale.deviceOwns, true)
    assert.equal(items.get(DEVICE_OWNS_KEY), '1')
    await locale.setPerson(null)
    assert.equal(locale.deviceOwns, true)
    await locale.setPerson('en')
    assert.equal(locale.deviceOwns, false)
  })

  it('keeps a device choice, reads it back and clears it', async () => {
    const { locale, items } = holder(['en'])
    assert.equal(locale.device, '')
    assert.equal(await locale.setDevice('fr-CA'), 'fr-CA')
    assert.equal(locale.device, 'fr-CA')
    assert.equal(items.get(DEVICE_KEY), 'fr-CA')
    assert.equal(await locale.setDevice(''), 'en')
    assert.equal(locale.device, '')
  })
})
