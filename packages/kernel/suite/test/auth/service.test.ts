import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import {
  type AuthServiceSeams,
  authServiceFactory,
  createAuthService,
  credentialEventsRef,
  directoryServiceRef,
  migrate,
  openSqliteDb,
  saslServiceRef,
  SqlDirectory,
  webAuthServiceRef,
} from '#auth'
import { banServiceRef, createMemoryKv } from 'haraka/ban'
import { createConfigLoader } from '@haraka/config/schema'
import { clockServiceRef, kvServiceRef, ServiceRegistry } from 'haraka/core'
import type { ServiceFactory } from 'haraka'
import { languageOfRef, type LanguageOf } from '../../src/i18n-server.ts'
import { ctx as saslCtx, testLog } from './support.ts'
import { operatorAuthRef } from 'haraka'

// Compile-time: the factory fits haraka's ServiceFactory.
const asFactory: ServiceFactory = authServiceFactory
void asFactory

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-auth-svc-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

function context(objects: Record<string, unknown>, services = new ServiceRegistry()) {
  const { log, records } = testLog()
  const config = createConfigLoader({ kind: 'objects', objects, env: false }, log)
  return { ctx: { config, log, services }, records }
}

const fast = { scrypt_cost: 10, scram_iterations: 4096 }

test('sqlite directory by default; bootstrap operator; mounts, refs and health', async () => {
  const ac = new AbortController()
  const { ctx } = context({
    auth: {
      main: { ...fast, secret_key: 'seal' },
      bootstrap: { operator: 'Root@Example.com', password: 'operator-password' },
    },
  })
  const svc = await createAuthService({ ...ctx, signal: ac.signal }, { cwd: tmp })
  assert.ok(fs.existsSync(path.join(tmp, 'data', 'directory.sqlite')))
  await svc.start()
  await svc.start()
  const root = await svc.directory.lookup('root@example.com')
  assert.deepEqual(root?.roles, ['operator'])
  assert.deepEqual(
    svc.http.map((m) => m.prefix),
    [
      '/auth',
      '/api/v1/directory',
      '/api/v1/me',
      '/api/v1/bans',
      '/api/v1/accounts',
      '/oauth',
      '/.well-known/oauth-authorization-server',
      '/api/v1/me/oauth',
      '/api/v1/oauth',
    ],
  )
  assert.deepEqual(
    svc.provides.map((p) => p.ref.id),
    [
      saslServiceRef.id,
      directoryServiceRef.id,
      webAuthServiceRef.id,
      operatorAuthRef.id,
      credentialEventsRef.id,
      languageOfRef.id,
      'auth.oauth',
      // the report store is in the SQL directory's database
      'dmarc.reports',
      'deliver.report-intake',
      // the directory database's KV becomes every service's shared one (DAV's iMIP count, bulk-inject)
      kvServiceRef.id,
      'auth.failures',
      banServiceRef.id,
    ],
  )
  assert.deepEqual(svc.sasl.mechanisms(saslCtx()), ['SCRAM-SHA-256-PLUS', 'SCRAM-SHA-256', 'PLAIN', 'LOGIN'])
  const auth = svc.http[0] as (typeof svc.http)[number]
  const token = await auth.handle(
    new Request('https://mail.example.com/auth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'root@example.com', password: 'operator-password' }),
    }),
    undefined,
  )
  const { access_token } = (await token.json()) as { access_token: string }
  const me = await (svc.http[2] as (typeof svc.http)[number]).handle(
    new Request('https://mail.example.com/api/v1/me', { headers: { authorization: `Bearer ${access_token}` } }),
    undefined,
  )
  assert.equal(((await me.json()) as { name: string }).name, 'root@example.com')
  const bans = await (svc.http[3] as (typeof svc.http)[number]).handle(
    new Request('https://mail.example.com/api/v1/bans', { headers: { authorization: `Bearer ${access_token}` } }),
    undefined,
  )
  assert.equal(bans.status, 200)
  assert.deepEqual(svc.health(), [{ name: 'auth.directory', ok: true, detail: 'sql-sqlite' }])
  for (let i = 0; i < 12; i++)
    await svc.sasl.verifyPassword('root@example.com', 'wrong', saslCtx({ remoteIp: '203.0.113.9' }))
  assert.equal((await svc.ban?.isBanned('203.0.113.9'))?.banned, true)
  // a name with no account is never locked; a locked one refuses even the right password, as a wrong one
  for (const [name, net] of [
    ['root@example.com', '198.51.100'],
    ['ghost@example.com', '192.0.2'],
  ] as const)
    for (let i = 0; i < 32; i++)
      await svc.sasl.verifyPassword(name, 'wrong', saslCtx({ remoteIp: `${net}.${1 + (i % 4)}` }))
  assert.equal((await svc.ban?.check('192.0.2.20', 'ghost@example.com'))?.locked, undefined)
  assert.equal((await svc.ban?.check('198.51.100.20', 'root@example.com'))?.locked, true)
  const lockedOut = await svc.sasl.verifyPassword(
    'root@example.com',
    'operator-password',
    saslCtx({ remoteIp: '198.51.100.20' }),
  )
  assert.deepEqual(lockedOut, { ok: false, reason: 'bad-credentials' })
  assert.equal(await svc.ban?.unlock('ghost@example.com'), false)
  assert.equal(await svc.ban?.unlock('root@example.com'), true)
  ac.abort()
  await svc.drain(0)
  await svc.close()
})

