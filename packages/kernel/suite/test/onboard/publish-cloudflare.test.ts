import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { closedPort } from '@haraka/testing'
import {
  type FakeCfZone,
  type FakeCloudflare,
  startFakeCloudflare,
} from '../../../../../conformance/admin/dns/cloudflare.ts'
import { cloudflareProvider, PublishError } from '../../src/onboard/index.ts'

const TOKEN = 'cf-token-0123456789abcdefghij'
let fake: FakeCloudflare
let zone: FakeCfZone

before(async () => {
  zone = {
    id: 'cfz1',
    name: 'example.com',
    records: [
      { id: 'r1', type: 'MX', name: 'example.com', content: 'mx.elsewhere.net', ttl: 1, priority: 5 },
      { id: 'r2', type: 'TXT', name: 'example.com', content: '"v=spf1 -all"', ttl: 300 },
      { id: 'r3', type: 'TXT', name: 'example.com', content: 'site-verification=1', ttl: 300 },
      { id: 'r4', type: 'A', name: 'mail.example.com', content: '192.0.2.1', ttl: 300, proxied: true },
      {
        id: 'r5',
        type: 'SRV',
        name: '_imaps._tcp.example.com',
        content: '1 993 mail.example.com',
        ttl: 300,
        data: { priority: 0, weight: 1, port: 993, target: 'mail.example.com' },
      },
    ],
  }
  fake = await startFakeCloudflare({ token: TOKEN, perPage: 2, zones: [zone] })
})
after(() => fake.close())

test('list groups records into sets and reads MX, SRV, TXT and the proxy flag', async () => {
  const p = cloudflareProvider({ provider: 'cloudflare', token: TOKEN }, fake.url)
  await p.verify('example.com')
  assert.deepEqual(await p.list('example.com'), [
    { name: 'example.com', type: 'MX', ttl: 1, values: ['5 mx.elsewhere.net'] },
    { name: 'example.com', type: 'TXT', ttl: 300, values: ['v=spf1 -all', 'site-verification=1'] },
    { name: 'mail.example.com', type: 'A', ttl: 300, values: ['192.0.2.1'], proxied: true },
    { name: '_imaps._tcp.example.com', type: 'SRV', ttl: 300, values: ['0 1 993 mail.example.com'] },
  ])
  p.close()
})

test('upsert makes the set exactly its values, DNS only; delete removes only the given values', async () => {
  const p = cloudflareProvider({ provider: 'cloudflare', token: TOKEN }, fake.url)
  const spf = 'v=spf1 ip4:192.0.2.1 -all'
  await p.upsert('example.com', { name: 'example.com', type: 'TXT', ttl: 3600, values: ['site-verification=1', spf] })
  await p.upsert('example.com', { name: 'mail.example.com', type: 'A', ttl: 300, values: ['192.0.2.1'] })
  await p.upsert('example.com', { name: 'example.com', type: 'MX', ttl: 3600, values: ['10 mail.example.com'] })
  await p.upsert('example.com', {
    name: '_25._tcp.mail.example.com',
    type: 'TLSA',
    ttl: 3600,
    values: ['3 1 1 abcd'],
  })
  await p.upsert('example.com', {
    name: '_submissions._tcp.example.com',
    type: 'SRV',
    ttl: 3600,
    values: ['0 1 465 mail.example.com'],
  })
  await p.upsert('example.com', {
    name: 'autoconfig.example.com',
    type: 'CNAME',
    ttl: 3600,
    values: ['mail.example.com'],
  })
  const by = (type: string, name: string) => zone.records.filter((r) => r.type === type && r.name === name)
  assert.deepEqual(
    by('TXT', 'example.com').map((r) => r.content),
    ['site-verification=1', `"${spf}"`],
  )
  assert.equal(by('A', 'mail.example.com')[0]?.proxied, false)
  assert.deepEqual(
    by('MX', 'example.com').map((r) => [r.priority, r.content]),
    [[10, 'mail.example.com']],
  )
  assert.deepEqual(by('TLSA', '_25._tcp.mail.example.com')[0]?.data, {
    usage: 3,
    selector: 1,
    matching_type: 1,
    certificate: 'abcd',
  })
  assert.equal(by('SRV', '_submissions._tcp.example.com')[0]?.data?.port, 465)
  assert.equal(by('CNAME', 'autoconfig.example.com')[0]?.proxied, false)
  const listed = (await p.list('example.com')).find((s) => s.type === 'TLSA')
  assert.deepEqual(listed?.values, ['3 1 1 abcd'])
  await p.delete('example.com', { name: 'example.com', type: 'TXT', ttl: 300, values: ['site-verification=1'] })
  assert.deepEqual(
    by('TXT', 'example.com').map((r) => r.content),
    [`"${spf}"`],
  )
})

test('refusals become plain errors', async () => {
  const code = (c: string) => (e: unknown) => e instanceof PublishError && e.code === c
  await assert.rejects(
    cloudflareProvider({ provider: 'cloudflare', token: 'x'.repeat(30) }, fake.url).verify('example.com'),
    code('credentials-rejected'),
  )
  const p = cloudflareProvider({ provider: 'cloudflare', token: TOKEN }, fake.url)
  await assert.rejects(p.verify('example.org'), code('zone-not-reachable'))
  await assert.rejects(
    p.upsert('example.com', { name: 'mail.example.com', type: 'CNAME', ttl: 300, values: ['host.example.net'] }),
    (e: PublishError) => e.code === 'provider-error' && /already exists/.test(e.message),
  )
  const port = await closedPort()
  await assert.rejects(
    cloudflareProvider({ provider: 'cloudflare', token: TOKEN }, `http://127.0.0.1:${port}`).verify('example.com'),
    (e: PublishError) => e.code === 'provider-error' && /not reachable/.test(e.message),
  )
  await assert.rejects(
    cloudflareProvider({ provider: 'cloudflare', token: TOKEN }, `${fake.url}/nowhere`).verify('example.com'),
    code('provider-error'),
  )
})
