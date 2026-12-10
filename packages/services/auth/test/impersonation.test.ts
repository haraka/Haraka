import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import { after, before, describe, test } from 'node:test'
import { type AuthenticatorOptions, type Principal, plainMechanism } from '@haraka/auth'
import type { DomainName, Protocol, TenantId } from '@haraka/core'
import { authenticator, ctx, drive, type Fixture, fixture } from './support.ts'

// RFC 4616 §2: a PLAIN authzid naming another principal; allowed only by `[main] impersonation` (for imapsync).
let f: Fixture
const p: Record<string, Principal> = {}

before(async () => {
  f = await fixture()
  const admin = f.dir.admin
  await admin.upsertTenant({ id: 'acme' as TenantId, name: 'Acme' })
  await admin.upsertTenant({ id: 'other' as TenantId, name: 'Other' })
  await admin.upsertDomain({ name: 'acme.example' as DomainName, tenant: 'acme' as TenantId, kind: 'local' })
  await admin.upsertDomain({ name: 'other.example' as DomainName, tenant: 'other' as TenantId, kind: 'local' })
  await admin.upsertPrincipal({
    kind: 'shared',
    name: 'support@acme.example',
    tenant: 'acme' as TenantId,
    account: null,
    emails: ['support@acme.example'],
    disabled: false,
  })
  for (const [name, tenant, roles] of [
    ['root@example.com', null, ['operator']],
    ['ta@acme.example', 'acme', ['tenant-admin']],
    ['boss@acme.example', 'acme', ['operator']],
    ['carol@acme.example', 'acme', []],
    ['gone@acme.example', 'acme', []],
    ['dave@other.example', 'other', []],
  ] as const) {
    const principal = await admin.upsertPrincipal({
      kind: 'individual',
      name,
      tenant: tenant as TenantId | null,
      account: null,
      emails: [name],
      disabled: name.startsWith('gone'),
      roles: [...roles],
    })
    await admin.setPassword(principal.id, 'password1')
    p[name] = principal
  }
})
after(() => f.close())

const on = { policy: { impersonation: true } }

async function login(
  authzid: string,
  authcid: string,
  protocol: Protocol = 'imap',
  options: Partial<AuthenticatorOptions> = on,
) {
  const t = authenticator(f.dir, options)
  const [step] = await drive(plainMechanism(t.auth).start(ctx({ protocol })), `${authzid}\0${authcid}\0password1`)
  return { step, ...t }
}

describe('impersonation through the PLAIN authzid', () => {
  test('an operator logs in as a user on IMAP, POP3 and ManageSieve: the identity is the user', async () => {
    for (const protocol of ['imap', 'pop3', 'managesieve'] as const) {
      const { step } = await login('carol@acme.example', 'root@example.com', protocol)
      assert.equal(step?.type, 'success', protocol)
      const carol = p['carol@acme.example'] as Principal
      assert.deepEqual(step?.type === 'success' && step.identity, {
        principal: carol.id,
        account: carol.account,
        username: 'carol@acme.example',
        authzid: null,
        mechanism: 'PLAIN',
        credential: 'password',
        tenant: 'acme',
        domain: 'acme.example',
      })
    }
  })

  test('one log line names who, as whom, the protocol and the IP; the metric channel counts it', async () => {
    const seen: unknown[] = []
    const collect = (m: unknown) => seen.push(m)
    diagnostics_channel.subscribe('haraka:auth:impersonation', collect)
    try {
      const { records } = await login('carol@acme.example', 'root@example.com', 'pop3')
      const lines = records.filter((r) => /impersonat/.test(String(r.msg)))
      assert.equal(lines.length, 1)
      assert.match(
        String(lines[0]?.msg),
        /user="root@example\.com" .*impersonating="carol@acme\.example" protocol=pop3 ip=192\.0\.2\.1/,
      )
      assert.deepEqual(seen, [{ session: 'S1', protocol: 'pop3' }])
    } finally {
      diagnostics_channel.unsubscribe('haraka:auth:impersonation', collect)
    }
  })

  test('refused when impersonation is off (the default)', async () => {
    const { step, failures } = await login('carol@acme.example', 'root@example.com', 'imap', {})
    assert.deepEqual(step, { type: 'failure', reason: 'bad-credentials' })
    assert.deepEqual(
      failures.map((e) => e.username),
      ['root@example.com'],
    )
  })

  test('never on SMTP submission or HTTP: that would send or act as anyone', async () => {
    for (const protocol of ['smtp', 'lmtp', 'http'] as const) {
      const { step } = await login('carol@acme.example', 'root@example.com', protocol)
      assert.deepEqual(step, { type: 'failure', reason: 'bad-credentials' }, protocol)
    }
  })

  test('a tenant-admin acts inside its own tenant only, and never as an operator', async () => {
    assert.equal((await login('carol@acme.example', 'ta@acme.example')).step?.type, 'success')
    for (const target of ['dave@other.example', 'boss@acme.example', 'root@example.com', 'alice']) {
      const { step } = await login(target, 'ta@acme.example')
      assert.deepEqual(step, { type: 'failure', reason: 'bad-credentials' }, target)
    }
  })

  test('a plain user cannot act as another user', async () => {
    const { step } = await login('dave@other.example', 'carol@acme.example')
    assert.deepEqual(step, { type: 'failure', reason: 'bad-credentials' })
  })

  test('a disabled, shared or unknown target is refused', async () => {
    for (const target of ['gone@acme.example', 'support@acme.example', 'nobody@acme.example']) {
      const { step } = await login(target, 'root@example.com')
      assert.deepEqual(step, { type: 'failure', reason: 'bad-credentials' }, target)
    }
  })

  test('the login holds while the operator may still act as the user', async () => {
    const { step, auth } = await login('dave@other.example', 'root@example.com')
    assert.ok(step?.type === 'success')
    const dave = p['dave@other.example'] as Principal
    const root = p['root@example.com'] as Principal
    assert.equal((await auth.current(step.identity))?.id, dave.id)
    await f.dir.admin.upsertPrincipal({ ...root, roles: [] })
    assert.equal(await auth.current(step.identity), null)
    await f.dir.admin.upsertPrincipal({ ...root, disabled: true })
    assert.equal(await auth.current(step.identity), null)
    await f.dir.admin.upsertPrincipal(root)
    assert.equal((await auth.current(step.identity))?.id, dave.id)
  })
})