test('i18n.ini sets the server default of the language service the auth service provides', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'lang-'))
  const run = async (
    i18n: Record<string, unknown>,
    before: (svc: Awaited<ReturnType<typeof createAuthService>>) => Promise<void> = async () => {},
  ) => {
    const { ctx } = context({
      auth: { main: fast, bootstrap: { operator: 'root@example.com', password: 'operator-password' } },
      ...i18n,
    })
    const svc = await createAuthService(ctx, { cwd: dir })
    try {
      await svc.start()
      await before(svc)
      const root = await svc.directory.lookup('root@example.com')
      const of = svc.provides.find((p) => p.ref.id === languageOfRef.id)?.impl as LanguageOf
      return await of.forPrincipal(root?.id as never)
    } finally {
      await svc.close()
    }
  }
  assert.equal(await run({}), 'en')
  assert.equal(await run({ i18n: { main: { language: 'fr-CA' } } }), 'fr-CA')
  const domain = (language: 'en' | 'fr-CA') => async (svc: Awaited<ReturnType<typeof createAuthService>>) => {
    await svc.directory.admin?.upsertDomain({ name: 'example.com' as never, tenant: null, kind: 'local', language })
  }
  assert.equal(await run({}, domain('fr-CA')), 'fr-CA', 'the domain’s language beats the server default')
  assert.equal(await run({ i18n: { main: { language: 'fr-CA' } } }, domain('en')), 'en')
})

test('the SCRAM decoy secret persists in the KV store across restarts', async () => {
  const cwd = fs.mkdtempSync(path.join(tmp, 'secret-'))
  const decoySalt = async () => {
    const { ctx } = context({ auth: { main: fast } })
    const svc = await createAuthService(ctx, { cwd })
    const ex = svc.sasl.start('SCRAM-SHA-256', saslCtx())
    const step = await ex?.step(new TextEncoder().encode('n,,n=ghost,r=abc'))
    await svc.close()
    return step?.type === 'challenge' ? new TextDecoder().decode(step.data).split(',')[1] : null
  }
  const a = await decoySalt()
  assert.ok(a?.startsWith('s='))
  assert.equal(await decoySalt(), a)
  const { ctx } = context({ auth: { main: { ...fast, server_secret: 'configured' } } })
  const svc = await createAuthService(ctx, { cwd })
  const step = await svc.sasl.start('SCRAM-SHA-256', saslCtx())?.step(new TextEncoder().encode('n,,n=ghost,r=abc'))
  assert.notEqual(step?.type === 'challenge' && new TextDecoder().decode(step.data).split(',')[1], a)
  await svc.close()
})

