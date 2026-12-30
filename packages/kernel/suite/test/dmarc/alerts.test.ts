import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import type { DomainName } from 'haraka/core'
import { type AlertsConfig, createAlertEngine } from '../../src/dmarc/alerts.ts'
import type { DomainAlert } from '../../src/dmarc/alert-store.ts'
import type { DmarcRecord, DmarcReport } from '../../src/dmarc/report-xml.ts'
import { createDmarcStore, type DmarcStore } from '../../src/dmarc/store.ts'
import { type Fixture, fixture, testLog } from '../auth/support.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const T0 = 1_767_225_600_000 + 60 * DAY

const defaults: AlertsConfig = {
  fail_source_messages: 20,
  fail_share_percent: 25,
  fail_share_min_messages: 50,
  enforce_messages: 10,
  stopped_days: 3,
  notify: [],
}

let f: Fixture
let store: DmarcStore
let now = T0
let config = defaults
const notices: { domain: string; kinds: string[]; to: readonly string[] }[] = []
let engine: ReturnType<typeof createAlertEngine>
let serial = 0

before(async () => {
  f = await fixture()
  store = createDmarcStore(f.db, () => now)
  engine = createAlertEngine({
    store,
    queries: store,
    directory: f.dir,
    log: testLog().log,
    config: () => config,
    now: () => now,
    async notice(domain, alerts, to) {
      notices.push({ domain, kinds: alerts.map((a) => a.kind), to })
    },
  })
})
after(() => f.close())

/** A fresh flagged domain, so each test reads only its own rows. */
async function domain(flag = true): Promise<string> {
  const name = `d${++serial}.example`
  await f.dir.admin.upsertDomain({ name: name as DomainName, tenant: null, kind: 'local', dmarcReports: flag })
  return name
}

const policy = (p: Partial<DmarcReport> = {}): Partial<DmarcReport> => ({
  p: 'none',
  sp: null,
  adkim: null,
  aspf: null,
  pct: null,
  ...p,
})

async function addReport(
  name: string,
  records: readonly Partial<DmarcRecord>[],
  o: { endAgo?: number; receivedAgo?: number; policy?: Partial<DmarcReport>; domain?: string } = {},
): Promise<void> {
  const end = now - (o.endAgo ?? HOUR)
  const report: DmarcReport = {
    org: 'reporter.example',
    reportId: `r${++serial}`,
    email: null,
    begin: end - DAY,
    end,
    domain: o.domain ?? name,
    ...(policy(o.policy) as Pick<DmarcReport, 'p' | 'sp' | 'adkim' | 'aspf' | 'pct'>),
  }
  await store.add(
    report,
    records.map((r, i) => ({
      sourceIp: `192.0.2.${i + 1}`,
      count: 1,
      disposition: 'none',
      dkimAligned: true,
      spfAligned: true,
      reason: null,
      headerFrom: name,
      envelopeFrom: null,
      auth: [],
      ...r,
    })),
    { authenticated: true, receivedAt: now - (o.receivedAgo ?? 0), filedMessageId: null },
  )
}

const fail = { dkimAligned: false, spfAligned: false } as const
const open = async (name: string): Promise<DomainAlert[]> => [...(await store.alerts([name], true))]
const kinds = async (name: string) => (await open(name)).map((a) => a.kind).sort()

