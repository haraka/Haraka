import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { createHash, randomBytes } from 'node:crypto'
import { oauthServiceRef } from '#auth'
import { closedPort, waitFor } from '@haraka/testing'
import { createServer } from 'haraka'
import { reverseName } from '#onboard'
import { ApiClient, type ApiError } from '../../src/admin-ui/api.ts'
import { describeError } from '../../src/admin-ui/format.ts'
import { ListsApi, settingsFromForm, settingsProblem } from '../../src/admin-ui/lists.ts'
import { OnboardApi, sortKeys } from '../../src/admin-ui/onboard.ts'
import { parsePrometheus, summarize } from '../../src/admin-ui/metrics.ts'
import { addressText, itemState, removedText } from '../../src/admin-ui/queue.ts'
import { runSummary } from '../../src/admin-ui/retention.ts'
import { OPERATOR_REQUIRED, ServerApi } from '../../src/admin-ui/server-api.ts'
import {
  allowanceText,
  type EgressSource,
  limitsText,
  OutboundApi,
  overrideFromForm,
  warmupText,
} from '../../src/admin-ui/outbound.ts'
import { importSummary, SuppressionApi } from '../../src/admin-ui/suppression.ts'
import { groupTotal, rowTarget } from '../../src/admin-ui/bulk.ts'
import { queueStoreRef } from 'haraka/queue'
import { request } from '../../../../../conformance/server/queue/kit.ts'
import { AdminSession } from '../../src/admin-ui/session.ts'
import { OnboardingWizard, reportCounts } from '../../src/admin-ui/wizard.ts'
import { cookieFetch } from './support/http.ts'
import { ME, OPERATOR, ROUTE53_KEY, SERVER_IP, type Suite, startSuite } from './support/server.ts'
import { sendMail } from './support/smtp.ts'
import { totpNow } from './support/totp.ts'

// The clients and models against the real server (s-auth, SMTP, queue, outbound, onboard fixture), as the app runs
// them in the browser: a cookie session plus the CSRF token in memory.
let suite: Suite
let assets: string

before(async () => {
  assets = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-ui-assets-'))
  fs.writeFileSync(path.join(assets, 'index.html'), '<!doctype html><title>t</title>')
  suite = await startSuite({ assets })
})
after(async () => {
  await suite?.close()
  fs.rmSync(assets, { recursive: true, force: true })
})

const config = () => ({ authUrl: `${suite.url}/auth`, apiUrl: `${suite.url}/api/v1` })

async function signedIn(username = OPERATOR.username, password = OPERATOR.password): Promise<AdminSession> {
  const s = new AdminSession(config(), cookieFetch(suite.url))
  await s.signIn(username, password)
  assert.equal(s.state.status, 'ready', s.state.error ?? '')
  return s
}

const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

