import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { AdminApi, SessionStore, SqlKeyValueStore, WebAuth } from '#auth'
import type { DomainName, TenantId } from 'haraka/core'
import { createDmarcStore, type DmarcStore } from '../../src/dmarc/store.ts'
import { parseReportXml } from '../../src/dmarc/report-xml.ts'
import { authenticator, type Fixture, fixture } from '../auth/support.ts'
import { xmlFixture } from './support.ts'

const NOW = 1_767_225_600_000 + 5 * 86_400_000
let f: Fixture
let api: AdminApi
let store: DmarcStore
let withStore = true
let intake = true
const tokens: Record<string, string> = {}
let reportId = ''

before(async () => {
  f = await fixture()
  const kv = new SqlKeyValueStore(f.db)
  const sessions = new SessionStore({ kv, idleMs: 3_600_000, absoluteMs: 86_400_000 })
  const { auth } = authenticator(f.dir, { tokens: [sessions.verifier()] })
  store = createDmarcStore(f.db, () => NOW)
  api = new AdminApi({
    directory: f.dir,
    webAuth: new WebAuth({ authenticator: auth, sessions, kv }),
    dmarc: () => (withStore ? store : undefined),
    dmarcIntake: () => intake,
  })
  const admin = f.dir.admin
  await admin.upsertTenant({ id: 'acme' as TenantId, name: 'Acme' })
  await admin.upsertTenant({ id: 'other' as TenantId, name: 'Other' })
  await admin.upsertDomain({ name: 'acme.example' as DomainName, tenant: 'acme' as TenantId, kind: 'local' })
  await admin.upsertDomain({ name: 'other.example' as DomainName, tenant: 'other' as TenantId, kind: 'local' })
  for (const [name, tenant, roles, email] of [
    ['root', null, ['operator'], 'root@example.com'],
    ['ta', 'acme', ['tenant-admin'], 'ta@acme.example'],
    ['user', 'acme', [], 'user@acme.example'],
  ] as const) {
    const p = await admin.upsertPrincipal({
      kind: 'individual',
      name,
      tenant: tenant as TenantId | null,
      account: null,
      emails: [email],
      disabled: false,
      roles: [...roles],
    })
    tokens[name] = (
      await sessions.create(
        { principal: p.id, username: name, credential: 'password', mechanism: 'PASSWORD' },
        'bearer',
      )
    ).token
  }
  const { report, records } = parseReportXml(xmlFixture('google'))
  await store.add({ ...report, domain: 'acme.example' }, records, {
    authenticated: true,
    receivedAt: NOW,
    filedMessageId: null,
  })
  reportId = (await store.reports('acme.example', 1)).items[0]?.id as string
})
after(() => f.close())

