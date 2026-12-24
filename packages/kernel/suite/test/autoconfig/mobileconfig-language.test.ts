import assert from 'node:assert/strict'
import { test } from 'node:test'
import plist from 'plist'
import {
  autoconfigMounts,
  type ClientSettings,
  davSettings,
  loadProfileText,
  mobileconfig,
} from '../../src/autoconfig/index.ts'
import { createLanguageOf } from '../../src/i18n-server.ts'

const settings: ClientSettings = {
  host: 'mx.example.org',
  name: 'Ex & Co',
  httpsPort: 443,
  imap: { host: 'mx.example.org', port: 993, tls: 'implicit' },
  pop3: null,
  submission: [{ host: 'mx.example.org', port: 587, tls: 'starttls' }],
  jmap: null,
  dav: davSettings('https://dav.example.org:8443/dav/'),
  mtaSts: { mode: 'testing', maxAge: 86_400, mx: ['mx.example.org'] },
}

type Profile = { PayloadContent: Record<string, unknown>[] }
const parse = (xml: string | null) => plist.parse(xml as string) as unknown as Profile

test('the Apple profile names its calendar and contact accounts in the language of the download', async () => {
  const english = parse(mobileconfig(settings, 'a@example.org')).PayloadContent
  assert.deepEqual(
    [english[1]?.PayloadDisplayName, english[2]?.CardDAVAccountDescription],
    ['Ex & Co calendars', 'Ex & Co contacts'],
  )
  await loadProfileText('fr-CA')
  const french = parse(mobileconfig(settings, 'a@example.org', 'fr-CA')).PayloadContent
  assert.deepEqual(
    [french[1]?.PayloadDisplayName, french[1]?.CalDAVAccountDescription, french[2]?.PayloadDisplayName],
    ['Ex & Co (calendriers)', 'Ex & Co (calendriers)', 'Ex & Co (contacts)'],
  )
})

test('the mail account and every identifier stay as they are in French', async () => {
  await loadProfileText('fr-CA')
  const [en, fr] = [mobileconfig(settings, 'a@example.org'), mobileconfig(settings, 'a@example.org', 'fr-CA')].map(
    parse,
  )
  const ids = (p: Profile | undefined) => p?.PayloadContent.map((c) => [c.PayloadIdentifier, c.PayloadUUID])
  assert.deepEqual(ids(fr), ids(en))
  assert.deepEqual(fr?.PayloadContent[0], en?.PayloadContent[0])
})

test('the download is in the language of its request, and says so', async () => {
  let serverDefault = 'en'
  const languageOf = createLanguageOf({
    serverDefault: () => serverDefault,
    principal: async () => null,
    principalOfAccount: async () => null,
    accounts: () => undefined,
  })
  const apple = autoconfigMounts(() => settings, { language: () => languageOf }).find(
    (m) => m.prefix === '/mobileconfig',
  )
  const get = async (headers: Record<string, string>, query = '') => {
    const res = await apple?.handle(
      new Request(`http://x.test/mobileconfig?email=a@example.org${query}`, { headers }),
      undefined,
    )
    return { res, names: parse((await res?.text()) ?? null).PayloadContent.map((c) => c.PayloadDisplayName) }
  }
  const french = await get({ 'accept-language': 'fr-CA,fr;q=0.9' })
  assert.deepEqual(french.names.slice(1), ['Ex & Co (calendriers)', 'Ex & Co (contacts)'])
  assert.equal(french.res?.headers.get('content-language'), 'fr-CA')
  assert.equal(french.res?.headers.get('vary'), 'Accept-Language')
  assert.deepEqual((await get({ 'accept-language': 'de' })).names.slice(1), ['Ex & Co calendars', 'Ex & Co contacts'])
  assert.deepEqual((await get({ 'accept-language': 'fr' }, '&lang=en')).names.slice(1), [
    'Ex & Co calendars',
    'Ex & Co contacts',
  ])
  serverDefault = 'fr-CA'
  assert.deepEqual((await get({})).names.slice(1), ['Ex & Co (calendriers)', 'Ex & Co (contacts)'])
  const plain = autoconfigMounts(() => settings).find((m) => m.prefix === '/mobileconfig')
  const res = await plain?.handle(
    new Request('http://x.test/mobileconfig?email=a@example.org', { headers: { 'accept-language': 'fr' } }),
    undefined,
  )
  assert.deepEqual(
    parse((await res?.text()) ?? null)
      .PayloadContent.map((c) => c.PayloadDisplayName)
      .slice(1),
    ['Ex & Co (calendriers)', 'Ex & Co (contacts)'],
  )
})
