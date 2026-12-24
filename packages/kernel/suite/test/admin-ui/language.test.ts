import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, afterEach, before, describe, test } from 'node:test'
import { setLocale } from 'haraka/i18n'
import { AdminSession } from '../../src/admin-ui/session.ts'
import { AppLocale, DEVICE_KEY } from '../../src/webmail/locale.ts'
import '../../ui/admin-ui/catalogs.ts'
import { cookieFetch } from './support/http.ts'
import { OPERATOR, type Suite, startSuite } from './support/server.ts'

// The language of a signed-in admin, against the real server: `/me` reports it, `PUT /me/language` keeps it in the
// mailbox account, and a sign-in without an account keeps the choice on the device.
let suite: Suite
/** The same server without the JMAP service: no account can keep its language. */
let plain: Suite
let assets: string

before(async () => {
  assets = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-ui-language-'))
  fs.writeFileSync(path.join(assets, 'index.html'), '<!doctype html><title>t</title>')
  suite = await startSuite({ assets, jmap: true })
  plain = await startSuite({ assets })
})
after(async () => {
  await suite?.close()
  await plain?.close()
  fs.rmSync(assets, { recursive: true, force: true })
})
afterEach(() => setLocale('en'))

const configOf = (s: Suite) => ({ authUrl: `${s.url}/auth`, apiUrl: `${s.url}/api/v1` })
const config = () => configOf(suite)

/** A device: its own storage and browser languages, the app's namespaces, and the page it writes `lang` on. */
function device(languages: string[] = ['en-US'], stored: Record<string, string> | Map<string, string> = {}) {
  const items = stored instanceof Map ? stored : new Map(Object.entries(stored))
  const root = { lang: 'en', dir: '' }
  const locale = new AppLocale({
    storage: {
      getItem: (k) => items.get(k) ?? null,
      setItem: (k, v) => void items.set(k, v),
      removeItem: (k) => void items.delete(k),
    },
    search: '',
    languages,
    root,
  })
  return { locale, items, root }
}

async function startedOn(languages?: string[], stored?: Record<string, string>) {
  const d = device(languages, stored)
  await d.locale.start()
  return { ...d, session: new AdminSession(config(), cookieFetch(suite.url), d.locale) }
}

const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

async function mailboxUser(on: Suite = suite): Promise<{ name: string; password: string }> {
  const op = new AdminSession(configOf(on), cookieFetch(on.url))
  await op.signIn(OPERATOR.username, OPERATOR.password)
  const name = `${unique('lang')}@admin.test`
  const password = 'user-password-1'
  await op.directory.createPrincipal({ name, emails: [name], password })
  return { name, password }
}

describe('a person with a mailbox account', () => {
  test('keeps the language in the account: a second device signs in and finds it, before the app renders', async () => {
    const { name, password } = await mailboxUser()
    const first = await startedOn()
    await first.session.signIn(name, password)
    assert.deepEqual(first.session.state.language, { setting: '', effective: 'en', mailbox: true })
    assert.equal(first.locale.locale, 'en')
    await first.session.setLanguage('fr-CA')
    assert.equal(first.locale.locale, 'fr-CA')
    assert.equal(first.root.lang, 'fr-CA')
    assert.equal(first.items.get(DEVICE_KEY), 'fr-CA')
    assert.equal(first.session.languageChoice, 'fr-CA')

    const second = await startedOn()
    assert.equal(second.locale.locale, 'en')
    let shownAt: string | undefined
    second.session.store.subscribe(() => {
      if (second.session.state.status === 'ready') shownAt ??= second.locale.locale
    })
    await second.session.signIn(name, password)
    assert.equal(shownAt, 'fr-CA')
    assert.equal(second.items.get(DEVICE_KEY), 'fr-CA')
    assert.equal(second.session.state.error, null)
  })

  test('an automatic setting follows the browser, then the default the server reports', async () => {
    const { name, password } = await mailboxUser()
    const french = await startedOn(['fr-FR', 'en'])
    await french.session.signIn(name, password)
    assert.equal(french.locale.locale, 'fr-CA')
    const english = await startedOn(['en-GB'])
    await english.session.signIn(name, password)
    assert.equal(english.locale.locale, 'en')
  })

  test('signing out goes back to what the device and the browser say', async () => {
    const { name, password } = await mailboxUser()
    const d = await startedOn()
    await d.session.signIn(name, password)
    await d.session.setLanguage('fr-CA')
    await d.session.setLanguage('en')
    assert.equal(d.locale.locale, 'en')
    assert.equal(d.items.get(DEVICE_KEY), 'en')
    await d.session.setLanguage('')
    assert.equal(d.items.has(DEVICE_KEY), false)
    await d.session.signOut()
    assert.equal(d.session.state.language, null)
    assert.equal(d.locale.locale, 'en')
  })
})

