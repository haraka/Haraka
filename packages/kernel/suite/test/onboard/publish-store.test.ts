import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { sealKey } from '#auth'
import {
  credentialSummary,
  defaultProviders,
  parseCredentials,
  PublishError,
  PublishStore,
  route53Policy,
} from '../../src/onboard/index.ts'

const code = (c: string) => (e: unknown) => e instanceof PublishError && e.code === c

test('credentials are validated field by field before anything uses them', () => {
  assert.deepEqual(parseCredentials({ provider: 'route53', mode: 'role', hostedZoneId: 'Z123' }), {
    provider: 'route53',
    mode: 'role',
    hostedZoneId: 'Z123',
  })
  assert.deepEqual(parseCredentials({ provider: 'route53', mode: 'role', hostedZoneId: '' }), {
    provider: 'route53',
    mode: 'role',
  })
  for (const bad of [
    { provider: 'gandi' },
    { provider: 'route53', mode: 'magic' },
    { provider: 'route53', mode: 'role', hostedZoneId: 'not a zone' },
    { provider: 'route53', mode: 'keys', accessKeyId: 'akia lower', secretAccessKey: 'x'.repeat(40) },
    { provider: 'cloudflare', token: 'short' },
    { provider: 'cloudflare', token: 42 },
  ])
    assert.throws(() => parseCredentials(bad), code('invalid-request'), JSON.stringify(bad))
  assert.deepEqual(credentialSummary({ provider: 'route53', mode: 'role' }), { provider: 'route53', mode: 'role' })
  assert.deepEqual(credentialSummary({ provider: 'cloudflare', token: 'abcdefghijklmnopqrstuvwxyz' }), {
    provider: 'cloudflare',
    token: '…wxyz',
  })
  assert.match(route53Policy('Z123'), /hostedzone\/Z123/)
  for (const c of [
    { provider: 'cloudflare', token: 'abcdefghijklmnopqrstuvwxyz' },
    { provider: 'route53', mode: 'role' },
  ] as const) {
    const p = defaultProviders(c)
    assert.equal(typeof p.list, 'function')
    p.close()
  }
})

test('the store: no secret key, no stored credentials; another key cannot open them', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-publish-store-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const creds = { provider: 'cloudflare', token: 'abcdefghijklmnopqrstuvwxyz' } as const
  await assert.rejects(new PublishStore(dir, null).saveCredentials(null, creds, 0), code('secret-key-required'))
  const store = new PublishStore(path.join(dir, 'dns'), sealKey('one'))
  assert.equal(await store.credentials('t1', 'cloudflare'), null)
  await store.saveCredentials('t1', creds, 0)
  assert.deepEqual(await store.credentials('t1', 'cloudflare'), creds)
  assert.equal(await store.credentials(null, 'cloudflare'), null)
  assert.equal(fs.statSync(path.join(dir, 'dns')).mode & 0o777, 0o700)
  await assert.rejects(
    new PublishStore(path.join(dir, 'dns'), sealKey('two')).credentials('t1', 'cloudflare'),
    code('secret-key-required'),
  )
  await store.removeCredentials('t1', 'cloudflare')
  await store.removeCredentials('t9', 'route53')
  assert.equal(await store.summary('t1', 'cloudflare'), null)
  fs.writeFileSync(path.join(dir, 'file'), '')
  await assert.rejects(new PublishStore(path.join(dir, 'file'), null).owned('x.test'), /ENOTDIR/)
})

test('the blocklist state is kept in blocklists.json beside the DNS reports', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-publish-store-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = new PublishStore(dir, null)
  assert.equal(await store.blocklists(), null)
  const state = {
    results: [
      {
        address: '8.8.8.8',
        list: 'zen.spamhaus.org',
        checkedAt: 1,
        listed: true,
        answers: ['127.0.0.2'],
        meanings: [],
        listedSince: 1,
        unchecked: null,
      },
    ],
    mutes: [{ address: '8.8.8.8', list: 'zen.spamhaus.org', until: 2 }],
    told: ['8.8.8.8 zen.spamhaus.org'],
  }
  await store.saveBlocklists(state)
  assert.deepEqual(await new PublishStore(dir, null).blocklists(), state)
  assert.equal((fs.statSync(path.join(dir, 'blocklists.json')).mode & 0o777).toString(8), '600')
})
