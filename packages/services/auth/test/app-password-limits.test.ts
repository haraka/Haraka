import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { type AuthService, createAuthService } from '@haraka/auth'
import { createConfigLoader } from '@haraka/config/schema'
import { ServiceRegistry, type TenantId } from '@haraka/core'
import { testLog } from './support.ts'

// An app password is a device credential for mail and DAV data. It, and a session token made from it,
// must not manage the account (credentials, passkeys, TOTP, connected apps, shares) or reach the admin API.
const BASE = 'https://mail.example.com'
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-auth-apppw-'))
let svc: AuthService
let appPassword = ''
let operatorApp = ''

const send = (request: Request) => {
  const p = new URL(request.url).pathname
  const mount = svc.http
    .filter((m) => p === m.prefix || p.startsWith(`${m.prefix}/`))
    .sort((a, b) => b.prefix.length - a.prefix.length)[0]
  assert.ok(mount, `no mount for ${p}`)
  return mount.handle(request, undefined as never, { ip: '192.0.2.1', secure: true })
}
const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`
const post = (url: string, authorization: string, body: unknown = {}) =>
  send(
    new Request(`${BASE}${url}`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
const get = (url: string, authorization: string) => send(new Request(`${BASE}${url}`, { headers: { authorization } }))

before(async () => {
  const { log } = testLog()
  const config = createConfigLoader(
    {
      kind: 'objects',
      objects: {
        auth: {
          main: { scrypt_cost: 10, scram_iterations: 4096 },
          bootstrap: { operator: 'root@example.com', password: 'operator-password' },
        },
      },
      env: false,
    },
    log,
  )
  svc = await createAuthService({ config, log, services: new ServiceRegistry() }, { cwd: tmp })
  await svc.start()
  const admin = svc.directory.admin
  assert.ok(admin)
  const alice = await admin.upsertPrincipal({
    kind: 'individual',
    name: 'alice@example.com',
    tenant: null as TenantId | null,
    account: null,
    emails: ['alice@example.com'],
    disabled: false,
  })
  await admin.setPassword(alice.id, 'alice-password')
  appPassword = (await admin.createAppPassword(alice.id, 'phone', ['http', 'imap'])).secret
  const root = await svc.directory.lookup('root@example.com')
  operatorApp = (await admin.createAppPassword(root?.id as never, 'cli', [])).secret
})
after(async () => {
  await svc.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('an app password cannot manage the account', () => {
  const refusals = async (authorization: string) => {
    const statuses = {
      appPassword: (await post('/api/v1/me/app-passwords', authorization, { label: 'more' })).status,
      credentials: (await get('/api/v1/me/credentials', authorization)).status,
      passkey: (await post('/auth/webauthn/register/options', authorization)).status,
      totp: (await post('/auth/totp/setup', authorization)).status,
      grants: (await get('/api/v1/me/oauth/grants', authorization)).status,
    }
    return statuses
  }
  const forbidden = { appPassword: 403, credentials: 403, passkey: 403, totp: 403, grants: 403 }

  test('over Basic', async () => {
    assert.deepEqual(await refusals(basic('alice@example.com', appPassword)), forbidden)
    const own = await refusals(basic('alice@example.com', 'alice-password'))
    assert.deepEqual(own, { appPassword: 201, credentials: 200, passkey: 200, totp: 200, grants: 200 })
  })

  test('through a Bearer token made from it at /auth/token', async () => {
    const r = await post('/auth/token', 'none', { username: 'alice@example.com', password: appPassword })
    assert.equal(r.status, 200)
    const bearer = `Bearer ${((await r.json()) as { access_token: string }).access_token}`
    assert.deepEqual(await refusals(bearer), forbidden)
    assert.equal((await get('/auth/session', bearer)).status, 200, 'it may still see and end its own session')
    assert.equal((await post('/auth/logout', bearer)).status, 204)
  })

  test("an operator's app password does not open the admin API", async () => {
    const auth = basic('root@example.com', operatorApp)
    assert.equal((await get('/api/v1/directory/principals', auth)).status, 403)
    assert.equal((await get('/api/v1/bans', auth)).status, 403)
    assert.equal(
      (await get('/api/v1/directory/principals', basic('root@example.com', 'operator-password'))).status,
      200,
    )
  })

  test('data services opt in: verifyRequest with appPasswords', async () => {
    const request = new Request(`${BASE}/jmap/session`, {
      headers: { authorization: basic('alice@example.com', appPassword) },
    })
    const info = { ip: '192.0.2.1', secure: true }
    assert.equal((await svc.webAuth.verifyRequest(request, info)).ok, false)
    const data = await svc.webAuth.verifyRequest(request, info, undefined, { appPasswords: true })
    assert.equal(data.ok && data.identity.credential, 'app-password')
  })
})

describe('a session token keeps the limits of the credential that made it', () => {
  test('one made from an app password is not a SASL bearer token; one made from the password is', async () => {
    const token = async (password: string) => {
      const r = await post('/auth/token', 'none', { username: 'alice@example.com', password })
      return ((await r.json()) as { access_token: string }).access_token
    }
    const verifier = svc.webAuth.sessions.verifier()
    assert.equal(await verifier.verify(await token(appPassword)), null)
    assert.ok(await verifier.verify(await token('alice-password')))
  })
})