const call = async (who: string, method: string, path: string, body?: unknown) => {
  const res = await api.handle(
    new Request(`https://admin.example.com/api/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${tokens[who]}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  )
  const text = await res.text()
  return { status: res.status, json: text ? (JSON.parse(text) as Json) : null }
}

// biome-ignore lint/suspicious/noExplicitAny: an answer is read by path, whatever the route
type Json = Record<string, any>

const base = 'directory/domains/acme.example/dmarc'

describe('the DMARC query API', () => {
  test('summary: the operator and the tenant admin read it', async () => {
    for (const who of ['root', 'ta']) {
      const { status, json } = await call(who, 'GET', `${base}/summary?days=30`)
      assert.equal(status, 200)
      assert.equal(json?.domain, 'acme.example')
      assert.equal(json?.messages, 161)
      assert.equal(json?.alignedPercent, 98.8)
      assert.deepEqual(json?.dispositions, { none: 159, quarantine: 2, reject: 0, unknown: 0 })
      assert.equal(json?.byDay.length, 1)
    }
  })

  test('days defaults to 30 and is a whole number from 1', async () => {
    assert.equal((await call('root', 'GET', `${base}/summary`)).json?.days, 30)
    for (const days of ['0', '-1', 'x', '1.5', '99999']) {
      const r = await call('root', 'GET', `${base}/summary?days=${days}`)
      assert.equal(r.status, 400, days)
      assert.equal(r.json?.type, 'invalid-request')
    }
  })

  test('sources, with a limit', async () => {
    const all = await call('ta', 'GET', `${base}/sources?days=30`)
    assert.deepEqual(
      all.json?.items.map((s: { ip: string }) => s.ip),
      ['203.0.113.7', '2001:db8:85a3::8a2e:370:7334', '198.51.100.23'],
    )
    assert.equal((await call('ta', 'GET', `${base}/sources?limit=1`)).json?.items.length, 1)
    assert.equal((await call('ta', 'GET', `${base}/sources?limit=0`)).status, 400)
  })

  test('reports: a list, and one report with its records', async () => {
    const list = await call('ta', 'GET', `${base}/reports?limit=10`)
    assert.equal(list.json?.items.length, 1)
    assert.equal(list.json?.next, null)
    assert.equal(list.json?.items[0].org, 'google.com')
    const one = await call('ta', 'GET', `${base}/reports/${reportId}`)
    assert.equal(one.status, 200)
    assert.equal(one.json?.records.length, 3)
    assert.equal(one.json?.records[0].auth[0].kind, 'dkim')
    assert.equal((await call('ta', 'GET', `${base}/reports/nope`)).status, 404)
    assert.equal((await call('ta', 'GET', `${base}/reports?before=${reportId}`)).json?.items.length, 0)
  })

  test("another tenant's domain is a 404 for a tenant admin, as is a missing one; a user has no access", async () => {
    assert.equal((await call('ta', 'GET', 'directory/domains/other.example/dmarc/summary')).status, 404)
    assert.equal((await call('root', 'GET', 'directory/domains/other.example/dmarc/summary')).status, 200)
    assert.equal((await call('root', 'GET', 'directory/domains/missing.example/dmarc/summary')).status, 404)
    assert.equal((await call('user', 'GET', `${base}/summary`)).status, 403)
    assert.equal((await call('ta', 'POST', `${base}/summary`, {})).status, 405)
  })

  test('alerts: per domain, open only with open=1, acknowledged by POST; the dashboard lists the domains the caller administers', async () => {
    const condition = (kind: 'unreadable-report' | 'enforcement', item = '') => ({
      kind,
      severity: 'warn' as const,
      item,
      detail: { failures: 2, reason: 'bad-gzip', days: 7 },
    })
    await store.reconcile('acme.example', [condition('unreadable-report')], NOW, () => true)
    await store.reconcile('other.example', [condition('unreadable-report')], NOW, () => true)
    await store.reconcile('acme.example', [], NOW + 1, () => true)
    await store.reconcile('acme.example', [condition('enforcement')], NOW + 2, () => true)

    const all = await call('ta', 'GET', `${base}/alerts`)
    assert.equal(all.status, 200)
    assert.deepEqual(
      all.json?.items.map((a: Json) => [a.kind, a.resolvedAt]),
      [
        ['enforcement', null],
        ['unreadable-report', NOW + 1],
      ],
    )
    const open = await call('root', 'GET', `${base}/alerts?open=1`)
    assert.deepEqual(open.json?.items, [
      {
        id: open.json?.items[0].id,
        kind: 'enforcement',
        severity: 'warn',
        openedAt: NOW + 2,
        lastSeenAt: NOW + 2,
        resolvedAt: null,
        ackedAt: null,
        detail: { failures: 2, reason: 'bad-gzip', days: 7 },
      },
    ])

    const id = (open.json as Json).items[0].id as string
    assert.equal((await call('user', 'POST', `${base}/alerts/${id}/ack`)).status, 403)
    assert.equal((await call('ta', 'POST', 'directory/domains/other.example/dmarc/alerts/x/ack')).status, 404)
    assert.equal((await call('ta', 'POST', `${base}/alerts/nope/ack`)).status, 404)
    const acked = await call('ta', 'POST', `${base}/alerts/${id}/ack`)
    assert.equal(acked.status, 200)
    assert.equal(acked.json?.ackedAt, NOW)
    assert.equal(acked.json?.domain, undefined)
    assert.equal((await call('ta', 'GET', `${base}/alerts?open=1`)).json?.items[0].ackedAt, NOW)

    const mine = await call('ta', 'GET', 'directory/dmarc/alerts?open=1')
    assert.deepEqual(
      mine.json?.items.map((a: Json) => [a.domain, a.kind]),
      [['acme.example', 'enforcement']],
    )
    const every = await call('root', 'GET', 'directory/dmarc/alerts?open=1')
    assert.deepEqual(every.json?.items.map((a: Json) => [a.domain, a.kind]).sort(), [
      ['acme.example', 'enforcement'],
      ['other.example', 'unreadable-report'],
    ])
    assert.equal((await call('user', 'GET', 'directory/dmarc/alerts')).status, 403)
  })

  test('status: whether the server reads reports at all, for the operator and any tenant admin', async () => {
    for (const who of ['root', 'ta'])
      assert.deepEqual((await call(who, 'GET', 'directory/dmarc')).json, { enabled: true })
    intake = false
    try {
      assert.deepEqual((await call('ta', 'GET', 'directory/dmarc')).json, { enabled: false })
    } finally {
      intake = true
    }
    assert.equal((await call('user', 'GET', 'directory/dmarc')).status, 403)
  })

  test('without a report store (an LDAP directory) the routes are not there', async () => {
    withStore = false
    try {
      assert.equal((await call('root', 'GET', `${base}/summary`)).status, 404)
      assert.equal((await call('root', 'GET', 'directory/dmarc')).status, 404)
    } finally {
      withStore = true
    }
  })

  test('the domain switch is set by the operator and the tenant admin, listed, and cleared by leaving it out', async () => {
    const put = (who: string, body: Record<string, unknown>) => call(who, 'PUT', 'directory/domains/acme.example', body)
    assert.equal((await put('ta', { dmarcReports: true })).json?.dmarcReports, true)
    assert.equal((await call('root', 'GET', 'directory/domains/acme.example')).json?.dmarcReports, true)
    assert.equal(
      (await call('root', 'GET', 'directory/domains')).json?.items.find(
        (d: { name: string }) => d.name === 'acme.example',
      )?.dmarcReports,
      true,
    )
    assert.equal((await put('root', { kind: 'local', tenant: 'acme', dmarcReports: false })).json?.dmarcReports, false)
    assert.equal((await put('root', { kind: 'local', tenant: 'acme' })).json?.dmarcReports, undefined)
    assert.equal((await call('ta', 'PUT', 'directory/domains/other.example', { dmarcReports: true })).status, 403)
  })
})
