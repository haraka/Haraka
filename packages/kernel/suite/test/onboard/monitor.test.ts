import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Gauge } from 'haraka/core'
import { type CheckStatus, DnsMonitor, type DoctorReport } from '../../src/onboard/index.ts'

const HOUR = 3_600_000

function gauge() {
  const values = new Map<string, number>()
  const g: Gauge = {
    set: (v, labels) => void values.set(labels?.status ?? '', v),
    inc: () => {},
    dec: () => {},
  }
  return { g, values }
}

function setup(statuses: Record<string, CheckStatus[]>) {
  let now = 1_000_000
  const checked: string[] = []
  const saved: (readonly DoctorReport[])[] = []
  const logs: string[] = []
  const { g, values } = gauge()
  let domains = Object.keys(statuses)
  const monitor = new DnsMonitor({
    domains: async () => domains,
    check: async (domain) => {
      checked.push(domain)
      const st = statuses[domain]
      if (!st) throw new Error(`no such domain ${domain}`)
      return {
        domain,
        checkedAt: new Date(now).toISOString(),
        ok: !st.some((s) => s !== 'ok' && s !== 'warn'),
        checks: st.map((status, i) => ({ id: `c${i}`, status, found: [], message: '', required: true })),
      }
    },
    now: () => now,
    intervalMs: HOUR,
    random: () => 0.5,
    persist: { load: async () => [], save: async (r) => void saved.push(r) },
    gauge: g,
    log: { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) } as never,
  })
  return {
    monitor,
    checked,
    saved,
    logs,
    values,
    advance: (ms: number) => {
      now += ms
    },
    setDomains: (d: string[]) => {
      domains = d
    },
  }
}

test('first checks are spread over the second half of the jitter window, then every interval ± jitter', async () => {
  const s = setup({ 'a.test': ['ok', 'missing'], 'b.test': ['ok', 'warn'] })
  const signal = new AbortController().signal
  assert.equal(await s.monitor.tick(signal), 0.075 * HOUR)
  assert.deepEqual(s.checked, [])
  s.advance(0.075 * HOUR)
  assert.equal(await s.monitor.tick(signal), HOUR)
  assert.deepEqual(s.checked, ['a.test', 'b.test'])
  assert.deepEqual(Object.fromEntries(s.values), { ok: 2, pending: 0, missing: 1, wrong: 0, warn: 1, error: 0 })
  assert.equal(s.monitor.latest('a.test')?.ok, false)
  assert.equal(s.saved.at(-1)?.length, 2)
  assert.match(s.logs.join('\n'), /a\.test: 1 required DNS check failing/)
  s.advance(HOUR - 1)
  await s.monitor.tick(signal)
  assert.equal(s.checked.length, 2)
  s.advance(1)
  await s.monitor.tick(signal)
  assert.equal(s.checked.length, 4)
})

test('a round saves the reports once, whatever the number of domains it checked', async () => {
  const s = setup(Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`d${i}.test`, ['ok' as const]])))
  const signal = new AbortController().signal
  s.advance(await s.monitor.tick(signal))
  await s.monitor.tick(signal)
  assert.equal(s.checked.length, 50)
  assert.equal(s.saved.length, 1)
  assert.equal(s.saved[0]?.length, 50)
})

test('a report from a manual check or a publish resets the schedule; one TTL later after a publish', async () => {
  const s = setup({ 'a.test': ['ok'] })
  const signal = new AbortController().signal
  await s.monitor.tick(signal)
  const report = { domain: 'a.test', checkedAt: '2026-12-07T00:00:00.000Z', ok: true, checks: [] }
  await s.monitor.record(report, 300_000)
  assert.equal(s.monitor.latest('a.test'), report)
  assert.equal(await s.monitor.tick(signal), 300_000)
  s.advance(300_000)
  await s.monitor.tick(signal)
  assert.deepEqual(s.checked, ['a.test'])
})

