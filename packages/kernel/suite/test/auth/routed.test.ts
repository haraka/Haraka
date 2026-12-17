import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DirectoryError, migrate, openSqliteDb, routedDirectory, SqlDirectory } from '#auth'
import type { AccountId, DomainName, PrincipalId } from 'haraka/core'

async function directory(domain: string, user: string, password: string) {
  const db = openSqliteDb(':memory:')
  await migrate(db)
  const dir = new SqlDirectory({ db, scrypt: { ln: 4, r: 8, p: 1 }, scramIterations: 4096 })
  await dir.admin.upsertDomain({ name: domain as DomainName, tenant: null, kind: 'local' })
  const p = await dir.admin.upsertPrincipal({
    kind: 'individual',
    name: `${user}@${domain}`,
    tenant: null,
    account: null,
    emails: [`${user}@${domain}`],
    disabled: false,
  })
  await dir.admin.setPassword(p.id, password)
  return { dir, p, db }
}

test('routes logins, addresses and domains by domain; credentials go to the owning backend', async () => {
  const corp = await directory('corp.example', 'carol', 'carol-pw')
  const main = await directory('example.com', 'alice', 'alice-pw')
  const tokens = Object.assign(corp.dir, { verifyToken: async (t: string) => (t === 'corp-token' ? corp.p.id : null) })
  const r = routedDirectory([{ backend: tokens, domains: ['Corp.Example'] }], main.dir)
  assert.match(r.name, /^routed\(/)
  assert.deepEqual(r.capabilities, { write: true, scram: true, appPasswords: true, groups: true, subaddress: true })
  assert.equal((await r.lookup('carol@corp.example'))?.id, corp.p.id)
  assert.equal(await r.lookup('carol@example.com'), null)
  assert.equal((await r.lookup('alice@example.com'))?.id, main.p.id)
  assert.equal((await r.resolveAddress('carol+x@corp.example')).type, 'principal')
  assert.equal((await r.resolveAddress('alice@corp.example')).type, 'unknown')
  assert.equal((await r.resolveAddress('not-an-address')).type, 'unknown')
  assert.equal((await r.domain('corp.example.'))?.name, 'corp.example')
  assert.equal((await r.domain('example.com'))?.name, 'example.com')
  assert.equal(await r.separators?.('Corp.Example.'), '+')
  assert.equal(await r.separators?.('nowhere.example'), null)
  assert.equal(await r.firstDomain?.(), 'example.com')
  assert.equal(r.masked, main.dir.masked)
  assert.deepEqual(await r.verifyPassword(corp.p.id, 'carol-pw'), { ok: true, credential: 'password' })
  assert.deepEqual(await r.verifyPassword(main.p.id, 'carol-pw'), { ok: false })
  assert.deepEqual(await r.verifyPassword('p-nobody' as PrincipalId, 'x'), { ok: false })
  assert.equal((await r.scramSecrets?.(corp.p.id, 'SCRAM-SHA-256'))?.iterations, 4096)
  assert.equal(await r.scramSecrets?.('p-nobody' as PrincipalId, 'SCRAM-SHA-256'), null)
  assert.equal(await r.cramMd5?.(corp.p.id), null)
  assert.equal((await r.credentials?.(main.p.id))?.length, 2)
  assert.deepEqual(await r.credentials?.('p-nobody' as PrincipalId), [])
  assert.equal(await r.totp?.secret(main.p.id), null)
  assert.equal(await r.totp?.consume(main.p.id, 1), false)
  assert.equal((await r.principal(corp.p.id))?.name, 'carol@corp.example')
  assert.equal(await r.principal('p-nobody' as PrincipalId), null)
  const fresh = routedDirectory([{ backend: tokens, domains: ['corp.example'] }], main.dir)
  assert.equal(await fresh.verifyToken?.('corp-token', 'oauthbearer'), corp.p.id)
  assert.equal(await fresh.verifyToken?.('nope', 'oauthbearer'), null)
  assert.equal((await fresh.principal(corp.p.id))?.id, corp.p.id)
  assert.equal(r.admin, main.dir.admin)
  const readOnly = routedDirectory(
    [],
    Object.assign(Object.create(null), {
      ...main.dir,
      name: 'ro',
      capabilities: { ...main.dir.capabilities, write: false },
      admin: undefined,
    }),
  )
  assert.equal(readOnly.admin, undefined)
  // one backend that does not cut subaddresses itself leaves the cut to the delivery step
  const { subaddress: _, ...plain } = main.dir.capabilities
  const mixed = routedDirectory(
    [{ backend: Object.assign(Object.create(null), { ...corp.dir, capabilities: plain }), domains: ['corp.example'] }],
    main.dir,
  )
  assert.equal(mixed.capabilities.subaddress, false)
  assert.equal(await mixed.separators?.('corp.example'), null)
  assert.equal(readOnly.principalByAccount, undefined)
  const byAccount = routedDirectory([{ backend: corp.dir, domains: ['corp.example'] }], main.dir)
  assert.equal((await byAccount.principalByAccount?.(corp.p.account as AccountId))?.id, corp.p.id)
  assert.equal((await byAccount.principalByAccount?.(main.p.account as AccountId))?.id, main.p.id)
  assert.equal(await byAccount.principalByAccount?.('no-such-account' as AccountId), null)
  assert.deepEqual(await byAccount.verifyPassword(corp.p.id, 'carol-pw'), { ok: true, credential: 'password' })
  await corp.db.close()
  await main.db.close()
})

test("an unknown login's decoy runs at the backend its domain routes to", async () => {
  const corp = await directory('corp.example', 'carol', 'carol-pw')
  const main = await directory('example.com', 'alice', 'alice-pw')
  const decoys: string[] = []
  const spy = (name: string, dir: SqlDirectory) =>
    Object.assign(dir, {
      decoyPassword: async (login: string) => {
        decoys.push(`${name}:${login}`)
      },
    })
  const r = routedDirectory([{ backend: spy('corp', corp.dir), domains: ['corp.example'] }], spy('main', main.dir))
  await r.decoyPassword?.('nobody@corp.example', 'x')
  await r.decoyPassword?.('nobody@example.com', 'x')
  await r.decoyPassword?.('nobody', 'x')
  assert.deepEqual(decoys, ['corp:nobody@corp.example', 'main:nobody@example.com', 'main:nobody'])
  await corp.db.close()
  await main.db.close()
})

test('passkeys go to the backend that holds their principal; no token check without a backend that has one', async () => {
  const corp = await directory('corp.example', 'carol', 'carol-pw')
  const main = await directory('example.com', 'alice', 'alice-pw')
  const r = routedDirectory([{ backend: corp.dir, domains: ['corp.example'] }], main.dir)
  assert.equal(r.verifyToken, undefined)
  const store = r.webauthn
  assert.ok(store)
  const passkey = (principal: PrincipalId, id: string) => ({
    id,
    principal,
    publicKey: { kty: 'OKP', crv: 'Ed25519', x: 'AA' },
    signCount: 0,
    createdAt: 1,
  })
  await store.add(passkey(corp.p.id, 'c1'))
  await store.add(passkey(main.p.id, 'm1'))
  assert.equal((await corp.dir.webauthn.find('c1'))?.principal, corp.p.id)
  assert.equal(await main.dir.webauthn.find('c1'), null)
  assert.equal((await store.find('m1'))?.principal, main.p.id)
  assert.equal(await store.find('nope'), null)
  assert.deepEqual(
    (await store.list(corp.p.id)).map((c) => c.id),
    ['c1'],
  )
  assert.deepEqual(await store.list('p-nobody' as PrincipalId), [])
  assert.equal(await store.used('c1', 5, 2), true)
  assert.equal(await store.used('c1', 5, 3), false)
  assert.equal(await store.used('nope', 1, 1), false)
  await assert.rejects(
    store.add(passkey('p-nobody' as PrincipalId, 'x')),
    (e: unknown) => e instanceof DirectoryError && e.code === 'DIRECTORY_READ_ONLY',
  )
  const ldapLike = Object.assign(Object.create(null), {
    ...main.dir,
    principal: (id: PrincipalId) => main.dir.principal(id),
    webauthn: undefined,
  })
  assert.equal(routedDirectory([], ldapLike).webauthn, undefined)
  const mixed = routedDirectory([{ backend: corp.dir, domains: ['corp.example'] }], ldapLike).webauthn
  assert.equal((await mixed?.find('c1'))?.principal, corp.p.id)
  assert.equal(await mixed?.find('nope'), null)
  assert.equal(await mixed?.used('nope', 9, 4), false)
  await assert.rejects(
    mixed?.add(passkey(main.p.id, 'm2')) as Promise<void>,
    (e: unknown) => e instanceof DirectoryError && e.code === 'DIRECTORY_READ_ONLY',
  )
  await corp.db.close()
  await main.db.close()
})