test('the clock service drives sessions when no now seam is given', async () => {
  let now = 1_800_000_000_000
  const services = new ServiceRegistry()
  services.provide(clockServiceRef, { now: () => now, monotonic: () => now })
  const { ctx } = context(
    {
      auth: {
        main: fast,
        kv: { backend: 'memory' },
        web: { idle: '1m' },
        bootstrap: { operator: 'clock@example.com', password: 'operator-password' },
      },
    },
    services,
  )
  const cwd = fs.mkdtempSync(path.join(tmp, 'clock-'))
  const svc = await createAuthService(ctx, { cwd })
  await svc.start()
  const login = await svc.webAuth.handle(
    new Request('https://mail.example.com/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'clock@example.com', password: 'operator-password' }),
    }),
    undefined,
    { ip: '198.51.100.7', secure: true },
  )
  assert.equal(login.status, 200)
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string
  const verify = () => svc.webAuth.verifyRequest(new Request('https://mail.example.com/', { headers: { cookie } }))
  assert.equal((await verify()).ok, true)
  now += 61_000
  assert.equal((await verify()).ok, false)
  await svc.close()
})

test('options: memory KV, shared KV service, no ban, OIDC, mechanism list', async () => {
  const seams: AuthServiceSeams = {
    directory: async () => {
      const db = openSqliteDb(':memory:')
      await migrate(db)
      return new SqlDirectory({ db, scrypt: { ln: 4, r: 8, p: 1 } })
    },
    now: () => 1_800_000_000_000,
  }
  const { ctx, records } = context({
    auth: {
      main: { mechanisms: ['PLAIN', 'GSSAPI', 'CRAM-MD5', 'OAUTHBEARER', 'XOAUTH2'], cram_md5: true },
      kv: { backend: 'memory' },
      oidc: {
        issuer: 'https://idp.example/realm/',
        audience: ['haraka'],
        jwks_uri: 'https://idp.example/jwks',
        required_scope: 'mail',
      },
      oauth: { enabled: false },
    },
    ban: { main: { enabled: false } },
  })
  const svc = await createAuthService(ctx, seams)
  assert.equal(svc.oauth, null)
  assert.deepEqual(svc.sasl.mechanisms(saslCtx()), ['PLAIN', 'CRAM-MD5', 'OAUTHBEARER', 'XOAUTH2'])
  assert.ok(records.some((r) => r.msg.includes('GSSAPI is not available')))
  assert.ok(
    records.some(
      (r) => r.level === 'warn' && /sessions are kept in memory and end when the server restarts/.test(r.msg),
    ),
  )
  assert.equal(svc.ban, null)
  assert.equal(svc.provides.length, 6)
  await svc.close()

  const noAudience = context({ auth: { kv: { backend: 'memory' }, oidc: { issuer: 'https://idp.example/realm' } } })
  await assert.rejects(createAuthService(noAudience.ctx, seams), /\[oidc\] audience is required/)

  const shared = createMemoryKv()
  const services = new ServiceRegistry()
  services.provide(kvServiceRef, shared)
  const { ctx: c2 } = context({ auth: {} }, services)
  const s2 = await createAuthService(c2, seams)
  assert.ok(await shared.get('auth:server-secret'))
  assert.equal(
    s2.provides.some((p) => p.ref === kvServiceRef),
    false,
  )
  await s2.close()
  shared.close()
})

test('a directory backend with verifyToken joins the bearer verifiers', async () => {
  const db = openSqliteDb(':memory:')
  await migrate(db)
  const dir = new SqlDirectory({ db, scrypt: { ln: 4, r: 8, p: 1 } })
  await dir.admin.upsertDomain({ name: 'example.com' as never, tenant: null, kind: 'local' })
  const p = await dir.admin.upsertPrincipal({
    kind: 'individual',
    name: 'tok',
    tenant: null,
    account: null,
    emails: [],
    disabled: false,
  })
  const withTokens = Object.assign(dir, { verifyToken: async (t: string) => (t === 'opaque' ? p.id : null) })
  const { ctx } = context({ auth: { kv: { backend: 'memory' } } })
  const svc = await createAuthService(ctx, { directory: async () => withTokens })
  const ok = await svc.webAuth.verifyRequest(new Request('https://x/', { headers: { authorization: 'Bearer opaque' } }))
  assert.equal(ok.ok && ok.principal.id, p.id)
  assert.equal(
    (await svc.webAuth.verifyRequest(new Request('https://x/', { headers: { authorization: 'Bearer other' } }))).ok,
    false,
  )
  await svc.close()
})

