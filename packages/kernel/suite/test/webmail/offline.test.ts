import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cacheRule } from '../../src/webmail/offline.ts'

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