describe('unreadable-report', () => {
  test('a failure row in the last 7 days opens a warn alert that closes 24 hours after the failure ages out', async () => {
    const name = await domain()
    await engine.evaluate(name)
    assert.deepEqual(await open(name), [])
    await store.addFailure({ domain: name, org: null, reason: 'bad-gzip: unexpected end of file', receivedAt: now })
    await engine.evaluate(name)
    const [alert] = await open(name)
    assert.equal(alert?.kind, 'unreadable-report')
    assert.equal(alert?.severity, 'warn')
    assert.deepEqual(alert?.detail, { failures: 1, reason: 'bad-gzip', days: 7 })
    assert.equal(alert?.openedAt, now)

    now += 7 * DAY - 1
    await engine.evaluate(name)
    assert.equal((await open(name)).length, 1)
    const lastTrue = now
    now += 2
    await engine.evaluate(name)
    assert.equal((await open(name))[0]?.lastSeenAt, lastTrue, 'the condition is false now')
    now = lastTrue + DAY - 1
    await engine.evaluate(name)
    assert.equal((await open(name)).length, 1, 'quiet for less than 24 hours')
    now = lastTrue + DAY
    await engine.evaluate(name)
    assert.deepEqual(await open(name), [])
    const [closed] = await store.alerts([name], false)
    assert.equal(closed?.resolvedAt, now)
  })

  test('evaluating again keeps one row, and an acknowledgement keeps its first time', async () => {
    const name = await domain()
    await store.addFailure({ domain: name, org: null, reason: 'bad-xml: x', receivedAt: now })
    await engine.evaluate(name)
    const [first] = await open(name)
    now += HOUR
    const ackedAt = now
    assert.equal((await store.ackAlert(name, first?.id as string))?.ackedAt, ackedAt)
    now += HOUR
    assert.equal((await store.ackAlert(name, first?.id as string))?.ackedAt, ackedAt)
    await engine.evaluate(name)
    const rows = await store.alerts([name], false)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.id, first?.id)
    assert.equal(rows[0]?.ackedAt, ackedAt)
    assert.equal(await store.ackAlert('other.example', first?.id as string), null)
  })

  test('a condition that returns after it closed reopens the row, unacknowledged', async () => {
    const name = await domain()
    await store.addFailure({ domain: name, org: null, reason: 'bad-zip: x', receivedAt: now })
    await engine.evaluate(name)
    const [first] = await open(name)
    await store.ackAlert(name, first?.id as string)
    now += 9 * DAY
    await engine.evaluate(name)
    assert.deepEqual(await open(name), [])
    await store.addFailure({ domain: name, org: null, reason: 'bad-zip: y', receivedAt: now })
    await engine.evaluate(name)
    const rows = await store.alerts([name], false)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.id, first?.id)
    assert.equal(rows[0]?.resolvedAt, null)
    assert.equal(rows[0]?.ackedAt, null)
    assert.equal(rows[0]?.openedAt, now)
  })
})

describe('failing-source', () => {
  const fails = (n: number, ip = '203.0.113.9') => [{ sourceIp: ip, count: n, ...fail }]

  test('at least 20 failing messages in 7 days from one address', async () => {
    const [under, at, over] = [await domain(), await domain(), await domain()] as [string, string, string]
    await addReport(under, fails(19))
    await addReport(at, fails(20))
    await addReport(over, fails(21))
    for (const name of [under, at, over]) await engine.evaluate(name)
    assert.deepEqual(await kinds(under), [])
    assert.deepEqual(
      (await open(at)).map((a) => [a.kind, a.severity, a.detail]),
      [['failing-source', 'warn', { ip: '203.0.113.9', messages: 20, days: 7 }]],
    )
    assert.equal((await open(over))[0]?.detail.messages, 21)
  })

  test('the 7 days run back from now, and the counts add up across reports', async () => {
    const name = await domain()
    await addReport(name, fails(15), { endAgo: 7 * DAY + 1 })
    await addReport(name, fails(15), { endAgo: 7 * DAY - 1 })
    await engine.evaluate(name)
    assert.deepEqual(await kinds(name), [])
    await addReport(name, fails(5), { endAgo: DAY })
    await engine.evaluate(name)
    assert.equal((await open(name))[0]?.detail.messages, 20)
  })

  test('an address that ever passed alignment is not a failing source', async () => {
    const name = await domain()
    await addReport(name, [{ sourceIp: '203.0.113.9', count: 1, dkimAligned: true, spfAligned: false }], {
      endAgo: 30 * DAY,
    })
    await addReport(name, fails(500))
    await engine.evaluate(name)
    assert.ok(!(await kinds(name)).includes('failing-source'))
  })

  test('one open row per address; the thresholds follow the config', async () => {
    const name = await domain()
    await addReport(name, [...fails(20, '203.0.113.1'), ...fails(20, '203.0.113.2'), ...fails(19, '203.0.113.3')])
    const sources = async () => (await store.alerts([name], true)).filter((a) => a.kind === 'failing-source')
    await engine.evaluate(name)
    await engine.evaluate(name)
    assert.deepEqual((await sources()).map((a) => a.detail.ip).sort(), ['203.0.113.1', '203.0.113.2'])
    const [first] = await sources()
    await store.ackAlert(name, first?.id as string)
    config = { ...defaults, fail_source_messages: 19 }
    try {
      await engine.evaluate(name)
    } finally {
      config = defaults
    }
    assert.equal((await sources()).length, 3)
    assert.equal((await store.alerts([name], false)).filter((a) => a.kind === 'failing-source').length, 3)
    assert.notEqual((await sources()).find((a) => a.id === first?.id)?.ackedAt, null)
  })

  test('a source that stops failing closes after 24 hours without it', async () => {
    const name = await domain()
    await addReport(name, fails(20), { endAgo: 6 * DAY })
    await engine.evaluate(name)
    now += DAY - 1
    await engine.evaluate(name)
    assert.equal((await open(name)).length, 1, 'the report is still inside the window')
    const lastTrue = now
    now += 1
    await engine.evaluate(name)
    now = lastTrue + DAY - 1
    await engine.evaluate(name)
    assert.equal((await open(name)).length, 1)
    now += 1
    await engine.evaluate(name)
    assert.deepEqual(await open(name), [])
  })
})

