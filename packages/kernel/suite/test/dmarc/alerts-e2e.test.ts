import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { waitFor } from '@haraka/testing'
import type { Clock } from 'haraka/core'
import { storeMaintenanceRef } from '../../src/store-maintenance.ts'
import { type Api, apiAs, type Bed, startBed } from '../idn/support/bed.ts'
import { mailOf } from '../idn/support/jmap.ts'
import { SmtpClient } from '../idn/support/wire.ts'
import { gzipMail } from './support.ts'

/** The real suite with the server's clock under the test's hand: reports over SMTP raise alerts that the API shows and the notice mails. */
const ALICE = { username: 'alice@suite.test', password: 'alice-dev-password' }
const OPERATOR = { username: 'admin@suite.test', password: 'admin-dev-password' }
const TA = { username: 'ta@acme.test', password: 'ta-dev-password-1' }
const HOUR = 3_600_000
const until = <T>(
  check: () => T | undefined | null | false | PromiseLike<T | undefined | null | false>,
  what: string,
) => waitFor(check, what, { intervalMs: 50 })

let offset = 0
const clock: Clock = { now: () => Date.now() + offset, monotonic: () => performance.now() }
let bed: Bed
let operator: Api
let tenantAdmin: Api

// biome-ignore lint/suspicious/noExplicitAny: an answer is read by path, whatever the route
type Json = Record<string, any>
const alerts = async (who: Api, path: string): Promise<Json[]> =>
  ((await (await who.raw('GET', path)).json()) as { items: Json[] }).items

const suiteAlerts = () => alerts(operator, '/directory/domains/suite.test/dmarc/alerts?open=1')

interface Row {
  readonly ip: string
  readonly count: number
  readonly pass: boolean
  readonly disposition?: 'none' | 'quarantine' | 'reject'
}

function reportXml(domain: string, id: string, rows: readonly Row[], p = 'none'): Buffer {
  const end = Math.floor(clock.now() / 1000)
  const records = rows.map(
    (r) => `<record><row><source_ip>${r.ip}</source_ip><count>${r.count}</count><policy_evaluated>
      <disposition>${r.disposition ?? 'none'}</disposition><dkim>${r.pass ? 'pass' : 'fail'}</dkim><spf>${r.pass ? 'pass' : 'fail'}</spf>
      </policy_evaluated></row><identifiers><header_from>${domain}</header_from></identifiers></record>`,
  )
  return Buffer.from(`<?xml version="1.0"?><feedback><report_metadata><org_name>reporter.example.net</org_name>
    <email>noreply@reporter.example.net</email><report_id>${id}</report_id>
    <date_range><begin>${end - 86_400}</begin><end>${end}</end></date_range></report_metadata>
    <policy_published><domain>${domain}</domain><adkim>r</adkim><aspf>r</aspf><p>${p}</p><sp>${p}</sp><pct>100</pct></policy_published>
    ${records.join('')}</feedback>`)
}

async function send(rcpt: string, domain: string, id: string, rows: readonly Row[]): Promise<void> {
  const message = gzipMail(reportXml(domain, id, rows), { subject: `Report Domain: ${domain} Report-ID: <${id}>` })
    .toString()
    .replace('dmarc@example.com', rcpt)
  const c = await SmtpClient.connect(bed.port('mx'))
  try {
    await c.ehlo()
    assert.match((await c.cmd('MAIL FROM:<noreply@reporter.example.net>')).text, /^250 /)
    assert.match((await c.cmd(`RCPT TO:<${rcpt}>`)).text, /^250 /)
    assert.match((await c.data(message)).text, /^250 /)
  } finally {
    c.close()
  }
}

const notices = async (domain: string, title = 'DMARC alerts for') =>
  (await mailOf(bed, ALICE)).filter((m) => m.subject === `[mail.suite.test] ${title} ${domain}`)

/** After this mail is in the inbox, mail queued before it has been delivered too. */
async function drain(): Promise<void> {
  const subject = `marker ${Math.random()}`
  const c = await SmtpClient.connect(bed.port('mx'))
  try {
    await c.ehlo()
    await c.cmd('MAIL FROM:<a@example.net>')
    await c.cmd('RCPT TO:<alice@suite.test>')
    await c.data(
      `From: a@example.net\r\nTo: alice@suite.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replace(' ', '-')}@example.net>\r\n\r\nhi\r\n`,
    )
  } finally {
    c.close()
  }
  await until(async () => (await mailOf(bed, ALICE)).some((m) => m.subject === subject), 'the marker mail')
}