test('pending records after a publish are not failing; the next check comes once the caches expire', async () => {
  const s = setup({ 'a.test': ['ok'] })
  const signal = new AbortController().signal
  await s.monitor.tick(signal)
  const check = (id: string, status: CheckStatus) => ({ id, status, found: [], message: '', required: true })
  const report = (...checks: ReturnType<typeof check>[]): DoctorReport => ({
    domain: 'a.test',
    checkedAt: '2026-12-07T00:00:00.000Z',
    ok: checks.every((c) => c.status === 'ok'),
    checks,
    ...(checks.some((c) => c.status === 'pending') ? { negativeTtl: 900 } : {}),
  })
  const pending = report(check('spf', 'pending'), check('dkim:s1', 'pending'))
  await s.monitor.record(pending, HOUR)
  assert.deepEqual(s.logs, [
    'dns: a.test: 2 required DNS records published, not yet visible through DNS caches (up to 15 minutes): spf, dkim:s1',
  ])
  assert.equal(await s.monitor.tick(signal), 900_000)
  await s.monitor.record(pending)
  assert.equal(s.logs.length, 1)
  assert.equal(await s.monitor.tick(signal), 900_000)
  assert.equal(s.values.get('pending'), 2)
  await s.monitor.record(report(check('spf', 'pending'), check('dkim:s1', 'missing')))
  assert.equal(s.logs.at(-1), 'dns: a.test: 1 required DNS check failing (dkim:s1)')
  await s.monitor.record(report(check('spf', 'ok'), check('dkim:s1', 'ok')))
  assert.equal(s.logs.at(-1), 'dns: a.test: every required DNS check passes')
})

test('a failing check keeps the last report; a domain no longer hosted is dropped', async () => {
  const s = setup({ 'a.test': ['wrong'], 'gone.test': ['ok'] })
  const signal = new AbortController().signal
  await s.monitor.tick(signal)
  s.advance(HOUR)
  await s.monitor.tick(signal)
  assert.equal(s.monitor.reports().length, 2)
  s.setDomains(['a.test', 'broken.test'])
  s.advance(2 * HOUR)
  await s.monitor.tick(signal)
  s.advance(HOUR)
  await s.monitor.tick(signal)
  assert.deepEqual(
    s.monitor.reports().map((r) => r.domain),
    ['a.test'],
  )
  assert.match(s.logs.join('\n'), /broken\.test: the DNS check failed: no such domain/)
  assert.deepEqual(Object.fromEntries(s.values), { ok: 0, pending: 0, missing: 0, wrong: 1, warn: 0, error: 0 })
  assert.equal((await s.monitor.tick(signal)) > 0, true)
})

test('reports survive a restart; run() loops until aborted', async () => {
  const kept: DoctorReport = { domain: 'a.test', checkedAt: '2026-12-07T00:00:00.000Z', ok: false, checks: [] }
  const ac = new AbortController()
  const waits: number[] = []
  const listed: (readonly DoctorReport[])[] = []
  let calls = 0
  const monitor = new DnsMonitor({
    domains: async () => {
      calls++
      // the directory being down must not clear the warnings
      if (calls === 1) throw new Error('directory down')
      listed.push(monitor.reports())
      return []
    },
    check: async () => kept,
    now: () => 0,
    intervalMs: HOUR,
    persist: { load: async () => [kept], save: async () => {} },
    wait: async (ms) => {
      waits.push(ms)
      if (waits.length === 2) ac.abort()
    },
  })
  await monitor.load()
  assert.equal(monitor.latest('a.test'), kept)
  await monitor.run(ac.signal)
  assert.deepEqual(waits, [HOUR, HOUR])
  assert.deepEqual(listed, [[kept]])
  assert.equal(monitor.latest('a.test'), null)
})

test('a look the certificate orders want (a failed order retried) comes before the interval', async () => {
  let now = 1_000_000
  let wanted: number | undefined = 5 * 60_000
  const checked: string[] = []
  const monitor = new DnsMonitor({
    domains: async () => ['a.test'],
    check: async (domain) => {
      checked.push(domain)
      return { domain, checkedAt: new Date(now).toISOString(), ok: true, checks: [] }
    },
    recheck: () => wanted,
    now: () => now,
    intervalMs: HOUR,
    random: () => 0.5,
  })
  const signal = new AbortController().signal
  await monitor.tick(signal)
  now += 0.075 * HOUR
  assert.equal(await monitor.tick(signal), 5 * 60_000)
  now += 5 * 60_000
  wanted = undefined
  assert.equal(await monitor.tick(signal), HOUR)
  assert.deepEqual(checked, ['a.test', 'a.test'])
})