describe('failing-share', () => {
  /** n failing messages spread over addresses of 1 message each, so no source alert fires. */
  const mix = (failing: number, passing: number): Partial<DmarcRecord>[] => [
    ...Array.from({ length: failing }, (_, i) => ({ sourceIp: `198.51.100.${i + 1}`, count: 1, ...fail })),
    { sourceIp: '192.0.2.200', count: passing },
  ]

  test('25 percent of at least 50 messages', async () => {
    const [under, at, few, enough] = [await domain(), await domain(), await domain(), await domain()] as [
      string,
      string,
      string,
      string,
    ]
    await addReport(under, mix(24, 76))
    await addReport(at, mix(25, 75))
    await addReport(few, mix(10, 39))
    await addReport(enough, mix(25, 25))
    for (const name of [under, at, few, enough]) await engine.evaluate(name)
    assert.deepEqual(await kinds(under), [])
    assert.deepEqual(
      (await open(at)).map((a) => [a.kind, a.severity, a.detail]),
      [['failing-share', 'warn', { share: 25, messages: 100, failing: 25, days: 7 }]],
    )
    assert.deepEqual(await kinds(few), [])
    assert.deepEqual(await kinds(enough), ['failing-share'])
  })

  test('messages without a result count in the total and are not failing', async () => {
    const name = await domain()
    await addReport(name, [...mix(10, 0), { sourceIp: '192.0.2.201', count: 90, dkimAligned: null, spfAligned: null }])
    await engine.evaluate(name)
    assert.deepEqual(await kinds(name), [])
  })
})

describe('enforcement', () => {
  test('10 messages the receivers quarantined or rejected in 7 days', async () => {
    const [under, at] = [await domain(), await domain()] as [string, string]
    const handled = (q: number, r: number): Partial<DmarcRecord>[] => [
      { sourceIp: '192.0.2.50', count: q, disposition: 'quarantine' },
      { sourceIp: '192.0.2.51', count: r, disposition: 'reject' },
    ]
    await addReport(under, handled(4, 5))
    await addReport(at, handled(4, 6))
    await engine.evaluate(under)
    await engine.evaluate(at)
    assert.deepEqual(await kinds(under), [])
    assert.deepEqual(
      (await open(at)).map((a) => [a.kind, a.severity, a.detail]),
      [['enforcement', 'warn', { messages: 10, quarantine: 4, reject: 6, days: 7 }]],
    )
  })
})