const login = (who: { username: string; password: string }) => apiAs(bed.url, who)

const withNotify = '[main]\nenabled=true\n[alerts]\nnotify=alice@suite.test\n'

async function start(config: string): Promise<void> {
  offset = 0
  bed = await startBed({ clock, files: { 'dmarc_reports.ini': config } })
  operator = bed.operator
  for (const d of ['suite.test', 'acme.test'])
    bed.zone.publish(`_dmarc.${d}`, 'TXT', `v=DMARC1; p=none; rua=mailto:postmaster@${d}!10m`)
  assert.equal(
    (await operator.raw('PUT', '/directory/domains/suite.test', { kind: 'local', dmarcReports: true })).status,
    200,
  )
  assert.equal((await operator.raw('PUT', '/directory/tenants/acme', { name: 'Acme' })).status, 200)
  assert.equal(
    (await operator.raw('PUT', '/directory/domains/acme.test', { kind: 'local', tenant: 'acme', dmarcReports: true }))
      .status,
    200,
  )
  const created = await operator.raw('POST', '/directory/principals', {
    name: TA.username,
    tenant: 'acme',
    emails: [TA.username],
    roles: ['tenant-admin'],
    password: TA.password,
  })
  assert.equal(created.status, 201, await created.text())
  tenantAdmin = await login(TA)
}