describe('a person with a mailbox account on a server that cannot keep the language', () => {
  test('the choice stays on the device, also after a reload', async () => {
    const { name, password } = await mailboxUser(plain)
    const storage = new Map<string, string>()
    const first = device(['en-US'], storage)
    await first.locale.start()
    const session = new AdminSession(configOf(plain), cookieFetch(plain.url), first.locale)
    await session.signIn(name, password)
    assert.equal(session.state.language?.mailbox, true)
    await session.setLanguage('fr-CA')
    assert.equal(session.state.language?.mailbox, false)
    assert.equal(session.languageChoice, 'fr-CA')
    assert.equal(first.locale.locale, 'fr-CA')

    const reloaded = device(['en-US'], storage)
    await reloaded.locale.start()
    assert.equal(reloaded.locale.locale, 'fr-CA')
    const again = new AdminSession(configOf(plain), cookieFetch(plain.url), reloaded.locale)
    await again.signIn(name, password)
    assert.equal(again.state.language?.mailbox, false)
    assert.equal(again.languageChoice, 'fr-CA')
    assert.equal(reloaded.locale.locale, 'fr-CA')
    assert.equal(storage.get(DEVICE_KEY), 'fr-CA')

    await again.setLanguage('')
    assert.equal(again.languageChoice, '')
    assert.equal(reloaded.locale.locale, 'en')
    const last = device(['en-US'], storage)
    await new AdminSession(configOf(plain), cookieFetch(plain.url), last.locale).signIn(name, password)
    assert.equal(last.locale.locale, 'en')
  })
})

describe('a sign-in without a mailbox account', () => {
  /** What the server answers such a person: `/me` has no account, and the language route says so with a 409. */
  const withoutAccount = async (input: string, init?: RequestInit): Promise<Response> => {
    const path = new URL(input, 'http://x.test').pathname
    if (path === '/auth/session')
      return Response.json({ principal: 'p1', account: null, username: 'ldap', tenant: null, csrfToken: 'c' })
    if (path === '/api/v1/me')
      return Response.json({
        id: 'p1',
        kind: 'individual',
        name: 'ldap',
        tenant: null,
        account: null,
        emails: [],
        disabled: false,
        language: '',
        effectiveLanguage: 'en',
      })
    if (path === '/api/v1/me/language' && init?.method === 'PUT')
      return Response.json(
        { type: 'no-mailbox-account', detail: 'no account' },
        { status: 409, headers: { 'content-type': 'application/problem+json' } },
      )
    return new Response(null, { status: 404 })
  }

  test('keeps the choice on this device, and the empty account setting never overwrites it', async () => {
    const d = device(['en-US'])
    await d.locale.start()
    const session = new AdminSession(config(), withoutAccount, d.locale)
    await session.boot()
    assert.equal(session.state.status, 'ready')
    assert.equal(session.state.language?.mailbox, false)
    await session.setLanguage('fr-CA')
    assert.equal(d.locale.locale, 'fr-CA')
    assert.equal(d.items.get(DEVICE_KEY), 'fr-CA')
    assert.equal(session.languageChoice, 'fr-CA')

    const next = device(['en-US'], { [DEVICE_KEY]: 'fr-CA' })
    await next.locale.start()
    const again = new AdminSession(config(), withoutAccount, next.locale)
    await again.boot()
    assert.equal(next.locale.locale, 'fr-CA')
    assert.equal(next.items.get(DEVICE_KEY), 'fr-CA')
    await again.setLanguage('')
    assert.equal(next.items.has(DEVICE_KEY), false)
    assert.equal(next.locale.locale, 'en')
  })

  test('another failure of the language route reaches the caller', async () => {
    const d = device()
    const session = new AdminSession(
      config(),
      async (input, init) =>
        init?.method === 'PUT' ? new Response(null, { status: 500 }) : withoutAccount(input, init),
      d.locale,
    )
    await session.boot()
    await assert.rejects(session.setLanguage('fr-CA'), { status: 500 })
    assert.equal(d.items.has(DEVICE_KEY), false)
  })
})
