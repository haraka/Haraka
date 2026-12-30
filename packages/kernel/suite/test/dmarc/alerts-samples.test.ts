import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import type { DomainName } from 'haraka/core'
import { createAlertEngine } from '../../src/dmarc/alerts.ts'
import { parseDmarcReportMail } from '../../src/dmarc/parse.ts'
import { createDmarcStore } from '../../src/dmarc/store.ts'
import { type Fixture, fixture, testLog } from '../auth/support.ts'
import { emlFiles } from './support.ts'

const HOUR = 3_600_000
const defaults = {
  fail_source_messages: 20,
  fail_share_percent: 25,
  fail_share_min_messages: 50,
  enforce_messages: 10,
  stopped_days: 3,
  notify: [],
}
let f: Fixture

before(async () => {
  f = await fixture()
})
after(() => f.close())

// DMARC_SAMPLES: a directory of real reports (p=none, about 9% failing from single-message gateway addresses)
test('the real reports raise no alert with the defaults', { skip: !process.env.DMARC_SAMPLES }, async () => {
  let now = 0
  const store = createDmarcStore(f.db, () => now)
  const parsed = []
  for (const file of emlFiles(process.env.DMARC_SAMPLES)) {
    const r = await parseDmarcReportMail(file.raw)
    assert.ok(r.ok, file.name)
    parsed.push(r)
  }
  assert.ok(parsed.length > 0)
  const domain = parsed[0]?.report.domain as string
  await f.dir.admin.upsertDomain({ name: domain as DomainName, tenant: null, kind: 'local', dmarcReports: true })
  now = Math.max(...parsed.map((r) => r.report.end)) + HOUR
  for (const r of parsed)
    await store.add(r.report, r.records, { authenticated: true, receivedAt: now, filedMessageId: null })
  const engine = createAlertEngine({
    store,
    queries: store,
    directory: f.dir,
    log: testLog().log,
    config: () => defaults,
    now: () => now,
  })
  await engine.evaluate(domain)
  assert.deepEqual(await store.alerts([domain], false), [])
  const s = await store.summary(domain, 30)
  assert.ok((s.failing / s.messages) * 100 < defaults.fail_share_percent)
})