describe('policy-change', () => {
  const was = { p: 'none' }
  const rec = [{ sourceIp: '192.0.2.60', count: 1 }]

  test('a policy in the newest reports that the previous 7 days did not publish', async () => {
    const name = await domain()
    await addReport(name, rec, { endAgo: 10 * DAY, policy: was })
    await addReport(name, rec, { endAgo: 2 * DAY, policy: { p: 'quarantine', pct: 50 } })
    await engine.evaluate(name)
    assert.deepEqual(
      (await open(name)).map((a) => [a.kind, a.severity, a.detail]),
      [
        [
          'policy-change',
          'info',
          {
            domain: name,
            previous: { p: 'none', sp: 'none', adkim: 'r', aspf: 'r', pct: 100 },
            new: { p: 'quarantine', sp: 'quarantine', adkim: 'r', aspf: 'r', pct: 50 },
          },
        ],
      ],
    )
  })

  test('tags a report leaves out are the defaults, so they change nothing', async () => {
    const name = await domain()
    await addReport(name, rec, {
      endAgo: 10 * DAY,
      policy: { p: 'reject', sp: 'reject', adkim: 'r', aspf: 'r', pct: 100 },
    })
    await addReport(name, rec, { endAgo: DAY, policy: { p: 'reject' } })
    await engine.evaluate(name)
    assert.deepEqual(await kinds(name), [])
  })

  test('no earlier reports, or a policy seen before, is no change', async () => {
    const name = await domain()
    await addReport(name, rec, { endAgo: DAY, policy: { p: 'reject' } })
    await engine.evaluate(name)
    assert.deepEqual(await kinds(name), [])
    const other = await domain()
    await addReport(other, rec, { endAgo: 12 * DAY, policy: { p: 'none' } })
    await addReport(other, rec, { endAgo: 9 * DAY, policy: { p: 'reject' } })
    await addReport(other, rec, { endAgo: DAY, policy: { p: 'none' } })
    await engine.evaluate(other)
    assert.deepEqual(await kinds(other), [])
  })

  test('a subdomain with its own policy is compared with its own earlier reports', async () => {
    const name = await domain()
    await addReport(name, rec, { endAgo: 10 * DAY, policy: { p: 'none' } })
    await addReport(name, rec, { endAgo: DAY, policy: { p: 'none' } })
    await addReport(name, rec, { endAgo: DAY, policy: { p: 'reject' }, domain: `mail.${name}` })
    await engine.evaluate(name)
    assert.deepEqual(await kinds(name), [])
  })

  test('closes 7 days after it opened, not before', async () => {
    const name = await domain()
    await addReport(name, rec, { endAgo: 10 * DAY, policy: was })
    await addReport(name, rec, { endAgo: HOUR, policy: { p: 'reject' } })
    await engine.evaluate(name)
    const [alert] = await open(name)
    now += 7 * DAY - 1
    await engine.evaluate(name)
    assert.equal((await open(name)).length, 1)
    now += 1
    await engine.evaluate(name)
    assert.deepEqual(await open(name), [])
    assert.equal((await store.alerts([name], false))[0]?.id, alert?.id)
  })
})

describe('reports-stopped', () => {
  const rec = [{ sourceIp: '192.0.2.70', count: 1 }]
  const onDays = async (name: string, days: readonly number[]) => {
    for (const ago of days) await addReport(name, rec, { endAgo: ago * DAY, receivedAgo: ago * DAY })
  }

  test('reports on 5 of the 14 days before the last 3, and none since', async () => {
    const [four, five, lately] = [await domain(), await domain(), await domain()] as [string, string, string]
    await onDays(four, [4, 5, 6, 7])
    await onDays(five, [4, 5, 6, 7, 8])
    await onDays(lately, [2, 4, 5, 6, 7, 8])
    for (const name of [four, five, lately]) await engine.evaluate(name)
    assert.deepEqual(await kinds(four), [])
    assert.deepEqual(await kinds(lately), [])
    const [alert] = await open(five)
    assert.equal(alert?.kind, 'reports-stopped')
    assert.equal(alert?.severity, 'warn')
    assert.deepEqual(alert?.detail, { days: 3, reportDays: 5, lastReportAt: now - 4 * DAY })
  })

  test('only the 14 days before the quiet days count, and stopped_days is tunable', async () => {
    const old = await domain()
    await onDays(old, [18, 19, 20, 21, 22])
    await engine.evaluate(old)
    assert.deepEqual(await kinds(old), [])
    const name = await domain()
    await onDays(name, [2, 3, 4, 5, 6])
    await engine.evaluate(name)
    assert.deepEqual(await kinds(name), [])
    config = { ...defaults, stopped_days: 1 }
    try {
      await engine.evaluate(name)
    } finally {
      config = defaults
    }
    assert.deepEqual(await kinds(name), ['reports-stopped'])
  })

  test('closes 24 hours after reports are back', async () => {
    const name = await domain()
    await onDays(name, [4, 5, 6, 7, 8])
    await engine.evaluate(name)
    assert.equal((await open(name)).length, 1)
    now += HOUR
    await addReport(name, rec)
    await engine.evaluate(name)
    assert.equal((await open(name)).length, 1)
    now += DAY
    await engine.evaluate(name)
    assert.deepEqual(await open(name), [])
  })
})

