import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { migrate, openSqliteDb, SqlDirectory } from '#auth'
import { createConfigLoader } from '@haraka/config/schema'
import { createDmarcService } from '../../src/dmarc/service.ts'
import { parseReportXml } from '../../src/dmarc/report-xml.ts'
import { logger } from '../deliver/support/harness.ts'
import { xmlFixture } from './support.ts'

const DAY = 86_400_000
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-dmarc-service-'))
const db = openSqliteDb(':memory:')
const { log } = logger()
const loader = createConfigLoader({ kind: 'directory', dir, watch: false }, log)
const services = { find: () => undefined, get: () => undefined } as never

before(async () => {
  fs.writeFileSync(path.join(dir, 'dmarc_reports.ini'), '[main]\nkeep_days=10\n')
  await migrate(db)
})
after(async () => {
  await loader.close()
  await db.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('purge removes what ended before keep_days, by the clock it is given or the system clock', async () => {
  const now = Date.now()
  const service = await createDmarcService({ config: loader, log, services }, db, new SqlDirectory({ db }), () => now)
  const { report, records } = parseReportXml(xmlFixture('google'))
  const received = { authenticated: false, receivedAt: now, filedMessageId: null }
  await service.store.add({ ...report, reportId: 'old', end: now - 11 * DAY }, records, received)
  await service.store.add({ ...report, reportId: 'new', end: now - 9 * DAY }, records, received)
  assert.deepEqual(await service.purge(), { reports: 1, failures: 0, alerts: 0 })
  assert.deepEqual(await service.purge(), { reports: 0, failures: 0, alerts: 0 })
  assert.deepEqual(
    (await service.store.reports('example.com', 10)).items.map((r) => r.reportId),
    ['new'],
  )
  await service.store.add({ ...report, reportId: 'older', end: now - 11 * DAY }, records, received)
  const system = await createDmarcService({ config: loader, log, services }, db, new SqlDirectory({ db }))
  assert.deepEqual(await system.purge(), { reports: 1, failures: 0, alerts: 0 })
})
