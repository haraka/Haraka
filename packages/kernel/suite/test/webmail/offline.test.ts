import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cacheRule, catalogChunks, prefetchCatalogs } from '../../src/webmail/offline.ts'

test('cacheRule: the service worker keeps the app shell and hashed assets, nothing else in its scope', () => {
  assert.equal(cacheRule('/webmail/', '/webmail/assets/app-ABC.js'), 'asset')
  for (const shell of ['/webmail/', '/webmail/config.json', '/webmail/manifest.webmanifest', '/webmail/icon.svg'])
    assert.equal(cacheRule('/webmail/', shell), 'shell', shell)
  // served at the root, the scope covers JMAP and sign-in: private, never kept
  for (const p of [
    '/jmap/download/a/b/x.eml',
    '/jmap/download/a/Fb1/report.pdf',
    '/jmap/upload/a/',
    '/dav/files/alice/report.pdf',
    '/auth/session',
    '/.well-known/jmap',
    '/jmap/eventsource',
    '/smime-roots.pem',
  ])
    assert.equal(cacheRule('/', p), null, p)
  assert.equal(cacheRule('/webmail/', '/other/'), null)
})

test('a language chunk is cached first and by name, in any scope: a start offline finds it', () => {
  assert.equal(cacheRule('/webmail/', '/webmail/assets/core.fr-CA-ABCD1234.js'), 'asset')
  assert.equal(cacheRule('/', '/assets/core.fr-CA-ABCD1234.js'), 'asset')
  assert.equal(cacheRule('/mail/', '/webmail/assets/core.fr-CA-ABCD1234.js'), null)
})

const OUTPUTS = [
  'assets/app-AAAAAAAA.js',
  'assets/app-AAAAAAAA.css',
  'assets/core.fr-CA-BBBBBBBB.js',
  'assets/core.fr-CA-BBBBBBBB.js.map',
  'assets/mail.fr-CA-CCCCCCCC.js',
  'assets/smime-DDDDDDDD.js',
  'assets/book-EEEEEEEE.js',
]

test('catalogChunks finds the French chunks of a build and nothing else', () => {
  assert.deepEqual(catalogChunks(OUTPUTS), {
    'fr-CA': ['assets/core.fr-CA-BBBBBBBB.js', 'assets/mail.fr-CA-CCCCCCCC.js'],
  })
  assert.deepEqual(catalogChunks(['assets/app-AAAAAAAA.js']), {})
})

test('the French chunks are prefetched when the language is French, and nothing for English', async () => {
  const cache = new Map<string, true>()
  const store = {
    addAll: async (urls: string[]) => {
      for (const u of urls) cache.set(u, true)
    },
  }
  const chunks = catalogChunks(OUTPUTS)
  await prefetchCatalogs(store, 'en', chunks)
  assert.deepEqual([...cache.keys()], [])
  await prefetchCatalogs(store, 'fr-CA', chunks)
  assert.deepEqual([...cache.keys()], ['./assets/core.fr-CA-BBBBBBBB.js', './assets/mail.fr-CA-CCCCCCCC.js'])
  await prefetchCatalogs(store, 'fr-CA', {})
})
