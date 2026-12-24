import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { sealKey } from '#auth'
import {
  createPublisher,
  PublishError,
  type DnsProvider,
  type DnsRecord,
  PublishStore,
  type RecordSet,
} from '../../src/onboard/index.ts'

const spf = (value: string): DnsRecord => ({
  id: 'spf',
  type: 'TXT',
  name: 'example.com',
  value,
  ttl: 3600,
  purpose: 'SPF',
  purposeText: { code: 'purpose.spf', params: {} },
  required: true,
})

/** A zone in memory behind the provider interface. */
function memoryZone(sets: RecordSet[]): DnsProvider & { sets: RecordSet[] } {
  const zone = {
    sets,
    async verify() {},
    async list() {
      return zone.sets.map((s) => ({ ...s, values: [...s.values] }))
    },
    async upsert(_zone: string, set: RecordSet) {
      zone.sets = [...zone.sets.filter((s) => s.name !== set.name || s.type !== set.type), set]
    },
    async delete(_zone: string, set: RecordSet) {
      zone.sets = zone.sets.filter((s) => s.name !== set.name || s.type !== set.type)
    },
    close() {},
  }
  return zone
}

test('a changed address replaces the SPF term this server added; the domain’s own terms stay', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-publisher-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = new PublishStore(dir, sealKey('k'))
  await store.saveCredentials(null, { provider: 'cloudflare', token: 'abcdefghijklmnopqrstuvwxyz' }, 0)
  const zone = memoryZone([
    { name: 'example.com', type: 'TXT', ttl: 300, values: ['v=spf1 include:_spf.google.com ~all'] },
  ])
  let wanted = spf('v=spf1 ip4:192.0.2.1 -all')
  const publisher = createPublisher({
    store,
    providers: () => zone,
    host: async () => ({
      zone: 'example.com',
      primary: 'ada.ns.cloudflare.com',
      nameservers: [],
      provider: { id: 'cloudflare', name: 'Cloudflare', docs: '', publish: true },
    }),
    records: async () => [wanted],
    tenantOf: async () => null,
    now: () => 0,
  })
  const signal = new AbortController().signal
  await publisher.publish('example.com', ['spf'], signal)
  assert.deepEqual(zone.sets[0]?.values, ['v=spf1 include:_spf.google.com ip4:192.0.2.1 ~all'])
  wanted = spf('v=spf1 ip4:198.51.100.9 -all')
  const second = await publisher.publish('example.com', [], signal)
  assert.equal(second.changes[0]?.kind, 'update')
  assert.deepEqual(zone.sets[0]?.values, ['v=spf1 include:_spf.google.com ip4:198.51.100.9 ~all'])
  assert.ok(!(await store.owned('example.com')).has('SPF example.com ip4:192.0.2.1'))
})

test("Route 53 role credentials (the server's own AWS identity) never publish a tenant's domain", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-publisher-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = new PublishStore(dir, sealKey('k'))
  // as stored before role credentials were the operator's alone
  await store.saveCredentials('t1', { provider: 'route53', mode: 'role' }, 0)
  await store.saveCredentials(null, { provider: 'route53', mode: 'role' }, 0)
  const zone = memoryZone([])
  const publisher = (tenant: string | null) =>
    createPublisher({
      store,
      providers: () => zone,
      host: async () => ({
        zone: 'example.com',
        primary: 'ns-1.awsdns-01.org',
        nameservers: [],
        provider: { id: 'route53', name: 'Amazon Route 53', docs: '', publish: true },
      }),
      records: async () => [spf('v=spf1 ip4:192.0.2.1 -all')],
      tenantOf: async () => tenant,
      now: () => 0,
    })
  const signal = new AbortController().signal
  await assert.rejects(
    publisher('t1').preview('example.com', signal),
    (e: unknown) =>
      e instanceof PublishError && e.code === 'credentials-required' && /access key for example\.com/.test(e.message),
  )
  assert.equal((await publisher(null).preview('example.com', signal)).changes[0]?.kind, 'create')
})