describe('DMARC alerts through the real server', () => {
  before(() => start(withNotify))
  after(() => bed.close())

  test('a report from a failing address opens an alert and mails the notify address once', async () => {
    assert.deepEqual(await suiteAlerts(), [])
    await send('postmaster@suite.test', 'suite.test', 'r1', [
      { ip: '203.0.113.9', count: 25, pass: false },
      { ip: '198.51.100.1', count: 100, pass: true },
    ])
    await until(async () => (await suiteAlerts()).length === 1, 'the alert')
    const [alert] = await suiteAlerts()
    assert.equal(alert?.kind, 'failing-source')
    assert.equal(alert?.severity, 'warn')
    assert.deepEqual(alert?.detail, { ip: '203.0.113.9', messages: 25, days: 7 })
    await until(async () => (await notices('suite.test')).length === 1, 'the notice')
    const [mail] = await notices('suite.test')
    assert.equal(mail?.from[0]?.email, 'MAILER-DAEMON@mail.suite.test')
    assert.match(mail?.text ?? '', /203\.0\.113\.9: 25 messages in the last 7 days failed DMARC alignment/)
    assert.match(mail?.text ?? '', /#\/domains\/suite\.test\/dmarc/)
    assert.doesNotMatch(mail?.text ?? '', /198\.51\.100\.1/)
  })

  test('a report inside the 10 minutes waits for the daily job, which opens the alert; the day has one notice', async () => {
    await send('postmaster@suite.test', 'suite.test', 'r2', [
      { ip: '198.51.100.2', count: 12, pass: true, disposition: 'quarantine' },
    ])
    await until(
      async () => (await operator.raw('GET', '/directory/domains/suite.test/dmarc/summary')).ok,
      'the summary',
    )
    await until(
      async () =>
        ((await (await operator.raw('GET', '/directory/domains/suite.test/dmarc/summary')).json()) as Json).reports ===
        2,
      'the second report',
    )
    assert.deepEqual(
      (await suiteAlerts()).map((a) => a.kind),
      ['failing-source'],
    )
    assert.ok(await bed.server.services.get(storeMaintenanceRef).gc(false))
    assert.deepEqual((await suiteAlerts()).map((a) => a.kind).sort(), ['enforcement', 'failing-source'])
    await drain()
    assert.equal((await notices('suite.test')).length, 1)
  })

  test('a day later the notice lists the open alerts that were not acknowledged', async () => {
    const [source] = (await suiteAlerts()).filter((a) => a.kind === 'failing-source')
    const ack = await operator.raw('POST', `/directory/domains/suite.test/dmarc/alerts/${source?.id}/ack`)
    assert.equal(ack.status, 200)
    offset += 25 * HOUR
    operator = await login(OPERATOR)
    assert.ok(await bed.server.services.get(storeMaintenanceRef).gc(false))
    await until(async () => (await notices('suite.test')).length === 2, 'the second notice')
    const [second] = await notices('suite.test')
    assert.match(second?.text ?? '', /12 messages in the last 7 days were quarantined or rejected/)
    assert.doesNotMatch(second?.text ?? '', /203\.0\.113\.9/)
    assert.equal((await suiteAlerts()).find((a) => a.kind === 'failing-source')?.ackedAt !== null, true)
    await drain()
    assert.equal((await notices('suite.test')).length, 2)
  })

  test("the notice is in the domain's language", async () => {
    assert.equal(
      (
        await operator.raw('PUT', '/directory/domains/suite.test', {
          kind: 'local',
          dmarcReports: true,
          language: 'fr-CA',
        })
      ).status,
      200,
    )
    offset += 25 * HOUR
    operator = await login(OPERATOR)
    await send('postmaster@suite.test', 'suite.test', 'r4', [{ ip: '203.0.113.55', count: 21, pass: false }])
    assert.ok(await bed.server.services.get(storeMaintenanceRef).gc(false))
    await until(async () => (await notices('suite.test', 'Alertes DMARC pour')).length === 1, 'the French notice')
    const [mail] = await notices('suite.test', 'Alertes DMARC pour')
    assert.match(
      mail?.text ?? '',
      /203\.0\.113\.55\u00a0: 21 messages des 7 derniers jours ont échoué à l’alignement DMARC/,
    )
  })

  test('a tenant admin lists the alerts of its own domains; the operator lists all', async () => {
    offset += HOUR
    tenantAdmin = await login(TA)
    operator = await login(OPERATOR)
    await send('postmaster@acme.test', 'acme.test', 'a1', [{ ip: '203.0.113.50', count: 30, pass: false }])
    await until(
      async () => (await alerts(tenantAdmin, '/directory/dmarc/alerts?open=1')).length === 1,
      'the tenant alert',
    )
    assert.deepEqual(
      (await alerts(tenantAdmin, '/directory/dmarc/alerts?open=1')).map((a) => [a.domain, a.kind]),
      [['acme.test', 'failing-source']],
    )
    const every = await alerts(operator, '/directory/dmarc/alerts?open=1')
    assert.deepEqual(every.map((a) => [a.domain, a.kind]).sort(), [
      ['acme.test', 'failing-source'],
      ['suite.test', 'enforcement'],
      ['suite.test', 'failing-share'],
      ['suite.test', 'failing-source'],
      ['suite.test', 'failing-source'],
    ])
    assert.equal((await tenantAdmin.raw('GET', '/directory/domains/suite.test/dmarc/alerts')).status, 404)
    const own = await alerts(tenantAdmin, '/directory/domains/acme.test/dmarc/alerts?open=1')
    assert.equal(
      (await tenantAdmin.raw('POST', `/directory/domains/acme.test/dmarc/alerts/${own[0]?.id}/ack`)).status,
      200,
    )
  })

  test('with the domain switch off the alerts close and later reports raise none', async () => {
    assert.equal(
      (await operator.raw('PUT', '/directory/domains/suite.test', { kind: 'local', dmarcReports: false })).status,
      200,
    )
    await send('postmaster@suite.test', 'suite.test', 'r3', [{ ip: '203.0.113.77', count: 90, pass: false }])
    assert.ok(await bed.server.services.get(storeMaintenanceRef).gc(false))
    assert.deepEqual(await suiteAlerts(), [])
    await drain()
    assert.equal((await notices('suite.test')).length, 2)
  })
})

describe('without addresses in notify', () => {
  before(() => start('[main]\nenabled=true\n'))
  after(() => bed.close())

  test('the alert opens and no mail goes out', async () => {
    await send('postmaster@suite.test', 'suite.test', 'n1', [{ ip: '203.0.113.9', count: 25, pass: false }])
    await until(async () => (await suiteAlerts()).length === 1, 'the alert')
    assert.ok(await bed.server.services.get(storeMaintenanceRef).gc(false))
    await drain()
    assert.deepEqual(await notices('suite.test'), [])
  })
})
