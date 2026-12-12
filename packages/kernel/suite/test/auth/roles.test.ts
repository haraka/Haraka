import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, after, before, describe, test } from 'node:test'
import { main } from 'haraka/extension'
import type { DomainName, TenantId } from 'haraka/core'
import {
  addRoleAliases,
  AdminApi,
  type AliasInfo,
  deleteDomainWithRoleAliases,
  type DirectoryAdmin,
  type DomainInfo,
  ensureRoleAddresses,
  migrate,
  openSqliteDb,
  type Principal,
  type PrincipalRole,
  ROLE_MAILBOXES,
  roleTarget,
  ROLES_USAGE,
  runAuthCli,
  runRolesCli,
  SessionStore,
  SqlDirectory,
  SqlKeyValueStore,
  WebAuth,
} from '#auth'
import { suite } from '../../src/index.ts'
import { authenticator, type Fixture, fixture, testLog, view } from './support.ts'

const domain = (name: string, tenant: TenantId | null = null): DomainInfo => ({
  name: name as DomainName,
  tenant,
  kind: 'local',
})
const of = (a: AliasInfo) => [a.address, ...a.targets]
const individual = (
  name: string,
  roles: readonly PrincipalRole[],
  emails: string[],
  options: { tenant?: TenantId; disabled?: boolean } = {},
) =>
  ({
    kind: 'individual',
    name,
    tenant: (options.tenant ?? null) as TenantId | null,
    account: null,
    emails,
    disabled: options.disabled ?? false,
    roles,
  }) as const

