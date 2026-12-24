import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, PrincipalId } from 'haraka/core'
import {
  type AccountLanguages,
  createLanguageOf,
  languageOfRequest,
  type LanguageSources,
  type PersonRef,
} from '../src/i18n-server.ts'

const person = (name: string, account: string | null = `acc-${name}`): PersonRef => ({
  id: `p-${name}` as PrincipalId,
  account: account as AccountId | null,
  emails: [`${name}@shop.example`],
  name,
})

const alice = person('alice')
const bob = person('bob')
const op = person('op', null)

function sources(over: Partial<LanguageSources> = {}, settings: Record<string, '' | 'en' | 'fr-CA'> = {}) {
  const written: [string, string][] = []
  const accounts: AccountLanguages = {
    read: async (account) => settings[account] ?? '',
    write: async (account, language) => void written.push([account, language]),
  }
  const people = [alice, bob, op]
  const all: LanguageSources = {
    serverDefault: () => 'en',
    principal: async (id) => people.find((p) => p.id === id) ?? null,
    principalOfAccount: async (account) => people.find((p) => p.account === account) ?? null,
    accounts: () => accounts,
    ...over,
  }
  return { of: createLanguageOf(all), written }
}

const request = (path: string, acceptLanguage?: string) =>
  new Request(`https://mail.example${path}`, acceptLanguage ? { headers: { 'accept-language': acceptLanguage } } : {})

describe('the language of a person', () => {
  it('is their setting, else their domain’s, else the server’s, else English', async () => {
    const domains: Record<string, string> = { 'shop.example': 'fr-CA' }
    const { of } = sources({ domainDefault: async (d) => domains[d] ?? null }, { 'acc-alice': 'en' })
    assert.equal(await of.forAccount('acc-alice' as AccountId), 'en', 'the setting beats the domain')
    assert.equal(await of.forAccount('acc-bob' as AccountId), 'fr-CA', 'the domain beats the server')
    delete domains['shop.example']
    assert.equal(await of.forPrincipal(bob.id), 'en')
    const fr = sources({ serverDefault: () => 'fr-CA' })
    assert.equal(await fr.of.forPrincipal(bob.id), 'fr-CA')
    assert.equal(await fr.of.forAccount('nobody' as AccountId), 'fr-CA', 'an unknown account gets the server default')
  })

  it('reads the server default at each call, so a reload applies, and ignores one that is not a locale', async () => {
    let current = 'en'
    const { of } = sources({ serverDefault: () => current })
    assert.equal(await of.forPrincipal(bob.id), 'en')
    current = 'fr'
    assert.equal(await of.forPrincipal(bob.id), 'fr-CA')
    assert.equal(of.serverDefault(), 'fr-CA')
    current = 'de'
    assert.equal(of.serverDefault(), 'en')
  })

  it('has no setting without an account or without a JMAP service, and then uses the defaults', async () => {
    const { of } = sources({ serverDefault: () => 'fr-CA' }, { 'acc-op': 'en' })
    assert.equal(await of.forPrincipal(op.id), 'fr-CA')
    assert.equal(await of.setting(op), '')
    const none = sources({ accounts: () => undefined, serverDefault: () => 'fr-CA' })
    assert.equal(await none.of.forPrincipal(alice.id), 'fr-CA')
  })

  it('saves into the account, and says why it cannot', async () => {
    const { of, written } = sources()
    assert.equal(await of.save(alice, 'fr-CA'), 'saved')
    assert.equal(await of.save(alice, ''), 'saved')
    assert.deepEqual(written, [
      ['acc-alice', 'fr-CA'],
      ['acc-alice', ''],
    ])
    assert.equal(await of.save(op, 'fr-CA'), 'no-account')
    assert.equal(await sources({ accounts: () => undefined }).of.save(alice, 'en'), 'no-webmail')
    assert.deepEqual(written.length, 2)
  })
})

describe('the language of a public page', () => {
  const of = (request: Request, serverDefault = 'en', options = {}) =>
    languageOfRequest(request, serverDefault, options)

  it('follows ?lang=, the owner’s override, Accept-Language, the domain, the server, English', () => {
    const lang = (r: Request, options = {}, server = 'en') => of(r, server, options).locale
    assert.equal(lang(request('/x?lang=fr', 'en'), { override: 'en' }), 'fr-CA')
    assert.equal(lang(request('/x', 'en'), { override: 'fr-CA' }), 'fr-CA')
    assert.equal(lang(request('/x', 'de, fr;q=0.8')), 'fr-CA')
    assert.equal(lang(request('/x', 'de'), { domainDefault: 'fr-CA' }), 'fr-CA')
    assert.equal(lang(request('/x', 'de'), {}, 'fr-CA'), 'fr-CA')
    assert.equal(lang(request('/x', 'de')), 'en')
    assert.equal(lang(request('/x?lang=de', 'fr')), 'fr-CA', 'a language without a catalog has no opinion')
  })

  it('does not read a cookie: only the URL and Accept-Language speak for a visitor', () => {
    const r = new Request('https://mail.example/x', { headers: { cookie: 'lang=fr-CA', 'accept-language': 'en' } })
    assert.equal(of(r).locale, 'en')
  })

  it('names the language and the header it varies by', () => {
    assert.deepEqual(of(request('/x', 'fr-CA')).headers, { 'content-language': 'fr-CA', vary: 'Accept-Language' })
    assert.deepEqual(of(request('/x', 'en')).headers, { 'content-language': 'en', vary: 'Accept-Language' })
  })

  it('shares one result between headers that agree, so a cache keyed by it holds one entry per language', () => {
    const keys = ['fr', 'fr-CA,en;q=0.5', 'fr-FR, de'].map((h) => of(request('/list', h)).locale)
    assert.deepEqual(new Set(keys), new Set(['fr-CA']))
  })

  it('is wired to the service default', async () => {
    const { of: service } = sources({ serverDefault: () => 'fr-CA' })
    assert.equal(service.forRequest(request('/x')).locale, 'fr-CA')
    assert.equal(service.forRequest(request('/x'), { override: 'en' }).locale, 'en')
  })
})