describe('session', () => {
  test('boot without a cookie is signed out; sign-in loads the principal and roles; sign-out ends it', async () => {
    const f = cookieFetch(suite.url)
    const s = new AdminSession(config(), f)
    await s.boot()
    assert.equal(s.state.status, 'signed-out')
    await s.signIn(OPERATOR.username, 'wrong-password')
    assert.equal(s.state.status, 'signed-out')
    assert.match(s.state.error ?? '', /Wrong username/)
    await s.signIn(OPERATOR.username, OPERATOR.password)
    assert.equal(s.state.access?.operator, true)
    assert.equal(s.state.principal?.name, OPERATOR.username)
    const reloaded = new AdminSession(config(), f)
    await reloaded.boot()
    assert.equal(reloaded.state.status, 'ready')
    assert.equal(reloaded.auth.csrf(), s.auth.csrf())
    assert.equal(reloaded.state.principal?.id, s.state.principal?.id)
    await s.signOut()
    assert.equal(s.state.status, 'signed-out')
    assert.equal(s.auth.current, null)
    await reloaded.directory.tenants().catch(() => undefined)
    assert.equal(reloaded.state.status, 'signed-out')
    assert.match(reloaded.state.error ?? '', /session has ended/)
    await reloaded.signOut()
    assert.equal(reloaded.state.status, 'signed-out')
  })

  test('boot reports an unreachable sign-in service', async () => {
    const down = `http://127.0.0.1:${await closedPort()}`
    const s = new AdminSession({ authUrl: `${down}/auth`, apiUrl: `${down}/api/v1` })
    await s.boot()
    assert.equal(s.state.status, 'signed-out')
    assert.equal(s.state.error, 'Cannot reach the server. Check your connection and try again.')
    await s.signIn('someone', 'password')
    assert.equal(s.state.error, 'Cannot reach the server. Check your connection and try again.')
  })

  test('an unsafe request without the CSRF token is refused even with the cookie', async () => {
    const s = await signedIn()
    const f = cookieFetch(suite.url)
    await new AdminSession(config(), f).signIn(OPERATOR.username, OPERATOR.password)
    const noToken = new ApiClient({ base: `${suite.url}/api/v1`, csrf: () => null, fetch: f })
    await assert.rejects(noToken.put('/directory/tenants/csrf-test', { name: 'x' }), (e: ApiError) => {
      assert.equal(e.status, 403)
      assert.equal(e.type, 'csrf')
      return true
    })
    const wrong = new ApiClient({ base: `${suite.url}/api/v1`, csrf: () => 'not-the-token', fetch: f })
    await assert.rejects(wrong.delete('/directory/tenants/csrf-test'), /csrf/)
    assert.equal(
      (await s.directory.tenants()).some((t) => t.id === 'csrf-test'),
      false,
    )
  })

  test('two-step sign-in, passkeys and app passwords need a sign-in in the last 5 minutes; reauth renews it', async () => {
    const op = await signedIn()
    const name = `${unique('reauth')}@admin.test`
    await op.directory.createPrincipal({ name, emails: [name], password: 'first-password' })
    const user = await signedIn(name, 'first-password')
    const reauthRequired = (e: ApiError) => e.status === 403 && e.type === 'reauth-required'
    suite.clock.freeze(Date.now() + 6 * 60_000)
    try {
      await assert.rejects(user.auth.totpSetup(), reauthRequired)
      await assert.rejects(user.auth.passkeyRegisterOptions(), reauthRequired)
      await assert.rejects(user.me.createAppPassword({ label: 'phone', scopes: [] }), reauthRequired)
      await assert.rejects(user.auth.reauth('wrong-password'), /invalid-credentials/)
      const csrf = user.auth.csrf()
      await user.auth.reauth('first-password')
      assert.equal(user.auth.csrf(), csrf)
      assert.match((await user.auth.totpSetup()).uri, /^otpauth:/)
      await user.me.createAppPassword({ label: 'phone', scopes: [] })
    } finally {
      suite.clock.run()
    }
  })

  test('TOTP: enrol, sign in with the code step, wrong code stays on it, disable', async () => {
    const op = await signedIn()
    const name = `${unique('totp')}@admin.test`
    await op.directory.createPrincipal({ name, emails: [name], password: 'first-password' })
    const user = await signedIn(name, 'first-password')
    // a stopped clock keeps the three codes inside the server's ±1 step window
    const at = Date.now()
    suite.clock.freeze(at)
    try {
      assert.equal(user.state.access?.operator, false)
      const { secret, uri } = await user.auth.totpSetup()
      assert.match(uri, /^otpauth:\/\/totp\//)
      await assert.rejects(user.auth.totpConfirm('000000'), /invalid-credentials/)
      await user.auth.totpConfirm(totpNow(secret, -1, at))
      const again = new AdminSession(config(), cookieFetch(suite.url))
      await again.signIn(name, 'first-password')
      assert.equal(again.state.status, 'totp')
      await again.submitTotp('123456')
      assert.equal(again.state.status, 'totp')
      assert.match(again.state.error ?? '', /Wrong/)
      await again.submitTotp(totpNow(secret, 0, at))
      assert.equal(again.state.status, 'ready')
      await assert.rejects(again.auth.totpSetup(), (e: ApiError) => e.type === 'totp-enrolled')
      await again.auth.totpDisable(totpNow(secret, 1, at))
      const plain = await signedIn(name, 'first-password')
      assert.equal(plain.state.status, 'ready')
      const back = new AdminSession(config(), cookieFetch(suite.url))
      await back.submitTotp('123456')
      assert.equal(back.state.status, 'signed-out')
      back.cancelTotp()
      assert.equal(back.state.status, 'signed-out')
    } finally {
      suite.clock.run()
    }
  })

  test('passkeys: options from s-auth; a forged credential is refused at registration and sign-in', async () => {
    const op = await signedIn()
    const reg = await op.auth.passkeyRegisterOptions()
    assert.equal(reg.rp.id, '127.0.0.1')
    assert.ok(reg.challenge.length > 20)
    const forged = { id: 'AAAA', response: { clientDataJSON: 'e30', attestationObject: 'oA' } }
    await assert.rejects(op.auth.passkeyRegister(forged, 'x'), (e: ApiError) => e.type === 'webauthn-invalid')
    const opts = await op.auth.passkeyLoginOptions(OPERATOR.username)
    assert.equal(opts.userVerification, 'required')
    assert.deepEqual(opts.allowCredentials, [])
    const s = new AdminSession(config(), cookieFetch(suite.url))
    let seen: string | null = null
    await s.signInWithPasskey('', async (o) => {
      seen = o.challenge
      return { id: 'AAAA', response: { clientDataJSON: 'e30', authenticatorData: 'AA', signature: 'AA' } }
    })
    assert.ok(seen)
    assert.equal(s.state.status, 'signed-out')
    assert.match(s.state.error ?? '', /Wrong/)
  })

  test('password change keeps this session and ends the others; sign out everywhere ends all (sec-auth2)', async () => {
    const op = await signedIn()
    const name = `${unique('pw')}@admin.test`
    await op.directory.createPrincipal({ name, emails: [name], password: 'first-password' })
    const a = await signedIn(name, 'first-password')
    const b = await signedIn(name, 'first-password')
    const before = a.auth.csrf()
    await assert.rejects(a.auth.changePassword('wrong', 'second-password'), /invalid-credentials/)
    await a.auth.changePassword('first-password', 'second-password')
    assert.equal(a.auth.csrf(), before, 'the session that changed it continues')
    assert.equal((await a.me.me()).name, name)
    await assert.rejects(b.me.me(), /unauthenticated/)
    assert.equal(b.state.status, 'signed-out')
    const c = await signedIn(name, 'second-password')
    await op.directory.signOutEverywhere((await c.me.me()).id)
    await assert.rejects(c.me.me(), /unauthenticated/)
    const d = await signedIn(name, 'second-password')
    const e = await signedIn(name, 'second-password')
    await d.signOutEverywhere()
    assert.equal(d.state.status, 'signed-out')
    await assert.rejects(e.me.me(), /unauthenticated/)
  })

  test('a password change or reset revokes app passwords only when asked', async () => {
    const op = await signedIn()
    const name = `${unique('pw')}@admin.test`
    const { id } = await op.directory.createPrincipal({ name, emails: [name], password: 'first-password' })
    const a = await signedIn(name, 'first-password')
    const apps = async () => (await a.me.credentials()).filter((c) => c.kind === 'app-password').length
    await a.me.createAppPassword({ label: 'phone', scopes: [] })
    await a.auth.changePassword('first-password', 'second-password')
    assert.equal(await apps(), 1)
    await a.auth.changePassword('second-password', 'third-password', { revokeAppPasswords: true })
    assert.equal(await apps(), 0)
    await a.me.createAppPassword({ label: 'phone', scopes: [] })
    await op.directory.setPassword(id, 'fourth-password')
    assert.equal((await op.directory.credentials(id)).filter((c) => c.kind === 'app-password').length, 1)
    await op.directory.setPassword(id, 'fifth-password', { revokeAppPasswords: true })
    assert.deepEqual(
      (await op.directory.credentials(id)).filter((c) => c.kind === 'app-password'),
      [],
    )
  })
})

describe('directory', () => {
  test('domains, tenants, accounts, aliases, groups, quotas, roles, disable, passwords, app passwords', async () => {
    const s = await signedIn()
    const d = s.directory
    const domain = `${unique('d')}.test`
    const tenant = unique('t')
    await d.putTenant({ id: tenant, name: 'Acme' })
    assert.ok((await d.tenants()).some((t) => t.id === tenant && t.name === 'Acme'))
    await d.putDomain({ name: domain, tenant, kind: 'local' })
    assert.deepEqual(await d.domain(domain), { name: domain, tenant, kind: 'local' })
    const alice = await d.createPrincipal({
      name: `alice@${domain}`,
      emails: [`alice@${domain}`],
      tenant,
      displayName: 'Alice',
      password: 'alice-password',
      quota: { storage: 1024 ** 3, messages: null, mailboxes: null },
    })
    assert.equal(alice.quota?.storage, 1024 ** 3)
    const admin = await d.createPrincipal({
      name: `admin@${domain}`,
      emails: [`admin@${domain}`],
      tenant,
      roles: ['tenant-admin'],
      password: 'tenant-password',
    })
    const group = await d.createPrincipal({
      kind: 'group',
      name: `team@${domain}`,
      emails: [`team@${domain}`],
      tenant,
      members: [alice.id],
    })
    assert.deepEqual(group.members, [alice.id])
    assert.deepEqual(
      (await d.members(group.id)).map((p) => p.name),
      [`alice@${domain}`],
    )
    const page = await d.principals({ kind: 'group', tenant })
    assert.deepEqual(
      page.items.map((p) => p.name),
      [`team@${domain}`],
    )
    assert.equal(
      (await d.principals({ search: 'alice@', limit: 5 })).items.some((p) => p.id === alice.id),
      true,
    )
    await d.putAlias(`sales@${domain}`, [`alice@${domain}`])
    // the domain came with its role addresses, aliases of the operator: its tenant had no admin when it was created
    assert.deepEqual(
      (await d.aliases(domain)).map((a) => [a.address, a.targets]),
      [
        [`abuse@${domain}`, [OPERATOR.username]],
        [`postmaster@${domain}`, [OPERATOR.username]],
        [`sales@${domain}`, [`alice@${domain}`]],
      ],
    )
    const updated = await d.updatePrincipal(alice.id, {
      disabled: true,
      quota: { storage: 2048, messages: 10, mailboxes: null },
    })
    assert.equal(updated.disabled, true)
    assert.equal(updated.quota?.messages, 10)
    await d.setPassword(admin.id, 'tenant-password-2')
    await assert.rejects(d.setPassword(admin.id, 'short'), (e: ApiError) => e.type === 'weak-password')
    const app = await d.createAppPassword(alice.id, { label: 'phone', scopes: ['imap'] })
    assert.ok(app.secret.length > 10)
    assert.ok((await d.credentials(alice.id)).some((c) => c.id === app.id && c.label === 'phone'))
    await d.revokeCredential(alice.id, app.id)
    assert.deepEqual(await d.masked(alice.id), [])
    await assert.rejects(d.setMaskedState(alice.id, 'nope', 'disabled'), (e: ApiError) => e.status === 404)
    assert.equal(
      (await d.credentials(alice.id)).some((c) => c.id === app.id),
      false,
    )

    // the tenant admin sees its tenant only, cannot create domains, and cannot reach operator routes
    const ta = await signedIn(`admin@${domain}`, 'tenant-password-2')
    assert.equal(ta.state.access?.tenantAdmin, true)
    assert.equal(await ta.onboard.running(), true)
    assert.deepEqual(
      (await ta.directory.domains()).map((x) => x.name),
      [domain],
    )
    assert.ok((await ta.directory.principals()).items.every((p) => p.tenant === tenant))
    await assert.rejects(
      ta.directory.putDomain({ name: `${unique('x')}.test`, tenant, kind: 'local' }),
      (e: ApiError) => e.status === 403,
    )
    await assert.rejects(ta.bans.list(), (e: ApiError) => e.status === 403)
    await assert.rejects(ta.directory.principal(s.state.principal?.id as string), (e: ApiError) => e.status === 404)
    assert.match(describeError(await ta.bans.list().catch((e) => e)), /permission/)
    const bob = await ta.directory.createPrincipal({
      name: `bob@${domain}`,
      emails: [`bob@${domain}`],
      password: 'bob-password-1',
    })
    assert.equal(bob.tenant, tenant)

    // clean-up order matters: aliases and principals before the domain and tenant
    await d.deleteAlias(`sales@${domain}`)
    for (const p of [group, alice, admin, bob]) await d.deletePrincipal(p.id)
    await d.deleteDomain(domain)
    await d.deleteTenant(tenant)
    await assert.rejects(d.domain(domain), (e: ApiError) => e.type === 'not-found')
  })

  test('self-service app passwords under /me', async () => {
    const op = await signedIn()
    const name = `${unique('me')}@admin.test`
    await op.directory.createPrincipal({ name, emails: [name], password: 'self-password' })
    const u = await signedIn(name, 'self-password')
    const created = await u.me.createAppPassword({ label: 'laptop' })
    assert.ok(created.secret)
    assert.ok((await u.me.credentials()).some((c) => c.id === created.id && c.kind === 'app-password'))
    const password = (await u.me.credentials()).find((c) => c.kind !== 'app-password')
    if (password) await assert.rejects(u.me.revoke(password.id), (e: ApiError) => e.status === 404)
    await u.me.revoke(created.id)
    assert.equal(
      (await u.me.credentials()).some((c) => c.id === created.id),
      false,
    )
    await assert.rejects(u.directory.principals(), (e: ApiError) => e.status === 403)
  })
})

describe('bans', () => {
  test('ban, list, unban, unlock', async () => {
    const s = await signedIn()
    await s.bans.ban('192.0.2.7', 600, 'test')
    await s.bans.ban('198.51.100.0/24', 60, 'range')
    const list = await s.bans.list()
    assert.ok(list.some((b) => b.target === '192.0.2.7' && b.reason === 'test' && b.until > Date.now()))
    assert.ok(list.some((b) => b.target === '198.51.100.0/24'))
    await s.bans.unban('192.0.2.7')
    await s.bans.unban('198.51.100.0/24')
    assert.equal((await s.bans.list()).length, 0)
    await assert.rejects(s.bans.unban('192.0.2.7'), (e: ApiError) => e.status === 404)
    await assert.rejects(s.bans.unlock('nobody@admin.test'), (e: ApiError) => e.status === 404)
  })
})

describe('retention', () => {
  test('status, policies, holds, runs, exports and the audit trail', async () => {
    const s = await signedIn()
    // the server's first run starts at boot, after its lease settles; it would land among this test's own entries
    await waitFor(async () => {
      const booted = await s.retention.status()
      return booted?.running === false && booted.lastRun?.trigger === 'schedule'
    }, 'the run at boot')
    const status = await s.retention.status()
    assert.equal(status?.policies, 0)
    const name = `${unique('kept')}@admin.test`
    await s.directory.createPrincipal({ name, emails: [name], password: 'first-password' })
    const policy = await s.retention.createPolicy({
      scope: { type: 'install' },
      mailbox: { type: 'role', role: 'Trash' },
      days: 30,
      archive: true,
    })
    assert.deepEqual(
      (await s.retention.policies()).map((p) => p.id),
      [policy.id],
    )
    const hold = await s.retention.placeHold({ type: 'principal', principal: name }, 'litigation')
    assert.equal(hold.createdBy, OPERATOR.username)
    assert.equal((await s.retention.releaseHold(hold.id)).releasedBy, OPERATOR.username)
    assert.equal((await s.retention.holds())[0]?.releasedAt !== null, true)
    const report = await s.retention.run(true)
    assert.match(runSummary(report), /^Would delete 0 messages \(0 B\) in \d+ accounts?$/)
    assert.equal((await s.retention.runs())[0]?.id, report.id)
    const started = await s.retention.startExport(name)
    await waitFor(
      async () => (await s.retention.exports()).find((x) => x.id === started.id)?.status !== 'running',
      'export',
    )
    await s.retention.deletePolicy(policy.id)
    const actions = (await s.retention.audit()).map((a) => a.action)
    assert.deepEqual(actions.slice(0, 6), [
      'policy-delete',
      'export',
      'run',
      'hold-release',
      'hold-create',
      'policy-create',
    ])
    await assert.rejects(s.retention.deletePolicy(policy.id), (e: ApiError) => e.status === 404)
  })
})

describe('suppression', () => {
  test('add, filter, page, remove, import and export, per tenant', async () => {
    const s = await signedIn()
    const tenant = unique('t')
    const added = await s.suppression.add(tenant, { target: 'Gone@X.test', reason: 'complaint' })
    assert.deepEqual([added.target, added.tenant, added.source], ['gone@x.test', tenant, 'admin'])
    await s.suppression.add(tenant, { target: 'y.test', reason: 'manual', expires: '2100-01-01T00:00:00Z' })
    const result = await s.suppression.import(tenant, 'target,reason\na@csv.test,bounce\nnonsense\n')
    assert.equal(importSummary(result), '1 entry added; 1 line skipped')
    assert.equal(importSummary({ added: 2, invalid: [] }), '2 entries added')
    const all = await s.suppression.list({ tenant })
    assert.deepEqual(
      all?.entries.map((e) => e.target),
      ['a@csv.test', 'gone@x.test', 'y.test'],
    )
    const complaints = await s.suppression.list({ tenant, reason: 'complaint', search: 'GONE' })
    assert.deepEqual(
      complaints?.entries.map((e) => e.target),
      ['gone@x.test'],
    )
    const after = await s.suppression.list({ tenant, after: 'gone@x.test' })
    assert.deepEqual(
      after?.entries.map((e) => e.target),
      ['y.test'],
    )
    assert.deepEqual(
      (await s.suppression.list({ tenant: '' }))?.entries.filter((e) => e.target === 'gone@x.test'),
      [],
    )
    const csv = await s.api.text(s.suppression.exportPath(tenant))
    assert.match(csv, /^target,reason,source,created,expires\r\na@csv\.test,bounce,import,/)
    await s.suppression.remove(tenant, 'gone@x.test')
    await assert.rejects(s.suppression.remove(tenant, 'gone@x.test'), (e: ApiError) => e.status === 404)
  })

  test('the list is null without the service; other errors are thrown', async () => {
    const answering = (status: number) =>
      new SuppressionApi(
        new ApiClient({
          base: '/api/v1',
          csrf: () => null,
          fetch: async () => new Response('{"error":"x"}', { status, headers: { 'content-type': 'application/json' } }),
        }),
      )
    assert.equal(await answering(404).list({ tenant: '' }), null)
    await assert.rejects(answering(500).list({ tenant: '' }), (e: ApiError) => e.status === 500)
  })
})

describe('egress and shaping', () => {
  test('sources, pools, warm-up; quarantine and restore; add and clear an override', async () => {
    const s = await signedIn()
    const v = await s.outbound.view()
    assert.ok(v)
    assert.deepEqual(
      v.sources.map((x) => x.name),
      ['ip1', 'ip2'],
    )
    assert.deepEqual(v.pools.bulk, [
      { source: 'ip1', weight: 1 },
      { source: 'ip2', weight: 3 },
    ])
    const ip2 = v.sources[1] as EgressSource
    assert.match(warmupText(ip2.warmup), /^Day \d+ of 3650: 10,000\/h, 100,000\/day$/)
    assert.match(allowanceText(ip2), /^[\d,]+ left of 100,000 today$/)
    const q = await s.outbound.quarantine('ip1', { reason: 'SBL', duration: '1h' })
    assert.equal(q.rule, 'admin')
    assert.equal((await s.outbound.view())?.sources[0]?.quarantined?.reason, 'SBL')
    assert.equal(await s.outbound.restore('ip1'), 1)
    const o = await s.outbound.addOverride(
      overrideFromForm({ action: 'throttle', source: 'ip2', site: 'google', maxConnections: '2', duration: '15m' }),
    )
    assert.deepEqual(
      (await s.outbound.view())?.overrides.map((x) => [x.id, limitsText(x.set)]),
      [[o.id, 'connections 2']],
    )
    await s.outbound.clearOverride(o.id)
    assert.deepEqual((await s.outbound.view())?.overrides, [])
    await assert.rejects(
      s.outbound.addOverride({ action: 'suspend', source: 'nope', site: 'g', duration: '1h' }),
      (e: ApiError) => e.status === 400 && /no source 'nope'/.test(e.detail ?? ''),
    )
    const name = unique('plain')
    await s.directory.createPrincipal({ name, password: 'plain-password-1' })
    const user = await signedIn(name, 'plain-password-1')
    await assert.rejects(user.outbound.restore('ip1'), (e: ApiError) => e.status === 403)
  })

  test('bulk queue: summary by campaign, pool and site; suspend, resume, retry, rebind and bounce a group', async () => {
    const s = await signedIn()
    const campaign = unique('promo')
    const queue = suite.server.services.get(queueStoreRef)
    const domain = `${unique('b')}.defer.test`
    await queue.enqueue(request({ rcpts: [`a@${domain}`, `b@${domain}`], tenant: 'acme', campaign, pool: 'bulk' }))
    await queue.enqueue(request({ rcpts: [`c@${domain}`], tenant: 'acme', campaign }))
    const mine = { campaign }
    await waitFor(async () => {
      const g = (await s.server.summary('campaign', mine)).groups[0]
      return g && g.deferred === 2 ? g : undefined
    }, 'deferred')
    assert.deepEqual(
      (await s.server.summary('pool', mine)).groups.map((g) => [g.key, groupTotal(g)]),
      [
        [null, 1],
        ['bulk', 1],
      ],
    )
    const site = (await s.server.summary('site', mine)).groups
    assert.deepEqual(
      site.map((g) => [g.key, g.domains]),
      [[`domain:${domain}`, 1]],
    )
    assert.equal(await s.server.suspend(rowTarget('campaign', campaign, {}), null), 2)
    assert.equal(await s.server.resume({ campaign }), 2)
    assert.equal(await s.server.retryTarget({ site: `domain:${domain}`, campaign }), 2)
    await waitFor(
      async () => ((await s.server.summary('campaign', mine)).groups[0]?.deferred === 2 ? true : undefined),
      'deferred',
    )
    assert.equal(await s.server.rebind({ campaign, pool: 'bulk' }, 'default'), 1)
    assert.equal(await s.server.rebind({ campaign, pool: 'default' }, null), 1)
    await assert.rejects(s.server.bounce({ campaign }, ''), (e: ApiError) => e.status === 400)
    assert.equal(await s.server.bounce({ campaign }, 'campaign cancelled'), 2)
    await waitFor(
      async () => ((await s.server.summary('campaign', mine)).groups.length === 0 ? true : undefined),
      'bounced',
    )
  })

  test('off: the view is null; a 401 is an operator-required error', async () => {
    const answering = (status: number, body: string) =>
      new OutboundApi(
        new ApiClient({
          base: '/api/v1',
          csrf: () => null,
          fetch: async () => new Response(body, { status, headers: { 'content-type': 'application/json' } }),
        }),
      )
    assert.equal(await answering(200, '{"enabled":false}').view(), null)
    await assert.rejects(answering(401, '{"error":"x"}').view(), (e: ApiError) => e.type === OPERATOR_REQUIRED)
  })
})

describe('onboarding', () => {
  test('wizard: domain → DKIM → records → doctor (missing, then ok after publishing) → done', async () => {
    const s = await signedIn()
    const w = new OnboardingWizard(s.directory, s.onboard)
    assert.equal(await w.create({ name: 'not a domain' }), false)
    assert.match(w.state.error ?? '', /not a valid domain/)
    assert.equal(await w.create({ name: '   ' }), false)
    assert.match(w.state.error ?? '', /An empty name/)
    const domain = `${unique('w')}.test`
    assert.equal(await w.create({ name: domain.toUpperCase() }), true)
    assert.deepEqual([w.state.step, w.state.domain, w.state.keys.length], ['dkim', domain, 0])
    // the wizard's domain is created through the admin API, so it comes with its role addresses
    assert.deepEqual(
      (await s.directory.aliases(domain)).map((a) => [a.address, a.targets]),
      [
        [`abuse@${domain}`, [OPERATOR.username]],
        [`postmaster@${domain}`, [OPERATOR.username]],
      ],
    )
    assert.equal(await w.showRecords(), false)
    assert.match(w.state.error ?? '', /DKIM key first/)
    assert.equal(await w.generateKey('ed25519-sha256'), true)
    assert.equal(w.state.keys[0]?.state, 'active')
    suite.zone.publish(domain, 'SOA', 'ns-1.awsdns-01.org hostmaster.example 1 300')
    suite.zone.publish(domain, 'NS', 'ns-1.awsdns-01.org')
    assert.equal(await w.showRecords(), true)
    assert.equal(w.state.step, 'records')
    assert.equal((await s.onboard.publishInfo(domain)).host.provider?.id, 'route53')
    assert.ok(w.state.records.some((r) => r.id === `dkim:${w.state.keys[0]?.selector}`))
    assert.equal(await w.check(), true)
    assert.equal(w.state.report?.ok, false)
    assert.ok((reportCounts(w.state.report as never).missing ?? 0) >= 4)
    assert.equal(w.finish(), false)
    for (const r of w.state.records) suite.zone.publish(r.name, r.type, r.value)
    suite.zone.publish(reverseName(SERVER_IP), 'PTR', ME)
    await w.check()
    assert.equal(w.state.report?.ok, true)
    assert.ok((reportCounts(w.state.report as never).ok ?? 0) >= w.state.records.length)
    w.back()
    assert.equal(w.state.step, 'records')
    w.back()
    w.back()
    assert.equal(w.state.step, 'dkim')
    assert.equal(w.finish(true), true)
    assert.equal(w.state.step, 'done')
    const resumed = new OnboardingWizard(s.directory, s.onboard)
    assert.equal(await resumed.create({ name: domain }), true)
    assert.equal(resumed.state.keys.length, 1)
    assert.equal(await resumed.resume(domain), true)
    assert.equal(await resumed.generateKey(), true)
    assert.equal(resumed.state.keys[1]?.state, 'pending')
    const stale = new OnboardingWizard(s.directory, s.onboard)
    assert.equal(await stale.generateKey(), false)
    assert.match(stale.state.error ?? '', /No domain/)
    assert.equal(await stale.resume('-bad-.test'), false)
    assert.ok(stale.state.error)
    await s.directory.deleteDomain(domain)
  })

  test('wizard: a relay or alias domain is created without the DKIM steps, and an existing one is not changed', async () => {
    const s = await signedIn()
    const [relay, alias] = [`${unique('r')}.test`, `${unique('a')}.test`]
    const w = new OnboardingWizard(s.directory, s.onboard)
    assert.equal(await w.createRouted({ name: relay, kind: 'relay' }), relay)
    assert.equal(await w.createRouted({ name: alias, kind: 'alias', aliasOf: relay }), alias)
    const made = (await s.directory.domains()).filter((d) => [relay, alias].includes(d.name))
    assert.deepEqual(Object.fromEntries(made.map((d) => [d.name, [d.kind, d.aliasOf]])), {
      [relay]: ['relay', undefined],
      [alias]: ['alias', relay],
    })
    assert.equal(w.state.step, 'domain')
    const plain = `${unique('l')}.test`
    assert.equal(await w.createRouted({ name: plain, kind: 'local' }), plain)
    assert.equal((await s.directory.domain(plain)).kind, 'local')
    assert.equal(w.state.step, 'domain')
    assert.equal(await w.createRouted({ name: relay, kind: 'alias', aliasOf: alias }), null)
    assert.match(w.state.error ?? '', /already exists/)
    assert.equal((await s.directory.domain(relay)).kind, 'relay')
    assert.equal(await w.createRouted({ name: `${unique('x')}.test`, kind: 'alias', aliasOf: 'not a domain' }), null)
    assert.match(w.state.error ?? '', /not a domain is not a valid domain name/)
    assert.equal(await w.createRouted({ name: `${unique('x')}.test`, kind: 'alias' }), null)
    assert.match(w.state.error ?? '', /empty name/)
    for (const d of [alias, relay]) await s.directory.deleteDomain(d)
  })

  test('publishing: credentials, preview with a conflict, apply, and the check sees the records', async () => {
    const s = await signedIn()
    const domain = `${unique('p')}.test`
    await s.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
    await s.onboard.generateDkim(domain)
    suite.zone.publish(domain, 'SOA', 'ns-9.awsdns-09.net hostmaster.example 1 300')
    suite.zone.publish(domain, 'NS', 'ns-9.awsdns-09.net')
    const zone = {
      id: `Z${unique('').toUpperCase()}`,
      name: domain,
      sets: [{ name: `${domain}.`, type: 'MX', ttl: 300, values: ['5 mx.elsewhere.test.'] }],
    }
    suite.route53.zones.push(zone)
    const info = await s.onboard.publishInfo(domain)
    assert.deepEqual([info.host.provider?.id, info.credentials], ['route53', null])
    await assert.rejects(
      s.onboard.saveCredentials(domain, {
        provider: 'route53',
        mode: 'keys',
        accessKeyId: 'AKIAWRONGWRONGWRONG1',
        secretAccessKey: ROUTE53_KEY.secretAccessKey,
      }),
      (e: ApiError) => e.type === 'credentials-rejected',
    )
    const saved = await s.onboard.saveCredentials(domain, { provider: 'route53', mode: 'keys', ...ROUTE53_KEY })
    assert.equal(saved.accessKeyId, 'AKIA…ITE1')
    const preview = await s.onboard.previewPublish(domain)
    assert.equal(preview.changes.find((c) => c.id === 'mx')?.kind, 'conflict')
    const result = await s.onboard.publish(domain, ['mx'])
    assert.ok(result.applied.upserts.some((u) => u.type === 'MX'))
    assert.equal(result.report.checks.find((c) => c.id === 'mx')?.status, 'ok')
    assert.equal(result.report.checks.find((c) => c.id === 'spf')?.status, 'ok')
    assert.equal((await s.onboard.latestReport(domain))?.checkedAt, result.report.checkedAt)
    const status = (await s.onboard.dnsStatus()).find((d) => d.domain === domain)
    assert.deepEqual([status?.tenant, status?.checks.some((c) => c.status === 'ok')], [null, false])
    await s.onboard.removeCredentials(domain)
    assert.equal((await s.onboard.publishInfo(domain)).credentials, null)
    await s.directory.deleteDomain(domain)
  })

  test('DKIM rotation: pending key, activation refused until published, retire, kept; RSA and Ed25519 side by side', async () => {
    const s = await signedIn()
    const domain = `${unique('k')}.test`
    await s.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
    // activation asks the zone's name servers, so the zone must exist
    suite.zone.publish(domain, 'SOA', 'ns1.example.test hostmaster.example.test 1 900')
    const first = await s.onboard.generateDkim(domain)
    assert.equal(first.state, 'active')
    assert.equal(first.bits, 2048)
    const second = await s.onboard.generateDkim(domain, 'rsa-sha256', 1024)
    assert.equal(second.state, 'pending')
    await assert.rejects(s.onboard.activateDkim(domain, second.selector), (e: ApiError) => {
      assert.equal(e.type, 'dkim-not-published')
      assert.match(describeError(e), /not visible in DNS/)
      return true
    })
    await assert.rejects(s.onboard.deleteDkim(domain, first.selector), (e: ApiError) => e.status === 409)
    suite.zone.publish(second.record.name, 'TXT', second.record.value)
    const keys = await s.onboard.activateDkim(domain, second.selector)
    assert.deepEqual(
      sortKeys(keys).map((k) => [k.selector, k.state]),
      [
        [second.selector, 'active'],
        [first.selector, 'retired'],
      ],
    )
    await assert.rejects(s.onboard.deleteDkim(domain, first.selector), (e: ApiError) => {
      assert.equal(e.type, 'key-retiring')
      assert.match(describeError(e), /may still be verified\. .*\(mail signed with .* until \d{4}-/)
      return true
    })
    const third = await s.onboard.generateDkim(domain, 'ed25519-sha256')
    await s.onboard.activateDkim(domain, third.selector, true)
    assert.deepEqual(
      sortKeys(await s.onboard.dkim(domain))
        .filter((k) => k.state === 'active')
        .map((k) => k.algorithm)
        .sort(),
      ['ed25519-sha256', 'rsa-sha256'],
    )
    assert.ok((await s.onboard.records(domain)).length > 4)
    await s.directory.deleteDomain(domain)
  })

  test('certificates: listed empty, and ordering says ACME is off', async () => {
    const s = await signedIn()
    assert.deepEqual(await s.onboard.certificates(), { certificates: [], orders: [] })
    await assert.rejects(s.onboard.orderCertificate(['mail.admin.test']), (e: ApiError) => {
      assert.equal(e.type, 'acme-disabled')
      assert.match(describeError(e), /ACME is not enabled/)
      return true
    })
    await assert.rejects(s.onboard.order('o1'), (e: ApiError) => e.status === 503)
  })
})

describe('server core', () => {
  test('readyz, metrics, queue list/detail/retry/delete, explain, stats', async () => {
    const s = await signedIn()
    const name = `${unique('q')}@admin.test`
    await s.directory.createPrincipal({ name, emails: [name], password: 'queue-password' })
    const health = await s.server.readyz()
    assert.equal(health.ready, true)
    for (const to of ['one@a.defer.test', 'two@b.defer.test'])
      await sendMail({
        port: suite.smtp.submission,
        from: name,
        to: [to],
        auth: { username: name, password: 'queue-password' },
      })
    const items = await waitFor(
      async () => {
        const { items } = await s.server.queue({ from: name })
        return items.length === 2 && items.every((it) => it.attempts > 0) && items
      },
      'both messages deferred once',
      { intervalMs: 50 },
    )
    const now = Date.now()
    assert.ok(items.every((it) => itemState(it, now) === 'deferred'))
    assert.equal(addressText(items[0]?.mailFrom), name)
    const stats = await s.server.stats()
    assert.ok(stats.items >= 2)
    assert.ok((stats.byClass.remote ?? 0) >= 2)
    const one = items.find((it) => it.destination.domain === 'a.defer.test')
    assert.ok(one)
    assert.equal((await s.server.item(one.id)).id, one.id)
    assert.equal((await s.server.queue({ domain: 'a.defer.test', state: 'deferred' }, { limit: 10 })).items.length, 1)
    assert.equal(await s.server.retry({ domain: 'a.defer.test' }), 1)
    await assert.rejects(s.server.release(one.id), (e: ApiError) => e.status === 409)
    await assert.rejects(s.server.release('no-such-item'), (e: ApiError) => e.status === 404)
    const explained = await s.server.explain(one.id)
    assert.equal(explained.id, one.id)
    assert.ok(explained.decisions.length > 0)
    await s.server.remove(one.id)
    // the retry above can start an attempt: removing an item mid-attempt applies when that attempt ends
    await waitFor(
      () =>
        s.server.item(one.id).then(
          () => false,
          (e: ApiError) => e.status === 404,
        ),
      'the removed item gone',
      { intervalMs: 50 },
    )
    await assert.rejects(s.server.remove(one.id), (e: ApiError) => e.status === 404)
    const summary = summarize(parsePrometheus(await s.server.metrics()))
    assert.ok((summary.messagesIn ?? 0) >= 2)
    assert.ok((summary.sessionsTotal ?? 0) >= 2)
    for (const it of items) await s.server.remove(it.id).catch(() => undefined)
  })
})

test('with an http.ini admin token the core routes take the operator session; without one they refuse', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-ui-token-'))
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html>')
  const locked = await startSuite({ assets: dir, adminToken: 'sekret-token' })
  try {
    const s = new AdminSession(
      { authUrl: `${locked.url}/auth`, apiUrl: `${locked.url}/api/v1` },
      cookieFetch(locked.url),
    )
    await s.signIn(OPERATOR.username, OPERATOR.password)
    assert.ok(Array.isArray((await s.server.queue()).items))
    await assert.rejects(s.server.explain('x'), (e: ApiError) => e.status === 404)
    assert.equal((await s.server.readyz()).ready, true)
    assert.ok((await s.server.metrics()).includes('haraka_sessions_total'))
    assert.equal(s.state.status, 'ready')
    const anonymous = new AdminSession(
      { authUrl: `${locked.url}/auth`, apiUrl: `${locked.url}/api/v1` },
      cookieFetch(locked.url),
    )
    await assert.rejects(anonymous.server.queue(), (e: ApiError) => e.type === OPERATOR_REQUIRED && e.status === 401)
  } finally {
    await locked.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('readyz while not ready answers the report; other errors propagate', async () => {
  const notReady = new AdminSession(
    { authUrl: '/auth', apiUrl: 'http://x/api/v1' },
    async () => new Response('booting', { status: 503 }),
  )
  assert.deepEqual(await notReady.server.readyz(), {
    live: true,
    ready: false,
    checks: [{ name: 'server', ok: false, detail: 'booting' }],
  })
  const report = {
    live: true,
    ready: false,
    checks: [
      { name: 'store', ok: false, detail: 'disk full' },
      { name: 'smtp', ok: true },
    ],
  }
  const named = new AdminSession({ authUrl: '/auth', apiUrl: 'http://x/api/v1' }, async () =>
    Response.json(report, { status: 503 }),
  )
  assert.deepEqual(await named.server.readyz(), report, 'the 503 report names the failing check')
  const probe = new AdminSession({ authUrl: '/auth', apiUrl: 'http://x/api/v1' }, async () =>
    Response.json({ ready: true }),
  )
  await assert.rejects(
    probe.server.readyz(),
    (e: ApiError) => e.type === OPERATOR_REQUIRED,
    'no checks: not an operator',
  )
  const refused = new AdminSession(
    { authUrl: '/auth', apiUrl: 'http://x/api/v1' },
    async () => new Response('operator role required\n', { status: 403 }),
  )
  await assert.rejects(refused.server.readyz(), (e: ApiError) => e.type === OPERATOR_REQUIRED && e.status === 403)
  await assert.rejects(refused.server.queue(), (e: ApiError) => e.type === OPERATOR_REQUIRED && e.status === 403)
  const broken = new AdminSession(
    { authUrl: '/auth', apiUrl: 'http://x/api/v1' },
    async () => new Response('boom', { status: 500 }),
  )
  await assert.rejects(broken.server.readyz(), (e: ApiError) => e.status === 500)
  await assert.rejects(broken.auth.session(), (e: ApiError) => e.status === 500)
})

describe('connected apps (OAuth grants)', () => {
  test('a user lists and disconnects their apps; an operator sees and revokes them too', async () => {
    const oauth = suite.server.services.get(oauthServiceRef)
    oauth.registerResource({
      path: '/mcp',
      name: 'MCP',
      scopes: { 'mail:read': 'Read mail' },
      defaultScopes: ['mail:read'],
      history: true,
    })
    const op = await signedIn()
    const user = unique('apps')
    const name = `${user}@${ME}`
    const created = await op.directory.createPrincipal({
      kind: 'individual',
      name,
      emails: [],
      password: 'apps-password-1',
    })
    const s = await signedIn(name, 'apps-password-1')
    assert.deepEqual(await s.me.grants(), [])

    // the OAuth code flow a client runs, with this user's browser session
    const redirect = 'http://127.0.0.1:1/cb'
    const reg = await fetch(`${suite.url}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Test Assistant', redirect_uris: [redirect] }),
    })
    const { client_id } = (await reg.json()) as { client_id: string }
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const browser = cookieFetch(suite.url)
    await browser('/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: suite.url },
      body: JSON.stringify({ username: name, password: 'apps-password-1' }),
    })
    const q = new URLSearchParams({
      response_type: 'code',
      client_id,
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: `${suite.url}/mcp`,
    })
    const page = await (await browser(`/oauth/authorize?${q}`)).text()
    const field = (f: string) => new RegExp(`name="${f}" value="([^"]+)"`).exec(page)?.[1] ?? ''
    const consent = await browser('/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: suite.url },
      body: new URLSearchParams({
        pending: field('pending'),
        csrf: field('csrf'),
        decision: 'allow',
        history: '30',
        scope: 'mail:read',
      }),
      redirect: 'manual',
    })
    const code = new URL(consent.headers.get('location') ?? '').searchParams.get('code') ?? ''
    const token = await fetch(`${suite.url}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id,
        redirect_uri: redirect,
      }),
    })
    assert.equal(token.status, 200)

    const mine = await s.me.grants()
    assert.deepEqual(
      mine.map((g) => [g.client, g.scopes]),
      [['Test Assistant', ['mail:read']]],
    )
    assert.equal(mine[0]?.historyDays, 30)
    const seen = await op.directory.grants(created.id)
    assert.deepEqual(
      seen.map((g) => g.id),
      [mine[0]?.id],
    )
    await op.directory.revokeGrant(created.id, mine[0]?.id ?? '')
    assert.deepEqual(await s.me.grants(), [])
    await assert.rejects(s.me.revokeGrant('nope'), (e: ApiError) => e.status === 404)
    await assert.rejects(s.directory.grants(created.id), (e: ApiError) => e.status === 403)
  })
})

describe('mailing lists', () => {
  test('a list principal becomes a mailing list; settings, subscribers and the return to a plain list', async () => {
    const s = await signedIn()
    const name = `${unique('list')}@admin.test`
    const p = await s.directory.createPrincipal({ kind: 'list', name, emails: [name] })
    await assert.rejects(s.lists.list(p.id), (e: ApiError) => e.status === 404)
    await s.lists.put(p.id, {})
    const saved = await s.lists.put(
      p.id,
      settingsFromForm({
        post: 'moderated',
        replyTo: 'sender',
        subscription: 'closed',
        subjectPrefix: '[l]',
        maxSizeMb: '2',
        owners: 'Owner@admin.test, mod@admin.test',
        moderators: '',
        archive: 'on',
        archiveAccess: 'members',
        language: 'fr-CA',
      }),
    )
    assert.deepEqual(
      [saved.post, saved.maxSize, saved.owners, saved.archive, saved.archiveAccess, saved.language],
      ['moderated', 2 * 1024 * 1024, ['owner@admin.test', 'mod@admin.test'], true, 'members', 'fr-CA'],
    )
    assert.equal((await s.lists.list(p.id)).homepage, null)
    await s.lists.put(p.id, { archiveAccess: 'public' })
    assert.equal((await s.lists.list(p.id)).homepage, `https://${ME}/lists/${name}/`)
    await assert.rejects(s.lists.put(p.id, { subjectPrefix: 'a\r\nBcc: x@y.test' }), (e: ApiError) => e.status === 400)
    const refused = async (body: Record<string, unknown>) =>
      settingsProblem(await s.lists.put(p.id, body as never).catch((e: unknown) => e))
    assert.deepEqual(await refused({ maxSize: 60 * 1024 * 1024 }), { kind: 'size', min: 1024, max: 50 * 1024 * 1024 })
    assert.deepEqual(await refused({ description: 'x'.repeat(201) }), { kind: 'text', field: 'description', max: 200 })
    assert.deepEqual(await refused({ subjectPrefix: 'x'.repeat(65) }), {
      kind: 'text',
      field: 'subjectPrefix',
      max: 64,
    })
    assert.deepEqual(await refused({ moderators: ['not an address'] }), {
      kind: 'address',
      field: 'moderators',
      address: 'not an address',
    })
    assert.deepEqual(await refused({ owners: Array.from({ length: 101 }, (_, i) => `a${i}@admin.test`) }), {
      kind: 'addresses',
      field: 'owners',
      max: 100,
    })
    assert.equal(await refused({ post: 'nobody' }), null, 'a refusal the form cannot make stays as the API words it')
    await s.lists.setSubscriber(p.id, 'far@remote.test', 'active')
    assert.deepEqual(
      (await s.lists.list(p.id)).subscribers.map((x) => [x.address, x.status]),
      [['far@remote.test', 'active']],
    )
    await s.lists.removeSubscriber(p.id, 'far@remote.test')
    await assert.rejects(s.lists.decide(p.id, 'nope', 'approve'), (e: ApiError) => e.status === 404)
    await s.lists.remove(p.id)
    await assert.rejects(s.lists.list(p.id), (e: ApiError) => e.status === 404)
    assert.deepEqual([settingsFromForm({}).maxSize, settingsFromForm({}).archive], [10 * 1024 * 1024, false])
  })

  test('a held post is listed with its sender and opens with its headers, text and attachments', async () => {
    const s = await signedIn()
    const name = `${unique('held')}@admin.test`
    const p = await s.directory.createPrincipal({ kind: 'list', name, emails: [name] })
    await s.lists.put(p.id, { post: 'moderated' })
    const sender = `${unique('writer')}@admin.test`
    await s.directory.createPrincipal({ name: sender, emails: [sender], password: 'writer-password-1' })
    await sendMail({
      port: suite.smtp.submission,
      from: sender,
      to: [name],
      auth: { username: sender, password: 'writer-password-1' },
      data: [
        `From: =?utf-8?q?J=C3=BCrgen?= <${sender}>`,
        `To: ${name}`,
        'Subject: =?utf-8?q?Read_me?=',
        'Date: Sat, 12 Dec 2026 19:49:00 +0000',
        'Message-ID: <held-1@client.test>',
        'Content-Type: multipart/mixed; boundary="b"',
        '',
        '--b',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'First line of the post.',
        '--b',
        'Content-Type: text/plain; name="notes.txt"',
        'Content-Disposition: attachment; filename="notes.txt"',
        '',
        'attached',
        '--b--',
        '.',
      ].join('\r\n'),
    })
    const [held] = await waitFor(
      async () => {
        const { held } = await s.lists.list(p.id)
        return held.length > 0 && held
      },
      'the post held',
      { intervalMs: 50 },
    )
    assert.deepEqual(
      [held?.sender, held?.senderName, held?.subject, typeof held?.size, typeof held?.receivedAt],
      [sender, 'Jürgen', 'Read me', 'number', 'number'],
    )
    const view = await s.lists.held(p.id, held?.id as string)
    assert.deepEqual(
      [view.from, view.to, view.subject, view.date, view.text, view.truncated],
      [`Jürgen <${sender}>`, name, 'Read me', 'Sat, 12 Dec 2026 19:49:00 +0000', 'First line of the post.', false],
    )
    assert.deepEqual(view.attachments, [{ name: 'notes.txt', type: 'text/plain', size: 8 }])
    await assert.rejects(s.lists.held(p.id, 'nope'), (e: ApiError) => e.status === 404)
    await s.lists.decide(p.id, held?.id as string, 'reject')
    assert.deepEqual((await s.lists.list(p.id)).held, [])
  })

  test('the lists API knows whether the lists service runs: without it every list is a 404', async () => {
    assert.equal(await (await signedIn()).lists.running(), true)
    const bare = await createServer({
      config: {
        services: ['smtp'],
        smtp: { 'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none' } },
        http: { main: { host: '127.0.0.1', port: 0 }, admin: { token: 'bare-token' } },
      },
      log: { sinks: [] },
    })
    try {
      await bare.listen()
      const operator: typeof fetch = (input, init) =>
        fetch(input, { ...init, headers: { ...init?.headers, authorization: 'Bearer bare-token' } })
      const api = new ApiClient({
        base: `http://127.0.0.1:${bare.http?.port}/api/v1`,
        csrf: () => null,
        fetch: operator,
      })
      const lists = new ListsApi(api, new ServerApi(api))
      await assert.rejects(lists.list('any'), (e: ApiError) => e.status === 404)
      assert.equal(await lists.running(), false)
    } finally {
      await bare.close()
    }
  })

  test('the onboard API knows whether the onboard service runs: without it every onboard route is a 404', async () => {
    assert.equal(await (await signedIn()).onboard.running(), true)
    const bare = await createServer({
      config: {
        services: ['smtp'],
        smtp: { 'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none' } },
        http: { main: { host: '127.0.0.1', port: 0 }, admin: { token: 'bare-token' } },
      },
      log: { sinks: [] },
    })
    try {
      await bare.listen()
      const operator: typeof fetch = (input, init) =>
        fetch(input, { ...init, headers: { ...init?.headers, authorization: 'Bearer bare-token' } })
      const api = new ApiClient({
        base: `http://127.0.0.1:${bare.http?.port}/api/v1`,
        csrf: () => null,
        fetch: operator,
      })
      const onboard = new OnboardApi(api)
      await assert.rejects(onboard.records('a.test'), (e: ApiError) => e.status === 404)
      assert.equal(await onboard.running(), false)
    } finally {
      await bare.close()
    }
  })
})

describe('queue item removal', () => {
  test('says when a removal waits for the delivery attempt under way', async () => {
    const answers = [Response.json({ pending: true }, { status: 202 }), Response.json({ removed: true })]
    const api = new ApiClient({
      base: 'http://x/api/v1',
      csrf: () => null,
      fetch: async () => answers.shift() as Response,
    })
    const server = new ServerApi(api)
    const pending = await server.remove('q1')
    assert.equal(pending, 'pending')
    assert.match(removedText(pending), /^Removal pending/)
    const removed = await server.remove('q1')
    assert.equal(removed, 'removed')
    assert.equal(removedText(removed), 'Deleted the queue item')
  })
})