describe('which domains', () => {
  test('a domain without the flag is not evaluated, and turning it off closes its alerts', async () => {
    const off = await domain(false)
    await store.addFailure({ domain: off, org: null, reason: 'bad-gzip: x', receivedAt: now })
    await engine.evaluate(off)
    assert.deepEqual(await open(off), [])

    const name = await domain()
    await store.addFailure({ domain: name, org: null, reason: 'bad-gzip: x', receivedAt: now })
    await engine.evaluate(name)
    assert.equal((await open(name)).length, 1)
    await f.dir.admin.upsertDomain({ name: name as DomainName, tenant: null, kind: 'local', dmarcReports: false })
    await engine.evaluateAll()
    assert.deepEqual(await open(name), [])
  })

  test('the daily job evaluates every flagged domain', async () => {
    const a = await domain()
    const b = await domain()
    await store.addFailure({ domain: a, org: null, reason: 'bad-gzip: x', receivedAt: now })
    await store.addFailure({ domain: b, org: null, reason: 'bad-xml: x', receivedAt: now })
    await engine.evaluateAll()
    assert.equal((await open(a))[0]?.detail.reason, 'bad-gzip')
    assert.equal((await open(b))[0]?.detail.reason, 'bad-xml')
  })

  test('after a report, a domain is evaluated at most once in 10 minutes', async () => {
    const name = await domain()
    await engine.afterReport(name)
    await store.addFailure({ domain: name, org: null, reason: 'bad-gzip: x', receivedAt: now })
    now += 10 * 60_000 - 1
    await engine.afterReport(name)
    assert.deepEqual(await open(name), [])
    now += 1
    await engine.afterReport(name)
    assert.equal((await open(name)).length, 1)
  })

  test('evaluations of one domain at once leave one row', async () => {
    const name = await domain()
    await store.addFailure({ domain: name, org: null, reason: 'bad-gzip: x', receivedAt: now })
    await Promise.all([engine.evaluate(name), engine.evaluate(name), engine.afterReport(name), engine.evaluateAll()])
    assert.equal((await store.alerts([name], false)).length, 1)
  })
})

describe('notice', () => {
  const to = ['ops@example.net']
  const failure = (name: string) =>
    store.addFailure({ domain: name, org: null, reason: 'bad-gzip: x', receivedAt: now })
  const sentFor = (name: string) => notices.filter((n) => n.domain === name)

  test('no address in notify, no notice', async () => {
    const name = await domain()
    await failure(name)
    await engine.evaluate(name)
    assert.deepEqual(sentFor(name), [])
  })

  test('one notice per domain per day, listing the open alerts', async () => {
    const name = await domain()
    config = { ...defaults, notify: to }
    try {
      await failure(name)
      await engine.evaluate(name)
      await engine.evaluate(name)
      assert.deepEqual(sentFor(name), [{ domain: name, kinds: ['unreadable-report'], to }])

      now += HOUR
      await addReport(name, [{ sourceIp: '203.0.113.9', count: 30, ...fail }])
      await engine.evaluate(name)
      assert.equal(sentFor(name).length, 1, 'the second alert waits for the day to pass')

      now += DAY
      await engine.evaluate(name)
      assert.deepEqual(
        sentFor(name).map((n) => n.kinds),
        [['unreadable-report'], ['failing-source', 'unreadable-report']],
      )
      await engine.evaluate(name)
      assert.equal(sentFor(name).length, 2)
    } finally {
      config = defaults
    }
  })

  test('an acknowledged alert is not mailed, and an info alert alone sends nothing', async () => {
    const acked = await domain()
    const info = await domain()
    config = { ...defaults, notify: to }
    try {
      await failure(acked)
      await engine.evaluate(acked)
      await engine.evaluate(acked)
      const before = sentFor(acked).length
      assert.equal(before, 1)
      now += 2 * DAY
      await addReport(acked, [{ sourceIp: '203.0.113.9', count: 30, ...fail }])
      await engine.evaluate(acked)
      const [unreadable] = (await open(acked)).filter((a) => a.kind === 'unreadable-report')
      assert.ok(unreadable)

      await addReport(info, [{ sourceIp: '192.0.2.60', count: 1 }], { endAgo: 10 * DAY, policy: { p: 'none' } })
      await addReport(info, [{ sourceIp: '192.0.2.60', count: 1 }], { endAgo: HOUR, policy: { p: 'reject' } })
      await engine.evaluate(info)
      assert.deepEqual(await kinds(info), ['policy-change'])
      assert.deepEqual(sentFor(info), [])
    } finally {
      config = defaults
    }
  })

  test('a flag that is off sends nothing', async () => {
    const name = await domain(false)
    config = { ...defaults, notify: to }
    try {
      await failure(name)
      await engine.evaluate(name)
      await engine.evaluateAll()
      assert.deepEqual(sentFor(name), [])
    } finally {
      config = defaults
    }
  })
})