test('configuration errors', async () => {
  const bad = async (objects: Record<string, unknown>, seams: AuthServiceSeams = {}) => {
    const { ctx } = context(objects)
    await assert.rejects(createAuthService(ctx, { cwd: tmp, ...seams }), /auth\.ini/)
  }
  await bad({ auth: { bootstrap: { operator: 'root', password: 'pw' } } })
  await bad({ auth: { bootstrap: { operator: 'a..b@example.com', password: 'pw' } } })
  await bad({ auth: { bootstrap: { operator: 'root@example.com.', password: 'pw' } } })
  await bad({ auth: { directory: { backend: 'postgres' } } })
  await bad({ auth: { directory: { backend: 'ldap' } } })
  await bad({
    auth: {
      directory: { backend: 'ldap' },
      ldap: { url: 'ldap://127.0.0.1:1', bind_dn: 'cn=x', bind_password: 'p', base_dn: 'dc=x' },
    },
  })
  await bad({ auth: { kv: { backend: 'redis' } } })
  await bad(
    { auth: { kv: { backend: 'sql' } } },
    { directory: async () => new SqlDirectory({ db: openSqliteDb(':memory:') }) },
  )
})

test('redis KV backend and an unhealthy directory', async () => {
  const { ctx } = context({
    auth: { main: { ...fast, server_secret: 's' }, kv: { backend: 'redis', redis_url: 'redis://127.0.0.1:1' } },
  })
  const svc = await createAuthService(ctx, { cwd: fs.mkdtempSync(path.join(tmp, 'redis-')) })
  assert.ok(svc.ban)
  assert.ok(svc.provides.some((p) => p.ref === kvServiceRef))
  await svc.close()
})

test('ldap backend: auth.ini [ldap] maps to the LDAP options; an unreachable server is unhealthy', async () => {
  const caFile = path.join(tmp, 'ca.pem')
  fs.writeFileSync(caFile, 'PEM')
  const ldap = {
    url: 'ldap://127.0.0.1:1',
    start_tls: true,
    ca: caFile,
    bind_dn: 'cn=svc,dc=example,dc=com',
    bind_password: 'secret',
    base_dn: 'dc=example,dc=com',
    domains: ['example.com', 'example.net:postmaster'],
    user_filter: '(uid={login})',
    address_filter: '(mail={address})',
    group_filter: '(member={dn})',
    principal_filter: '(objectClass=*)',
    disabled_filter: 'none',
    email_attributes: ['mail'],
    timeout: '200ms',
  }
  const { ctx } = context({ auth: { directory: { backend: 'ldap' }, ldap, kv: { backend: 'memory' } } })
  const { authConfigSchema, ldapOptions } = await import('#auth')
  const cfg = (await ctx.config.load('auth.ini', authConfigSchema)).current().value
  const opts = await ldapOptions(cfg as never, tmp)
  assert.deepEqual(opts.domains, ['example.com', { name: 'example.net', catchAll: 'postmaster' }])
  assert.equal(opts.disabledFilter, null)
  assert.deepEqual(opts.attributes, { emails: ['mail'] })
  assert.deepEqual(opts.tlsOptions, { ca: ['PEM'] })
  assert.equal(opts.cacheSize, 20_000)
  const plain = await ldapOptions(
    {
      ...cfg,
      ldap: {
        ...cfg.ldap,
        ca: null,
        disabled_filter: '(x=1)',
        email_attributes: [],
        user_filter: null,
        address_filter: null,
        group_filter: null,
        principal_filter: null,
        cache_size: 50,
      },
    } as never,
    tmp,
  )
  assert.equal(plain.cacheSize, 50)
  assert.equal(plain.disabledFilter, '(x=1)')
  assert.equal(plain.tlsOptions, undefined)
  assert.equal(plain.userFilter, undefined)
  const svc = await createAuthService(ctx, { cwd: tmp })
  assert.equal(svc.directory.capabilities.write, false)
  await svc.start()
  assert.equal(svc.health()[0]?.ok, false)
  await svc.close()
})

