import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import type { DomainName } from 'haraka/core'
import { parseReportXml } from '../../src/dmarc/report-xml.ts'
import { createDmarcStore, type DmarcStore } from '../../src/dmarc/store.ts'
import { type Fixture, fixture } from '../auth/support.ts'
import { xmlFixture } from './support.ts'

const NOW = 1_767_225_600_000
let f: Fixture
let store: DmarcStore
const count = async (table: string, domain: string): Promise<number> =>
  Number((await f.db.all(`SELECT COUNT(*) AS n FROM ${table} WHERE domain = $1`, [domain]))[0]?.n)
const rows = async (table: string): Promise<number> =>
  Number((await f.db.all(`SELECT COUNT(*) AS n FROM ${table}`))[0]?.n)

before(async () => {
  f = await fixture()
  store = createDmarcStore(f.db, () => NOW)
})
after(() => f.close())

async function addReport(reported: string): Promise<void> {
  const { report, records } = parseReportXml(xmlFixture('google'))
  await store.add({ ...report, domain: reported }, records, {
    authenticated: true,
    receivedAt: NOW,
    filedMessageId: null,
  })
}

async function fill(domain: string): Promise<void> {
  await addReport(domain)
  await store.addFailure({ domain, org: null, reason: 'not a report', receivedAt: NOW })
  await f.db.run(
    `INSERT INTO dmarc_alerts (id, domain, kind, item, severity, opened_at, last_seen_at, detail)
     VALUES ($1, $2, 'stopped', '', 'warn', $3, $3, '{}')`,
    [`a-${domain}`, domain, NOW],
  )
}

describe('deleting a domain', () => {
  test('removes its reports, records, auth rows, failures and alerts', async () => {
    for (const name of ['gone.example', 'kept.example']) {
      await f.dir.admin.upsertDomain({ name: name as DomainName, tenant: null, kind: 'local', dmarcReports: true })
      await fill(name)
    }
    const [records, auth] = [await rows('dmarc_records'), await rows('dmarc_auth')]
    await f.dir.admin.deleteDomain('gone.example' as DomainName)
    for (const table of ['dmarc_reports', 'dmarc_failures', 'dmarc_alerts']) {
      assert.equal(await count(table, 'gone.example'), 0, table)
      assert.equal(await count(table, 'kept.example'), 1, table)
    }
    assert.equal(await rows('dmarc_records'), records / 2)
    assert.equal(await rows('dmarc_auth'), auth / 2)
  })

  test('removes the reports of its subdomains, but not of a subdomain that is a domain itself', async () => {
    for (const name of ['parent.example', 'own.sub.parent.example']) {
      await f.dir.admin.upsertDomain({ name: name as DomainName, tenant: null, kind: 'local', dmarcReports: true })
    }
    await fill('parent.example')
    await addReport('a.parent.example')
    await fill('own.sub.parent.example')
    await addReport('x.own.sub.parent.example')
    await f.dir.admin.deleteDomain('parent.example' as DomainName)
    assert.equal(await count('dmarc_reports', 'parent.example'), 0)
    assert.equal(await count('dmarc_reports', 'a.parent.example'), 0)
    assert.equal(await count('dmarc_reports', 'x.own.sub.parent.example'), 1)
    assert.equal(await count('dmarc_alerts', 'own.sub.parent.example'), 1)
  })

  test('a domain that does not exist leaves the data alone', async () => {
    await fill('orphan.example')
    await assert.rejects(f.dir.admin.deleteDomain('orphan.example' as DomainName), /no domain/)
    assert.equal(await count('dmarc_reports', 'orphan.example'), 1)
  })

  test('a domain still used by an address keeps its data', async () => {
    await f.dir.admin.upsertDomain({
      name: 'used.example' as DomainName,
      tenant: null,
      kind: 'local',
      dmarcReports: true,
    })
    await f.dir.admin.upsertAlias({ address: 'a@used.example', targets: ['b@used.example'], tenant: null })
    await fill('used.example')
    await assert.rejects(f.dir.admin.deleteDomain('used.example' as DomainName), /still has/)
    assert.equal(await count('dmarc_reports', 'used.example'), 1)
  })

  test('turning the switch off keeps the data', async () => {
    await f.dir.admin.upsertDomain({
      name: 'off.example' as DomainName,
      tenant: null,
      kind: 'local',
      dmarcReports: true,
    })
    await fill('off.example')
    await f.dir.admin.upsertDomain({
      name: 'off.example' as DomainName,
      tenant: null,
      kind: 'local',
      dmarcReports: false,
    })
    assert.equal(await count('dmarc_reports', 'off.example'), 1)
    assert.equal(await count('dmarc_failures', 'off.example'), 1)
  })
})
