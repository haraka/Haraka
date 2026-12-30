import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { migrate, openSqliteDb, type SqlDb } from '#auth'
import { type DmarcStore, createDmarcStore } from '../../src/dmarc/store.ts'
import { type ParsedReport, parseReportXml } from '../../src/dmarc/report-xml.ts'
import { xmlFixture } from './support.ts'

const DAY = 86_400_000
const NOW = 1_767_225_600_000 + 10 * DAY
let db: SqlDb
let store: DmarcStore

const report = (
  name: string,
  change: (r: ParsedReport['report']) => ParsedReport['report'] = (r) => r,
): ParsedReport => {
  const p = parseReportXml(xmlFixture(name))
  return { ...p, report: change(p.report) }
}
const received = (at = NOW) => ({ authenticated: true, receivedAt: at, filedMessageId: '<m@example.net>' })

before(async () => {
  db = openSqliteDb(':memory:')
  await migrate(db)
  store = createDmarcStore(db, () => NOW)
})
after(async () => {
  await db.close()
})

describe('stored reports', () => {
  test('a report is stored once per (org, report id, domain)', async () => {
    const g = report('google')
    assert.equal(await store.add(g.report, g.records, received()), 'stored')
    assert.equal(await store.add(g.report, g.records, received()), 'duplicate')
    assert.equal(await store.add({ ...g.report, domain: 'other.example' }, [], received()), 'stored')
    assert.equal(
      (await db.all('SELECT * FROM dmarc_records'))[0]?.report,
      (await store.reports('example.com', 10)).items[0]?.id,
    )
  })

  test('the stored rows read back as parsed', async () => {
    const { items } = await store.reports('example.com', 10)
    assert.equal(items.length, 1)
    const stored = await store.report('example.com', items[0]?.id as string)
    assert.ok(stored)
    const g = report('google')
    assert.deepEqual(
      stored.records.map(({ seq: _, ...r }) => r),
      g.records,
    )
    assert.equal(stored.org, 'google.com')
    assert.equal(stored.authenticated, true)
    assert.equal(stored.filedMessageId, '<m@example.net>')
    assert.equal(stored.messages, 161)
    assert.equal(stored.adkim, 'r')
    assert.equal(stored.pct, 100)
    assert.equal(await store.report('example.com', 'nope'), null)
    assert.equal(await store.report('elsewhere.example', stored.id), null)
  })

  test('the summary counts messages, alignment, dispositions, days and reporters', async () => {
    const s = await store.summary('example.com', 30)
    assert.equal(s.reports, 1)
    assert.equal(s.messages, 161)
    assert.equal(s.aligned, 159)
    assert.equal(s.failing, 2)
    assert.equal(s.unknown, 0)
    assert.equal(s.alignedPercent, 98.8)
    assert.equal(s.dkimAligned, 155)
    assert.equal(s.spfAligned, 159)
    assert.deepEqual(s.dispositions, { none: 159, quarantine: 2, reject: 0, unknown: 0 })
    assert.deepEqual(s.byDay, [{ day: '2025-12-31', messages: 161, aligned: 159, failing: 2 }])
    assert.deepEqual(s.reporters, [{ org: 'google.com', reports: 1, messages: 161 }])
  })

  test('a period that holds no report is empty, and the window is by days', async () => {
    const s = await store.summary('example.com', 5)
    assert.equal(s.reports, 0)
    assert.equal(s.alignedPercent, null)
    assert.deepEqual(s.byDay, [])
    assert.equal((await store.summary('nobody.example', 30)).messages, 0)
  })

  test('the sources, busiest first, with their From domains and reporters', async () => {
    const sources = await store.sources('example.com', 30, 10)
    assert.deepEqual(
      sources.map((s) => [s.ip, s.messages, s.aligned, s.failing]),
      [
        ['203.0.113.7', 155, 155, 0],
        ['2001:db8:85a3::8a2e:370:7334', 4, 4, 0],
        ['198.51.100.23', 2, 0, 2],
      ],
    )
    assert.deepEqual(sources[0]?.headerFrom, ['example.com'])
    assert.deepEqual(sources[0]?.reporters, ['google.com'])
    assert.equal(sources[0]?.firstSeen, 1767139200000)
    assert.equal(sources[0]?.lastSeen, 1767225599000)
    assert.equal((await store.sources('example.com', 30, 1)).length, 1)
  })

  test('a domain reads its subdomains reports too, and `_` and `%` match nothing else', async () => {
    const sub = report('subdomain')
    await store.add(sub.report, sub.records, received())
    assert.equal((await store.summary('example.com', 30)).reports, 2)
    assert.equal((await store.summary('mail.example.com', 30)).reports, 1)
    assert.equal((await store.summary('exampleXcom', 30)).reports, 0)
    assert.equal((await store.summary('%', 30)).reports, 0)
    assert.equal((await store.summary('e_ample.com', 30)).reports, 0)
  })

  test('a report without results is counted as unknown', async () => {
    const odd = report('odd-values', (r) => ({ ...r, domain: 'odd.example' }))
    await store.add(odd.report, odd.records, received())
    const s = await store.summary('odd.example', 30)
    assert.equal(s.unknown, 5)
    assert.equal(s.alignedPercent, null)
    assert.deepEqual(s.dispositions, { none: 2, quarantine: 0, reject: 0, unknown: 3 })
  })

  test('optional fields that are absent read back as null', async () => {
    const odd = parseReportXml(xmlFixture('odd-values'))
    const { items } = await store.reports('odd.example', 5)
    const stored = await store.report('odd.example', items[0]?.id as string)
    assert.equal(stored?.pct, null)
    assert.equal(stored?.records.at(-1)?.headerFrom, null)
    assert.equal(stored?.records.at(-1)?.dkimAligned, null)
    assert.equal(stored?.records.at(-1)?.reason, null)
    const bare = {
      ...odd.report,
      email: null,
      adkim: null,
      aspf: null,
      sp: null,
      reportId: 'bare',
      domain: 'bare.example',
    }
    await store.add(bare, [], { authenticated: false, receivedAt: NOW, filedMessageId: null })
    const read = await store.report('bare.example', (await store.reports('bare.example', 1)).items[0]?.id as string)
    assert.deepEqual(
      [read?.email, read?.adkim, read?.aspf, read?.sp, read?.filedMessageId, read?.records.length],
      [null, null, null, null, null, 0],
    )
  })

  test('the report list pages newest first', async () => {
    for (let i = 0; i < 5; i++)
      await store.add(
        { ...report('google').report, reportId: `page-${i}`, domain: 'paged.example' },
        [],
        received(NOW + i),
      )
    const first = await store.reports('paged.example', 2)
    assert.equal(first.items.length, 2)
    assert.ok(first.next)
    const second = await store.reports('paged.example', 2, first.next as string)
    const third = await store.reports('paged.example', 2, second.next as string)
    assert.deepEqual(
      [...first.items, ...second.items, ...third.items].map((r) => r.reportId),
      ['page-4', 'page-3', 'page-2', 'page-1', 'page-0'],
    )
    assert.equal(third.next, null)
  })

  test('more than a few hundred records and results go in', async () => {
    const big = parseReportXml(xmlFixture('multi-record'))
    const records = Array.from({ length: 350 }, (_, i) => ({
      ...(big.records[i % 20] as (typeof big.records)[number]),
    }))
    assert.equal(await store.add({ ...big.report, domain: 'big.example' }, records, received()), 'stored')
    assert.equal(
      (await store.summary('big.example', 30)).messages,
      records.reduce((n, r) => n + r.count, 0),
    )
  })
})