describe('role addresses of a new domain', () => {
  let f: Fixture
  beforeEach(async () => (f = await fixture()))
  afterEach(() => f.close())
  const admin = (): DirectoryAdmin => f.dir.admin
  const aliases = async (name: string) =>
    (await admin().listAliases({ domain: name })).map((a) => [a.address, a.targets, a.tenant])

  test('postmaster@ and abuse@, aliases of the server’s first operator', async () => {
    await admin().upsertDomain(domain('a.test'))
    await admin().upsertPrincipal(individual('zed', ['operator'], ['zed@example.com']))
    await admin().upsertPrincipal(individual('amy', ['operator'], ['amy@example.com']))
    assert.deepEqual(await addRoleAliases(f.dir, domain('a.test')), {
      created: [
        { address: 'postmaster@a.test', targets: ['amy@example.com'], tenant: null },
        { address: 'abuse@a.test', targets: ['amy@example.com'], tenant: null },
      ],
      noAdmin: false,
    })
    assert.deepEqual(await f.dir.resolveAddress('ABUSE@a.test'), { type: 'alias', targets: ['amy@example.com'] })
  })

  test('a tenant’s domain: its first tenant-admin (a disabled one, or one without an address, is passed over), else an operator', async () => {
    const acme = 'acme' as TenantId
    const lonely = 'lonely' as TenantId
    await admin().upsertTenant({ id: acme, name: 'Acme' })
    await admin().upsertTenant({ id: lonely, name: 'Lonely' })
    await admin().upsertDomain(domain('acme.test', acme))
    await admin().upsertDomain(domain('lonely.test', lonely))
    await admin().upsertPrincipal(
      individual('aaa', ['tenant-admin'], ['aaa@acme.test'], { tenant: acme, disabled: true }),
    )
    await admin().upsertPrincipal(individual('bbb', ['tenant-admin'], [], { tenant: acme }))
    await admin().upsertPrincipal(individual('ta', ['tenant-admin'], ['ta@acme.test'], { tenant: acme }))
    await admin().upsertPrincipal(individual('zed', ['operator'], ['zed@example.com']))
    assert.equal(await roleTarget(admin(), domain('acme.test', acme)), 'ta@acme.test')
    assert.deepEqual(await aliases('acme.test'), [])
    assert.deepEqual(
      (await addRoleAliases(f.dir, domain('acme.test', acme))).created.map((a) => [a.address, a.targets, a.tenant]),
      [
        ['postmaster@acme.test', ['ta@acme.test'], acme],
        ['abuse@acme.test', ['ta@acme.test'], acme],
      ],
    )
    assert.equal(await roleTarget(admin(), domain('lonely.test', lonely)), 'zed@example.com')
    assert.deepEqual((await addRoleAliases(f.dir, domain('lonely.test', lonely))).created.map(of), [
      ['postmaster@lonely.test', 'zed@example.com'],
      ['abuse@lonely.test', 'zed@example.com'],
    ])
  })

  test('more than a page of principals: the operator is found on a later page', async () => {
    await admin().upsertDomain(domain('big.test'))
    for (let i = 0; i < 1000; i++) await admin().upsertPrincipal(individual(`u${String(i).padStart(4, '0')}`, [], []))
    await admin().upsertPrincipal(individual('zed', ['operator'], ['zed@example.com']))
    assert.equal(await roleTarget(admin(), domain('big.test')), 'zed@example.com')
  })

  test('a login name that is an address serves when the principal has no other', async () => {
    await admin().upsertDomain(domain('login.test'))
    await admin().upsertPrincipal(individual('op@login.test', ['operator'], []))
    assert.deepEqual((await addRoleAliases(f.dir, domain('login.test'))).created.map(of), [
      ['postmaster@login.test', 'op@login.test'],
      ['abuse@login.test', 'op@login.test'],
    ])
  })

  test('an address that already has a destination is left as it is: an account’s, an alias’s, a list’s, a catch-all’s', async () => {
    await admin().upsertDomain(domain('taken.test'))
    await admin().upsertPrincipal(individual('abuse', [], ['abuse@taken.test']))
    await admin().upsertAlias({ address: 'postmaster@taken.test', targets: ['someone@example.com'], tenant: null })
    assert.deepEqual(await addRoleAliases(f.dir, domain('taken.test'), { target: 'op@example.com' }), {
      created: [],
      noAdmin: false,
    })
    assert.deepEqual(await aliases('taken.test'), [['postmaster@taken.test', ['someone@example.com'], null]])
    assert.equal((await f.dir.resolveAddress('abuse@taken.test')).type, 'principal')

    // one of the two is free: only that one is made
    await admin().upsertDomain(domain('half.test'))
    await admin().upsertAlias({ address: 'postmaster@half.test', targets: ['someone@example.com'], tenant: null })
    assert.deepEqual((await addRoleAliases(f.dir, domain('half.test'), { target: 'op@example.com' })).created.map(of), [
      ['abuse@half.test', 'op@example.com'],
    ])

    await admin().upsertDomain(domain('list.test'))
    await admin().upsertPrincipal({ ...individual('staff', [], ['postmaster@list.test']), kind: 'list' })
    assert.deepEqual((await addRoleAliases(f.dir, domain('list.test'), { target: 'op@example.com' })).created.map(of), [
      ['abuse@list.test', 'op@example.com'],
    ])

    await admin().upsertDomain({ ...domain('catch.test'), catchAll: f.alice.id })
    assert.deepEqual(await addRoleAliases(f.dir, domain('catch.test'), { target: 'op@example.com' }), {
      created: [],
      noAdmin: false,
    })
    assert.deepEqual(await aliases('catch.test'), [])
  })

  test('nobody to point them at: nothing is made', async () => {
    await admin().upsertDomain(domain('alone.test'))
    assert.deepEqual(await addRoleAliases(f.dir, domain('alone.test')), { created: [], noAdmin: true })
    await admin().upsertPrincipal(individual('op', ['operator'], []))
    assert.deepEqual(await addRoleAliases(f.dir, domain('alone.test')), { created: [], noAdmin: true })
    assert.deepEqual(await aliases('alone.test'), [])
  })

  test('a directory without write access (LDAP) makes none', async () => {
    const ro = view(f.dir, { admin: undefined })
    assert.deepEqual(await addRoleAliases(ro, domain('ro.test'), { target: 'alice@example.com' }), {
      created: [],
      noAdmin: false,
    })
    assert.equal(await ensureRoleAddresses(ro), null)
  })

  test('a second run adds nothing', async () => {
    await admin().upsertDomain(domain('again.test'))
    await admin().upsertPrincipal(individual('op', ['operator'], ['op@example.com']))
    await addRoleAliases(f.dir, domain('again.test'))
    assert.deepEqual(await addRoleAliases(f.dir, domain('again.test')), { created: [], noAdmin: false })
    assert.deepEqual(await aliases('again.test'), [
      ['abuse@again.test', ['op@example.com'], null],
      ['postmaster@again.test', ['op@example.com'], null],
    ])
    assert.deepEqual(ROLE_MAILBOXES, ['postmaster', 'abuse'])
  })

  test('haraka roles ensure makes what every local domain lacks; relay and alias domains are left alone', async () => {
    await admin().upsertPrincipal(individual('op', ['operator'], ['op@example.com']))
    await admin().upsertDomain(domain('one.test'))
    await admin().upsertDomain(domain('two.test'))
    await admin().upsertDomain({ ...domain('relay.test'), kind: 'relay' })
    await admin().upsertDomain({ ...domain('alias.test'), kind: 'alias', aliasOf: 'one.test' as DomainName })
    await admin().upsertAlias({ address: 'postmaster@one.test', targets: ['someone@example.com'], tenant: null })
    await admin().upsertAlias({ address: 'postmaster@two.test', targets: ['op@example.com'], tenant: null })
    assert.deepEqual(await ensureRoleAddresses(f.dir), {
      created: [
        { address: 'postmaster@example.com', targets: ['op@example.com'], tenant: null },
        { address: 'abuse@example.com', targets: ['op@example.com'], tenant: null },
        { address: 'abuse@one.test', targets: ['op@example.com'], tenant: null },
        { address: 'abuse@two.test', targets: ['op@example.com'], tenant: null },
      ],
      noAdmin: [],
      domains: 3,
    })
    assert.deepEqual(await ensureRoleAddresses(f.dir), { created: [], noAdmin: [], domains: 3 })
    assert.deepEqual(await admin().listAliases({ domain: 'relay.test' }), [])
    assert.deepEqual(await admin().listAliases({ domain: 'alias.test' }), [])
  })

  test('haraka roles ensure reports the domains nobody administers; a directory without a local domain has none', async () => {
    assert.deepEqual(await ensureRoleAddresses(f.dir), { created: [], noAdmin: ['example.com'], domains: 1 })
    await admin().upsertDomain(domain('b.test'))
    assert.deepEqual(await ensureRoleAddresses(f.dir), {
      created: [],
      noAdmin: ['b.test', 'example.com'],
      domains: 2,
    })
    const db = openSqliteDb(':memory:')
    try {
      await migrate(db)
      assert.deepEqual(await ensureRoleAddresses(new SqlDirectory({ db })), {
        created: [],
        noAdmin: [],
        domains: 0,
      })
    } finally {
      db.close()
    }
  })

  test('deleting a domain takes its role addresses along', async () => {
    await admin().upsertPrincipal(individual('op', ['operator'], ['op@example.com']))
    await admin().upsertDomain(domain('gone.test'))
    await addRoleAliases(f.dir, domain('gone.test'))
    await deleteDomainWithRoleAliases(admin(), 'GONE.test' as DomainName)
    assert.deepEqual([await f.dir.domain('gone.test'), await admin().listAliases({ domain: 'gone.test' })], [null, []])
    // a domain that never had any
    await admin().upsertDomain(domain('plain.test'))
    await deleteDomainWithRoleAliases(admin(), 'plain.test' as DomainName)
    assert.equal(await f.dir.domain('plain.test'), null)
  })

  test('other addresses keep the domain, and its role addresses come back', async () => {
    await admin().upsertPrincipal(individual('op', ['operator'], ['op@example.com']))
    await admin().upsertDomain(domain('kept.test'))
    await addRoleAliases(f.dir, domain('kept.test'))
    const kim = (await admin().upsertPrincipal(individual('kim', [], ['kim@kept.test']))) as Principal
    await admin().upsertAlias({ address: 'sales@kept.test', targets: ['op@example.com'], tenant: null })
    await assert.rejects(deleteDomainWithRoleAliases(admin(), 'kept.test' as DomainName), {
      code: 'DIRECTORY_IN_USE',
    })
    assert.deepEqual(await aliases('kept.test'), [
      ['abuse@kept.test', ['op@example.com'], null],
      ['postmaster@kept.test', ['op@example.com'], null],
      ['sales@kept.test', ['op@example.com'], null],
    ])
    await admin().deleteAlias('sales@kept.test')
    await admin().deletePrincipal(kim.id)
    await deleteDomainWithRoleAliases(admin(), 'kept.test' as DomainName)
    assert.deepEqual([await f.dir.domain('kept.test'), await admin().listAliases({ domain: 'kept.test' })], [null, []])
  })

  test('a domain that is not there is refused as before', async () => {
    await assert.rejects(deleteDomainWithRoleAliases(admin(), 'nowhere.test' as DomainName), {
      code: 'DIRECTORY_NOT_FOUND',
    })
  })
})