test('bootstrap accounts file: domains, accounts with aliases, roles; ctx.root resolves the path', async () => {
  const root = fs.mkdtempSync(path.join(tmp, 'root-'))
  fs.mkdirSync(path.join(root, 'config'))
  fs.writeFileSync(
    path.join(root, 'config', 'accounts.json'),
    JSON.stringify({
      domains: ['suite.test', 'other.test'],
      accounts: [
        { login: 'alice@suite.test', password: 'alice-dev-password', aliases: ['postmaster@suite.test'] },
        { login: 'bob', password: 'bob-dev-password', aliases: ['bob@extra.test'], roles: ['tenant-admin'] },
      ],
    }),
  )
  const { ctx } = context({ auth: { main: fast, bootstrap: { accounts: 'config/accounts.json' } } })
  const svc = await createAuthService({ ...ctx, root })
  await svc.start()
  const alice = await svc.directory.lookup('alice@suite.test')
  assert.deepEqual(alice?.emails, ['alice@suite.test', 'postmaster@suite.test'])
  assert.equal((await svc.directory.resolveAddress('postmaster@suite.test')).type, 'principal')
  assert.ok(await svc.directory.domain('other.test'))
  assert.ok(await svc.directory.domain('extra.test'))
  assert.deepEqual((await svc.directory.lookup('bob'))?.roles, ['tenant-admin'])
  assert.equal((await svc.sasl.verifyPassword('alice@suite.test', 'alice-dev-password', saslCtx())).ok, true)
  // nobody here is an operator, so the new domains get nobody to point role addresses at
  assert.deepEqual(await svc.directory.admin?.listAliases({}), [])
  await svc.close()
  const { service } = await import('#auth')
  assert.equal(service, authServiceFactory)
})

/** The aliases of a directory bootstrapped from `config/auth.ini`-style objects in `dir`; `[address, targets]`. */
async function bootstrappedAliases(dir: string, bootstrap: object): Promise<string[][]> {
  const { ctx } = context({ auth: { main: fast, bootstrap } })
  const svc = await createAuthService({ ...ctx, root: dir })
  await svc.start()
  const aliases = (await svc.directory.admin?.listAliases({})) ?? []
  await svc.close()
  return aliases.map((a) => [a.address, ...a.targets])
}

test('bootstrap: a domain it creates gets postmaster@ and abuse@, aliases of the [bootstrap] operator', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'roles-'))
  fs.mkdirSync(path.join(dir, 'config'))
  fs.writeFileSync(
    path.join(dir, 'config', 'accounts.json'),
    JSON.stringify({
      domains: ['suite.test', 'other.test'],
      accounts: [
        { login: 'alice@suite.test', password: 'alice-dev-password', aliases: ['postmaster@suite.test'] },
        { login: 'bob', password: 'bob-dev-password', aliases: ['bob@extra.test'] },
      ],
    }),
  )
  assert.deepEqual(
    await bootstrappedAliases(dir, {
      operator: 'root@suite.test',
      password: 'operator-password',
      accounts: 'config/accounts.json',
    }),
    [
      ['abuse@extra.test', 'root@suite.test'],
      ['abuse@other.test', 'root@suite.test'],
      // postmaster@suite.test is alice's address already: an account's address is never replaced
      ['abuse@suite.test', 'root@suite.test'],
      ['postmaster@extra.test', 'root@suite.test'],
      ['postmaster@other.test', 'root@suite.test'],
    ],
  )
})

