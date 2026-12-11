import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { QueueItem } from '#queue'
import {
  choosePool,
  compileShaping,
  envelopeAddress,
  type EgressSource,
  SendCounter,
  WeightedRotation,
  warmupCaps,
} from '../../src/outbound/index.ts'

const s = compileShaping([
  {
    version: 1,
    sources: { a: {}, b: {}, c: {} },
    pools: { bulk: ['a'], trans: ['b'], vip: ['c'], tenant: ['a', 'b'] },
    pool_selection: {
      header: 'X-Haraka-Pool',
      campaigns: { 'dec-promo': 'vip' },
      tenants: { acme: 'tenant' },
      sender_domains: { 'news.test': 'bulk' },
      domains: { 'gmail.test': 'trans' },
    },
  },
])

const item = (o: {
  tenant?: string
  from?: string
  to?: string
  auth?: boolean
  pool?: string
  campaign?: string
  notes?: object
}) =>
  ({
    tenant: o.tenant ?? null,
    mailFrom: envelopeAddress(o.from ?? 'a@src.test'),
    destination: {
      class: 'remote',
      domain: o.to ?? 'x.test',
      transport: 'smtp',
      relay: null,
      ...(o.pool && { pool: o.pool }),
      ...(o.campaign && { campaign: o.campaign }),
    },
    notes: o.notes ?? {},
    origin: { session: null, txn: null, remoteIp: null, auth: o.auth ? { user: 'u', mechanism: 'PLAIN' } : null },
  }) as unknown as QueueItem

describe('choosePool', () => {
  const pick = (i: QueueItem, header: string | null = null) => choosePool(s.poolSelection, s.pools, i, header)

  it('honours the pool header from an authenticated sender only', () => {
    assert.equal(pick(item({ auth: true }), ' vip '), 'vip')
    assert.equal(pick(item({ auth: false }), 'vip'), 'default')
    assert.equal(pick(item({ auth: true }), 'nosuch'), 'default')
    assert.equal(pick(item({ auth: true }), ''), 'default')
  })

  it('takes the bound pool first, then the header, then the campaign; an undefined name is passed over', () => {
    assert.equal(pick(item({ pool: 'trans', auth: true, campaign: 'dec-promo' }), 'vip'), 'trans')
    assert.equal(pick(item({ pool: 'nosuch', tenant: 'acme' })), 'tenant')
    assert.equal(pick(item({ campaign: 'dec-promo', tenant: 'acme' })), 'vip')
    assert.equal(pick(item({ campaign: 'other', tenant: 'acme' })), 'tenant')
  })

  it('reads the pool and campaign bulk-inject kept in its notes for items queued before they were fields', () => {
    assert.equal(pick(item({ notes: { bulk_inject: { token: 't', campaign: null, pool: 'trans' } } })), 'trans')
    assert.equal(pick(item({ notes: { bulk_inject: { token: 't', campaign: 'dec-promo', pool: null } } })), 'vip')
    assert.equal(pick(item({ notes: { bulk_inject: 'odd' } })), 'default')
  })

  it('falls back by tenant, sender domain, recipient domain, then the default', () => {
    assert.equal(pick(item({ tenant: 'acme', from: 'x@news.test', to: 'gmail.test' })), 'tenant')
    assert.equal(pick(item({ tenant: 'other', from: 'x@NEWS.test', to: 'gmail.test' })), 'bulk')
    assert.equal(pick(item({ from: '', to: 'Gmail.test' })), 'trans')
    assert.equal(pick(item({})), 'default')
  })
})

describe('warm-up', () => {
  const DAY = 86_400_000
  const src = (warmup: EgressSource['warmup']): EgressSource => ({
    name: 'a',
    address: null,
    ehlo: null,
    enabled: true,
    warmup,
  })
  const start = Date.parse('2026-12-01T00:00:00Z')
  const steps = [
    { day: 1, perHour: 10, perDay: 50 },
    { day: 3, perHour: null, perDay: 500 },
  ]

  it('caps by the step of the day, from day 1 until the schedule ends', () => {
    const a = src({ start, steps })
    assert.deepEqual(warmupCaps(a, start - DAY), { perHour: 10, perDay: 50 })
    assert.deepEqual(warmupCaps(a, start + DAY), { perHour: 10, perDay: 50 })
    assert.deepEqual(warmupCaps(a, start + 2 * DAY), { perHour: null, perDay: 500 })
    assert.equal(warmupCaps(a, start + 3 * DAY), null)
    assert.equal(warmupCaps(src(null), start), null)
    assert.equal(warmupCaps(src({ start, steps: [] }), start), null)
  })

  it('counts per UTC hour and day', () => {
    const c = new SendCounter()
    const t = start + 3_600_000 * 5 + 600_000
    assert.deepEqual(c.counts(t), { hour: 0, day: 0 })
    c.add(t)
    c.add(t, 2)
    assert.deepEqual(c.counts(t), { hour: 3, day: 3 })
    c.add(t + 3_600_000)
    assert.deepEqual(c.counts(t + 3_600_000), { hour: 1, day: 4 })
    assert.deepEqual(c.counts(start + DAY), { hour: 0, day: 0 })
  })
})

describe('WeightedRotation', () => {
  it('spreads picks by weight without bursts', () => {
    const r = new WeightedRotation()
    const members = [
      { source: 'a', weight: 3 },
      { source: 'b', weight: 1 },
    ]
    const picks = Array.from({ length: 8 }, () => r.pick(members))
    assert.deepEqual(picks, ['a', 'a', 'b', 'a', 'a', 'a', 'b', 'a'])
  })

  it('leaves out members that cannot take mail now', () => {
    const r = new WeightedRotation()
    assert.equal(r.pick([]), null)
    assert.equal(r.pick([{ source: 'b', weight: 1 }]), 'b')
  })
})