/** An `AdminApi` over `f`, its audit log, and a bearer token per principal `token` makes. */
async function apiOver(f: Fixture) {
  const { log, records } = testLog()
  const kv = new SqlKeyValueStore(f.db)
  const sessions = new SessionStore({ kv, idleMs: 3_600_000, absoluteMs: 86_400_000 })
  const { auth } = authenticator(f.dir, { tokens: [sessions.verifier()] })
  const api = new AdminApi({
    directory: f.dir,
    webAuth: new WebAuth({ authenticator: auth, sessions, kv, cookieMaxAgeSeconds: 3600 }),
    log,
  })
  const token = async (p: ReturnType<typeof individual>) =>
    (
      await sessions.create(
        {
          principal: (await f.dir.admin.upsertPrincipal(p)).id,
          username: p.name,
          credential: 'password',
          mechanism: 'PASSWORD',
        },
        'bearer',
      )
    ).token
  return { api, token, messages: () => records.map((r) => r.msg) }
}

describe('the admin API', () => {
  let f: Fixture
  let api: AdminApi
  let messages: () => string[]
  const tokens: Record<string, string> = {}

  before(async () => {
    f = await fixture()
    const { api: a, token, messages: m } = await apiOver(f)
    api = a
    messages = m
    await f.dir.admin.upsertTenant({ id: 'acme' as TenantId, name: 'Acme' })
    await f.dir.admin.upsertDomain(domain('acme.test', 'acme' as TenantId))
    tokens.root = await token(individual('root', ['operator'], ['root@example.com']))
    tokens.ta = await token(individual('ta', ['tenant-admin'], ['ta@acme.test'], { tenant: 'acme' as TenantId }))
  })
  after(() => f.close())

  const call = async (who: 'root' | 'ta', method: string, route: string, body?: unknown) => {
    const res = await api.handle(
      new Request(`https://admin.example.com/api/v1/${route}`, {
        method,
        headers: {
          authorization: `Bearer ${tokens[who]}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
    const text = await res.text()
    return { status: res.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : null }
  }
  const aliases = async (name: string) =>
    (await f.dir.admin.listAliases({ domain: name })).map((a) => [a.address, a.targets, a.tenant])

  test('a new local domain comes with postmaster@ and abuse@, logged like every change', async () => {
    const put = await call('root', 'PUT', 'directory/domains/new.test', { kind: 'local' })
    assert.deepEqual([put.status, put.json], [200, { name: 'new.test', tenant: null, kind: 'local' }])
    assert.deepEqual(await aliases('new.test'), [
      ['abuse@new.test', ['root@example.com'], null],
      ['postmaster@new.test', ['root@example.com'], null],
    ])
    assert.equal(
      (await call('root', 'PUT', 'directory/domains/tenanted.test', { tenant: 'acme', kind: 'local' })).status,
      200,
    )
    assert.deepEqual(await aliases('tenanted.test'), [
      ['abuse@tenanted.test', ['ta@acme.test'], 'acme'],
      ['postmaster@tenanted.test', ['ta@acme.test'], 'acme'],
    ])
    assert.ok(
      messages().includes(
        'admin root: new domain new.test: postmaster@new.test -> root@example.com, abuse@new.test -> root@example.com',
      ),
    )
  })

  test('a relay, alias or catch-all domain gets none', async () => {
    assert.equal((await call('root', 'PUT', 'directory/domains/relay.test', { kind: 'relay' })).status, 200)
    assert.equal(
      (await call('root', 'PUT', 'directory/domains/alias.test', { kind: 'alias', aliasOf: 'example.com' })).status,
      200,
    )
    assert.equal(
      (await call('root', 'PUT', 'directory/domains/catch.test', { kind: 'local', catchAll: f.alice.id })).status,
      200,
    )
    for (const name of ['relay.test', 'alias.test', 'catch.test']) assert.deepEqual(await aliases(name), [])
  })

  test('saving the domain again does not bring back a role address its admin deleted', async () => {
    assert.equal((await call('root', 'DELETE', 'directory/aliases/abuse@new.test')).status, 204)
    assert.equal((await call('root', 'PUT', 'directory/domains/new.test', { kind: 'local' })).status, 200)
    assert.deepEqual(await aliases('new.test'), [['postmaster@new.test', ['root@example.com'], null]])
  })

  test('deleting a domain deletes its role addresses with it', async () => {
    assert.equal((await call('root', 'DELETE', 'directory/domains/tenanted.test')).status, 204)
    assert.equal((await call('root', 'GET', 'directory/domains/tenanted.test')).status, 404)
    assert.deepEqual(await aliases('tenanted.test'), [])
  })

  test('accounts keep the domain, and its role addresses come back', async () => {
    const kim = await call('root', 'POST', 'directory/principals', {
      name: 'kim',
      emails: ['kim@new.test'],
      password: 'kim-password-1',
    })
    assert.equal(kim.status, 201)
    const refused = await call('root', 'DELETE', 'directory/domains/new.test')
    assert.deepEqual([refused.status, refused.json?.type], [409, 'in-use'])
    assert.deepEqual(await aliases('new.test'), [['postmaster@new.test', ['root@example.com'], null]])
    assert.equal((await call('root', 'DELETE', `directory/principals/${String(kim.json?.id)}`)).status, 204)
    assert.equal((await call('root', 'DELETE', 'directory/domains/new.test')).status, 204)
    assert.deepEqual(await aliases('new.test'), [])
  })

  test('a domain nobody has an address for gets none, and the audit line says why', async () => {
    const bare = await fixture()
    try {
      const other = await apiOver(bare)
      const root = await other.token(individual('root', ['operator'], []))
      const res = await other.api.handle(
        new Request('https://admin.example.com/api/v1/directory/domains/later.test', {
          method: 'PUT',
          headers: { authorization: `Bearer ${root}`, 'content-type': 'application/json' },
          body: '{}',
        }),
      )
      assert.equal(res.status, 200)
      assert.deepEqual(await bare.dir.admin.listAliases({ domain: 'later.test' }), [])
      assert.ok(
        other
          .messages()
          .includes(
            'admin root: new domain later.test: no admin to point postmaster@ and abuse@ at (haraka roles ensure)',
          ),
      )
    } finally {
      await bare.close()
    }
  })
})

describe('the CLI', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-roles-cli-'))
  after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const install = (name: string, authIni = '[main]\nscrypt_cost=10\nscram_iterations=4096\n') => {
    const dir = path.join(tmp, name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'auth.ini'), authIni)
    return dir
  }
  const run =
    (command: typeof runRolesCli | typeof runAuthCli) =>
    async (args: string[], io: { command?: string } = {}) => {
      let out = ''
      let err = ''
      const code = await command(args, {
        ...io,
        out: (t: string) => {
          out += t
        },
        err: (t: string) => {
          err += t
        },
        stdin: async () => 'operator-password-1\n',
      })
      return { code, out, err }
    }
  const roles = run(runRolesCli)
  const auth = (dir: string, args: string) => run(runAuthCli)(['-c', dir, ...args.split(' ')])
  const noAdmin = (d: string) =>
    `${d}: no operator or tenant admin to point postmaster@ and abuse@ at; haraka roles ensure adds them once there is one\n`

  test('an install from before: roles ensure makes what every local domain lacks, prints it, then has nothing to add', async () => {
    const dir = install('before')
    // as quickstart wrote an install before role addresses: the domain, its admin, the postmaster alias
    fs.mkdirSync(path.join(dir, 'data'))
    const db = openSqliteDb(path.join(dir, 'data', 'directory.sqlite'))
    await migrate(db)
    const old = new SqlDirectory({ db })
    await old.admin.upsertDomain(domain('before.test'))
    await old.admin.upsertPrincipal(individual('admin@before.test', ['operator'], ['admin@before.test']))
    await old.admin.upsertAlias({ address: 'postmaster@before.test', targets: ['admin@before.test'], tenant: null })
    db.close()
    assert.deepEqual(await roles(['ensure', '-c', dir]), {
      code: 0,
      out: 'abuse@before.test -> admin@before.test\nadded 1 role address\n',
      err: '',
    })
    assert.deepEqual(await roles(['-c', dir, 'ensure']), {
      code: 0,
      out: 'nothing to add: every local domain has its postmaster@ and abuse@\n',
      err: '',
    })
  })

  test('a domain added before its first admin gets none until roles ensure runs; until then it exits 1', async () => {
    const dir = install('no-admin')
    assert.deepEqual(await auth(dir, 'domain add lone.test'), {
      code: 0,
      out: `{"name":"lone.test","tenant":null,"kind":"local"}\n${noAdmin('lone.test')}`,
      err: '',
    })
    assert.deepEqual(await roles(['ensure', '-c', dir]), { code: 1, out: noAdmin('lone.test'), err: '' })
    assert.equal((await auth(dir, 'user add op@lone.test --operator --password-stdin')).code, 0)
    assert.deepEqual(await roles(['ensure', '-c', dir]), {
      code: 0,
      out: 'postmaster@lone.test -> op@lone.test\nabuse@lone.test -> op@lone.test\nadded 2 role addresses\n',
      err: '',
    })
  })

  test('auth domain add prints the role addresses it made; an existing domain saved again makes none', async () => {
    const dir = install('add')
    await auth(dir, 'domain add first.test')
    assert.equal((await auth(dir, 'user add op@first.test --operator --password-stdin')).code, 0)
    const json = '{"name":"second.test","tenant":null,"kind":"local"}\n'
    assert.deepEqual(await auth(dir, 'domain add second.test'), {
      code: 0,
      out: `${json}postmaster@second.test -> op@first.test\nabuse@second.test -> op@first.test\n`,
      err: '',
    })
    assert.deepEqual(await auth(dir, 'domain add second.test'), { code: 0, out: json, err: '' })
    assert.deepEqual(await auth(dir, 'domain add alias.test --alias-of second.test'), {
      code: 0,
      out: '{"name":"alias.test","tenant":null,"kind":"alias","aliasOf":"second.test"}\n',
      err: '',
    })
    assert.deepEqual(await auth(dir, 'alias del abuse@second.test'), {
      code: 0,
      out: 'deleted abuse@second.test\n',
      err: '',
    })
    assert.deepEqual(await auth(dir, 'domain add second.test'), { code: 0, out: json, err: '' })
  })

  test('usage: nothing, an unknown subcommand and an unknown option exit 2 before anything is opened; --help names the bin', async () => {
    const fresh = path.join(tmp, 'untouched')
    for (const [args, problem] of [
      [[], 'roles: missing arguments'],
      [['frob'], 'unknown command: roles frob'],
      [['ensure', 'extra'], 'unknown command: roles ensure extra'],
    ] as const) {
      const r = await roles([...args, '-c', fresh])
      assert.equal(r.code, 2, args.join(' '))
      assert.ok(r.err.startsWith(`${problem}\n`), r.err)
      assert.ok(r.err.endsWith(ROLES_USAGE))
    }
    const option = await roles(['ensure', '--dry-run'])
    assert.equal(option.code, 2)
    assert.ok(option.err.startsWith("Unknown option '--dry-run'"), option.err)
    assert.equal(fs.existsSync(fresh), false)
    const help = await roles(['--help'], { command: 'haraka-suite' })
    assert.deepEqual(
      [help.code, help.err, help.out],
      [0, '', ROLES_USAGE.replace('usage: haraka', 'usage: haraka-suite')],
    )
  })

  test('a missing install is refused, and nothing is made there', async () => {
    const nowhere = path.join(tmp, 'nowhere')
    const r = await roles(['ensure', '-c', nowhere])
    assert.deepEqual([r.code, r.out, r.err], [1, '', `no auth.ini in ${nowhere}: not a suite install\n`])
    assert.equal(fs.existsSync(nowhere), false)
  })

  test('a read-only directory (LDAP) is skipped', async () => {
    const dir = install(
      'ldap',
      '[directory]\nbackend=ldap\n[ldap]\nurl=ldap://127.0.0.1:1\nbind_dn=cn=x\nbind_password=x\nbase_dn=dc=x\ndomains=example.com\n',
    )
    assert.deepEqual(await roles(['ensure', '-c', dir]), {
      code: 0,
      out: 'ldap: read-only directory, its role addresses are managed there\n',
      err: '',
    })
  })

  test('as haraka roles, through the suite’s command table; the default io writes to stdout and stderr', async () => {
    const dir = install('wired')
    const out: string[] = []
    const err: string[] = []
    const code = await main(
      ['roles', 'ensure', '-c', dir],
      { out: (t) => void out.push(t), err: (t) => void err.push(t), fetch },
      [suite],
    )
    assert.deepEqual([code, out.join(''), err.join('')], [0, 'no local domains\n', ''])
    assert.equal(await runRolesCli(['-c', dir, 'ensure']), 0)
    assert.equal(await runRolesCli(['-c', dir, 'bogus']), 2)
  })
})