describe('failures and retention', () => {
  test('failures keep the newest 1000', async () => {
    for (let i = 0; i < 1005; i++)
      await store.addFailure({ domain: 'fail.example', org: i % 2 ? 'x' : null, reason: `r${i}`, receivedAt: NOW + i })
    const rows = await store.failures('fail.example', 2000)
    assert.equal(rows.length, 1000)
    assert.equal(rows[0]?.reason, 'r1004')
    assert.equal(rows.at(-1)?.reason, 'r5')
    assert.equal(rows[0]?.org, null)
    assert.equal(rows[1]?.org, 'x')
  })

  test('purge removes reports that ended before the cut, their records and results, and old failures', async () => {
    const before_ = Number((await db.all('SELECT COUNT(*) AS n FROM dmarc_records'))[0]?.n)
    assert.ok(before_ > 0)
    const purged = await store.purge(1767225599000 + 1)
    assert.ok(purged.reports >= 3)
    const left = await db.all('SELECT report FROM dmarc_records WHERE report NOT IN (SELECT id FROM dmarc_reports)')
    assert.equal(left.length, 0)
    assert.equal(
      (await db.all('SELECT * FROM dmarc_auth WHERE report NOT IN (SELECT id FROM dmarc_reports)')).length,
      0,
    )
    const f = await store.purge(NOW + 500)
    assert.equal(f.failures, 495)
    assert.equal((await store.failures('fail.example', 2000)).length, 505)
  })
})