test('bootstrap without [bootstrap] operator: the role addresses point at the first operator among the accounts', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'roles-op-'))
  fs.mkdirSync(path.join(dir, 'config'))
  fs.writeFileSync(
    path.join(dir, 'config', 'accounts.json'),
    JSON.stringify({
      domains: ['suite.test'],
      accounts: [
        { login: 'zed@suite.test', password: 'zed-password', roles: ['operator'] },
        { login: 'amy@suite.test', password: 'amy-password', roles: ['operator'] },
      ],
    }),
  )
  assert.deepEqual(await bootstrappedAliases(dir, { accounts: 'config/accounts.json' }), [
    ['abuse@suite.test', 'amy@suite.test'],
    ['postmaster@suite.test', 'amy@suite.test'],
  ])
})

// smtp.ini nodes > 0: every worker starts its auth service on the same empty directory at once
test('bootstrap by two processes on one empty directory: one seeds it, the other starts once it is seeded', async () => {
  const root = fs.mkdtempSync(path.join(tmp, 'race-'))
  fs.mkdirSync(path.join(root, 'config'))
  const accounts = Array.from({ length: 6 }, (_, i) => ({ login: `user${i}@suite.test`, password: `password-${i}` }))
  fs.writeFileSync(path.join(root, 'config', 'accounts.json'), JSON.stringify({ accounts }))
  const auth = {
    main: fast,
    bootstrap: { accounts: 'config/accounts.json', operator: 'admin@suite.test', password: 'pw' },
  }
  const [a, b] = await Promise.all([1, 2].map(() => createAuthService({ ...context({ auth }).ctx, root })))
  // whichever started first serves every seeded account as soon as its start resolves
  const seen = await Promise.all(
    [a, b].map(async (svc) => {
      await svc?.start()
      return svc?.directory.lookup('user5@suite.test')
    }),
  )
  assert.deepEqual(
    seen.map((p) => p?.emails),
    [['user5@suite.test'], ['user5@suite.test']],
  )
  assert.deepEqual((await a?.directory.lookup('admin@suite.test'))?.roles, ['operator'])
  await Promise.all([a?.close(), b?.close()])
})

test('an [ldap] url next to the internal directory routes its domains to LDAP', async () => {
  const { ctx } = context({
    auth: {
      main: fast,
      kv: { backend: 'memory' },
      ldap: {
        url: 'ldap://127.0.0.1:1',
        bind_dn: 'cn=x',
        bind_password: 'x',
        base_dn: 'dc=x',
        domains: ['corp.example:postmaster'],
        timeout: '200ms',
      },
    },
  })
  const svc = await createAuthService(ctx, { cwd: fs.mkdtempSync(path.join(tmp, 'routed-')) })
  assert.match(svc.directory.name, /^routed\(/)
  await assert.rejects(svc.directory.lookup('x@corp.example'))
  assert.equal(await svc.directory.lookup('x@example.com'), null)
  await svc.close()
})

test('workers starting together on a new KV store key their SCRAM decoys alike', async () => {
  const shared = createMemoryKv()
  const services = new ServiceRegistry()
  services.provide(kvServiceRef, shared)
  const directory = async () => {
    const db = openSqliteDb(':memory:')
    await migrate(db)
    return new SqlDirectory({ db, scrypt: { ln: 4, r: 8, p: 1 } })
  }
  const start = () => createAuthService(context({ auth: { main: fast } }, services).ctx, { directory })
  const workers = await Promise.all([start(), start(), start()])
  const salts = await Promise.all(
    workers.map(async (svc) => {
      const step = await svc.sasl.start('SCRAM-SHA-256', saslCtx())?.step(new TextEncoder().encode('n,,n=ghost,r=abc'))
      return step?.type === 'challenge' ? new TextDecoder().decode(step.data).split(',')[1] : null
    }),
  )
  assert.ok(salts[0]?.startsWith('s='))
  assert.deepEqual(salts, [salts[0], salts[0], salts[0]])
  for (const svc of workers) await svc.close()
  shared.close()
})
