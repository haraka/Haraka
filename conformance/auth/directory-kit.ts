import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import {
  DirectoryError,
  domainLanguage,
  migrate,
  SCHEMA_V1,
  SCHEMA_V2,
  SCHEMA_V3,
  SCHEMA_V4,
  SCHEMA_V5,
  SCHEMA_V6,
  SCHEMA_V7,
  SCHEMA_V8,
  SCHEMA_V9,
  SCHEMA_VERSION,
  type SqlDb,
  SqlDirectory,
  SqlKeyValueStore,
} from 'haraka-suite/auth'
import type { DomainName, PrincipalId, TenantId } from 'haraka/core'
import type { Locale } from 'haraka/i18n'

export interface KitTarget {
  /** A fresh, migrated, empty database per call. */
  open(): Promise<SqlDb>
}

const fastHash = { scrypt: { ln: 4, r: 8, p: 1 }, scramIterations: 4096 } as const

const rejectsCode = (p: Promise<unknown>, code: string) =>
  assert.rejects(p, (err: unknown) => err instanceof DirectoryError && err.code === code)

/**
 * The internal directory's contract, run against every SqlDb driver (SQLite, Postgres): CRUD, address resolution
 * (07 §4.2), credentials and the KV table. A driver passes when every test here does.
 */
export function directoryKit(name: string, target: KitTarget): void {
  describe(`directory kit: ${name}`, () => {
    let db: SqlDb
    let dir: SqlDirectory
    let now = 1_700_000_000_000
    before(async () => {
      db = await target.open()
      dir = new SqlDirectory({ db, ...fastHash, now: () => now })
    })
    after(() => db.close())
    const admin = () => dir.admin

    test('firstDomain: the local domain created first', async () => {
      const fresh = await target.open()
      try {
        let at = 1
        const d = new SqlDirectory({ db: fresh, ...fastHash, now: () => at })
        assert.equal(await d.firstDomain(), null)
        await d.admin.upsertDomain({ name: 'relay.example' as DomainName, tenant: null, kind: 'relay' })
        at = 2
        await d.admin.upsertDomain({ name: 'z.example' as DomainName, tenant: null, kind: 'local' })
        at = 3
        await d.admin.upsertDomain({ name: 'a.example' as DomainName, tenant: null, kind: 'local' })
        at = 4
        await d.admin.upsertDomain({ name: 'z.example' as DomainName, tenant: null, kind: 'local' })
        assert.equal(await d.firstDomain(), 'z.example')
        await d.admin.deleteDomain('z.example' as DomainName)
        assert.equal(await d.firstDomain(), 'a.example')
      } finally {
        await fresh.close()
      }
    })

    test('domains: booking pages are stored per local domain (absent, refused, allowed)', async () => {
      const fresh = await target.open()
      try {
        const d = new SqlDirectory({ db: fresh, ...fastHash })
        const put = (name: string, kind: 'local' | 'relay', bookingPages?: boolean) =>
          d.admin.upsertDomain({
            name: name as DomainName,
            tenant: null,
            kind,
            ...(bookingPages === undefined ? {} : { bookingPages }),
          })
        await put('book.example', 'local', false)
        assert.equal((await d.domain('book.example'))?.bookingPages, false)
        await put('book.example', 'local', true)
        assert.equal((await d.domain('book.example'))?.bookingPages, true)
        await put('book.example', 'local')
        assert.deepEqual(await d.domain('book.example'), { name: 'book.example', tenant: null, kind: 'local' })
        await put('relay.example', 'relay', false)
        assert.equal((await d.domain('relay.example'))?.bookingPages, undefined)
      } finally {
        await fresh.close()
      }
    })

    test('domains: video calls are stored per local domain (absent, refused, allowed)', async () => {
      const fresh = await target.open()
      try {
        const d = new SqlDirectory({ db: fresh, ...fastHash })
        const put = (name: string, kind: 'local' | 'relay', videoCalls?: boolean) =>
          d.admin.upsertDomain({
            name: name as DomainName,
            tenant: null,
            kind,
            ...(videoCalls === undefined ? {} : { videoCalls }),
          })
        await put('meet.example', 'local', false)
        assert.equal((await d.domain('meet.example'))?.videoCalls, false)
        await put('meet.example', 'local', true)
        assert.equal((await d.domain('meet.example'))?.videoCalls, true)
        await put('meet.example', 'local')
        assert.deepEqual(await d.domain('meet.example'), { name: 'meet.example', tenant: null, kind: 'local' })
        await put('relay.example', 'relay', false)
        assert.equal((await d.domain('relay.example'))?.videoCalls, undefined)
      } finally {
        await fresh.close()
      }
    })

    test('domains: the files switch is stored per local domain (absent, refused, allowed)', async () => {
      const fresh = await target.open()
      try {
        const d = new SqlDirectory({ db: fresh, ...fastHash })
        const put = (name: string, kind: 'local' | 'relay', files?: boolean) =>
          d.admin.upsertDomain({
            name: name as DomainName,
            tenant: null,
            kind,
            ...(files === undefined ? {} : { files }),
          })
        await put('drive.example', 'local', false)
        assert.equal((await d.domain('drive.example'))?.files, false)
        await put('drive.example', 'local', true)
        assert.equal((await d.domain('drive.example'))?.files, true)
        await put('drive.example', 'local')
        assert.deepEqual(await d.domain('drive.example'), { name: 'drive.example', tenant: null, kind: 'local' })
        await put('relay.example', 'relay', false)
        assert.equal((await d.domain('relay.example'))?.files, undefined)
      } finally {
        await fresh.close()
      }
    })

    test('domains: the language default is stored per local domain, canonical, and read by domainLanguage', async () => {
      const fresh = await target.open()
      try {
        const d = new SqlDirectory({ db: fresh, ...fastHash })
        const put = (name: string, kind: 'local' | 'relay', language?: string) =>
          d.admin.upsertDomain({
            name: name as DomainName,
            tenant: null,
            kind,
            ...(language === undefined ? {} : { language: language as Locale }),
          })
        const stored = async () =>
          (await fresh.all("SELECT language FROM domains WHERE name = 'lang.example'"))[0]?.language
        await put('lang.example', 'local', 'fr-CA')
        assert.equal((await d.domain('lang.example'))?.language, 'fr-CA')
        assert.equal(await domainLanguage(d, 'LANG.Example'), 'fr-CA')
        assert.equal((await d.admin.listDomains({})).find((x) => x.name === 'lang.example')?.language, 'fr-CA')
        await put('lang.example', 'local', 'en')
        assert.equal(await domainLanguage(d, 'lang.example'), 'en')
        await put('lang.example', 'local', 'fr_ca')
        assert.equal(await stored(), 'fr-CA')
        await rejectsCode(put('lang.example', 'local', 'de'), 'DIRECTORY_INVALID')
        await rejectsCode(put('lang.example', 'local', 'english'), 'DIRECTORY_INVALID')
        assert.equal(await domainLanguage(d, 'lang.example'), 'fr-CA')
        await put('lang.example', 'local')
        assert.deepEqual(await d.domain('lang.example'), { name: 'lang.example', tenant: null, kind: 'local' })
        assert.equal(await stored(), null)
        assert.equal(await domainLanguage(d, 'lang.example'), null)
        await put('relay.example', 'relay', 'fr-CA')
        assert.equal((await d.domain('relay.example'))?.language, undefined)
        assert.equal(await domainLanguage(d, 'relay.example'), null)
        assert.equal(await domainLanguage(d, 'nowhere.example'), null)
      } finally {
        await fresh.close()
      }
    })

    test('domains: the dmarcReports switch is stored per local domain, three-valued', async () => {
      const fresh = await target.open()
      try {
        const d = new SqlDirectory({ db: fresh, ...fastHash })
        const put = (name: string, kind: 'local' | 'relay', dmarcReports?: boolean) =>
          d.admin.upsertDomain({
            name: name as DomainName,
            tenant: null,
            kind,
            ...(dmarcReports === undefined ? {} : { dmarcReports }),
          })
        const stored = async () =>
          (await fresh.all("SELECT dmarc_reports FROM domains WHERE name = 'dmarc.example'"))[0]?.dmarc_reports
        await put('dmarc.example', 'local', true)
        assert.equal((await d.domain('dmarc.example'))?.dmarcReports, true)
        assert.equal((await d.admin.listDomains({})).find((x) => x.name === 'dmarc.example')?.dmarcReports, true)
        await put('dmarc.example', 'local', false)
        assert.equal((await d.domain('dmarc.example'))?.dmarcReports, false)
        assert.equal(Number(await stored()), 0)
        await put('dmarc.example', 'local')
        assert.deepEqual(await d.domain('dmarc.example'), { name: 'dmarc.example', tenant: null, kind: 'local' })
        assert.equal(await stored(), null)
        await put('relay.example', 'relay', true)
        assert.equal((await d.domain('relay.example'))?.dmarcReports, undefined)
      } finally {
        await fresh.close()
      }
    })

    test('dmarc tables: a report, its records and results go with the report; (org, report id, domain) is unique', async () => {
      const fresh = await target.open()
      try {
        const report = (id: string) =>
          fresh.run(
            `INSERT INTO dmarc_reports (id, domain, org, report_id, begin_at, end_at, p, received_at, authenticated)
             VALUES ($1, 'a.example', 'org', 'r1', 1, 2, 'none', 3, 0)`,
            [id],
          )
        await report('1')
        await assert.rejects(report('2'))
        await fresh.run("INSERT INTO dmarc_records (report, seq, source_ip, count) VALUES ('1', 0, '2001:db8::1', 5)")
        await fresh.run("INSERT INTO dmarc_auth (report, seq, kind, domain) VALUES ('1', 0, 'dkim', 'a.example')")
        await assert.rejects(
          fresh.run("INSERT INTO dmarc_records (report, seq, source_ip, count) VALUES ('none', 0, '1.2.3.4', 1)"),
        )
        assert.equal(await fresh.run("DELETE FROM dmarc_reports WHERE id = '1'"), 1)
        assert.equal((await fresh.all('SELECT * FROM dmarc_records')).length, 0)
        assert.equal((await fresh.all('SELECT * FROM dmarc_auth')).length, 0)
      } finally {
        await fresh.close()
      }
    })

    test('domains: subaddress separators are stored per domain (absent, empty, set) and validated', async () => {
      const fresh = await target.open()
      try {
        const d = new SqlDirectory({ db: fresh, ...fastHash, separators: '+' })
        const put = (name: string, separators?: string) =>
          d.admin.upsertDomain({
            name: name as DomainName,
            tenant: null,
            kind: 'local',
            ...(separators === undefined ? {} : { separators }),
          })
        await put('default.example')
        await put('none.example', '')
        await put('dash.example', '+-')
        assert.deepEqual(await d.domain('default.example'), { name: 'default.example', tenant: null, kind: 'local' })
        assert.equal((await d.domain('none.example'))?.separators, '')
        assert.equal((await d.domain('dash.example'))?.separators, '+-')
        assert.deepEqual(
          (await d.admin.listDomains({})).map((x) => x.separators),
          ['+-', undefined, ''],
        )
        await put('dash.example')
        assert.equal((await d.domain('dash.example'))?.separators, undefined)
        for (const bad of ['++', '#', '+-_=.+', 'ab', ' '])
          await rejectsCode(put('bad.example', bad), 'DIRECTORY_INVALID')
        await put('all.example', '+-_=.')
        await d.admin.upsertDomain({
          name: 'alias.example' as DomainName,
          tenant: null,
          kind: 'alias',
          aliasOf: 'none.example' as DomainName,
          separators: '-',
        })
        assert.equal((await d.domain('alias.example'))?.separators, undefined)
        assert.equal(await d.separators('alias.example'), '')
        assert.equal(await d.separators('Default.Example.'), '+')
        assert.equal(await d.separators('all.example'), '+-_=.')
        assert.equal(await d.separators('nope.example'), null)
        const alice = await d.admin.upsertPrincipal({
          kind: 'individual',
          name: 'alice',
          tenant: null,
          account: null,
          emails: ['alice@all.example', 'alice@none.example', 'alice@default.example'],
          disabled: false,
        })
        const detail = async (address: string) => {
          const r = await d.resolveAddress(address)
          return r.type === 'principal' && r.principal.id === alice.id ? r.detail : r.type
        }
        assert.equal(await detail('alice=x@all.example'), 'x')
        assert.equal(await detail('alice+x@default.example'), 'x')
        assert.equal(await detail('alice-x@default.example'), 'unknown')
        assert.equal(await detail('alice+x@none.example'), 'unknown')
        assert.equal(await detail('alice+x@alias.example'), 'unknown')
      } finally {
        await fresh.close()
      }
    })

    test('domains: local, alias, relay; validation; in-use', async () => {
      await admin().upsertTenant({ id: 'acme' as TenantId, name: 'Acme' })
      await admin().upsertDomain({ name: 'Example.COM.' as DomainName, tenant: 'acme' as TenantId, kind: 'local' })
      await admin().upsertDomain({
        name: 'example.net' as DomainName,
        tenant: null,
        kind: 'alias',
        aliasOf: 'example.com' as DomainName,
      })
      await admin().upsertDomain({ name: 'relay.example' as DomainName, tenant: null, kind: 'relay' })
      assert.deepEqual(await dir.domain('EXAMPLE.com'), { name: 'example.com', tenant: 'acme', kind: 'local' })
      assert.deepEqual((await dir.domain('example.net'))?.aliasOf, 'example.com')
      assert.equal(await dir.domain('nope.example'), null)
      await rejectsCode(
        admin().upsertDomain({ name: 'bad_domain' as DomainName, tenant: null, kind: 'local' }),
        'DIRECTORY_INVALID',
      )
      await rejectsCode(
        admin().upsertDomain({ name: 'x.example' as DomainName, tenant: null, kind: 'odd' as 'local' }),
        'DIRECTORY_INVALID',
      )
      await rejectsCode(
        admin().upsertDomain({
          name: 'x.example' as DomainName,
          tenant: null,
          kind: 'alias',
          aliasOf: 'x.example' as DomainName,
        }),
        'DIRECTORY_INVALID',
      )
      await rejectsCode(
        admin().upsertDomain({ name: 'y.example' as DomainName, tenant: 'ghost' as TenantId, kind: 'local' }),
        'DIRECTORY_INVALID',
      )
      assert.deepEqual(
        (await admin().listDomains({})).map((d) => d.name),
        ['example.com', 'example.net', 'relay.example'],
      )
      assert.deepEqual(
        (await admin().listDomains({ tenant: 'acme' as TenantId })).map((d) => d.name),
        ['example.com'],
      )
      assert.deepEqual(
        (await admin().listDomains({ tenant: null })).map((d) => d.name),
        ['example.net', 'relay.example'],
      )
      await rejectsCode(admin().deleteDomain('example.com' as DomainName), 'DIRECTORY_IN_USE')
      await rejectsCode(admin().deleteDomain('gone.example' as DomainName), 'DIRECTORY_NOT_FOUND')
      await admin().deleteDomain('relay.example' as DomainName)
      assert.equal(await dir.domain('relay.example'), null)
    })

    test('principals: create, read, update, lookup, validation', async () => {
      const alice = await admin().upsertPrincipal({
        kind: 'individual',
        name: 'Alice',
        tenant: 'acme' as TenantId,
        account: null,
        emails: ['Alice@Example.com', 'a.smith@example.com', 'alice@example.com'],
        displayName: 'Alice Smith',
        disabled: false,
        quota: { storage: 1_000_000, messages: null, mailboxes: 50 },
        roles: ['tenant-admin'],
      })
      assert.equal(alice.name, 'alice')
      assert.deepEqual(alice.emails, ['alice@example.com', 'a.smith@example.com'])
      assert.ok(alice.account)
      assert.deepEqual(alice.quota, { storage: 1_000_000, messages: null, mailboxes: 50 })
      assert.deepEqual(alice.roles, ['tenant-admin'])
      assert.equal((await dir.lookup('ALICE'))?.id, alice.id)
      assert.equal((await dir.lookup('a.smith@EXAMPLE.com'))?.id, alice.id)
      assert.equal(await dir.lookup('bob'), null)
      assert.equal(await dir.lookup('bob@example.com'), null)
      assert.deepEqual(await dir.principal(alice.id), alice)

      const updated = await admin().upsertPrincipal({
        ...alice,
        displayName: 'Alice S.',
        quota: undefined,
        roles: [],
        emails: ['alice@example.com'],
      })
      assert.equal(updated.account, alice.account)
      assert.equal(updated.displayName, 'Alice S.')
      assert.equal(updated.quota, undefined)
      assert.equal(updated.roles, undefined)
      assert.equal(await dir.lookup('a.smith@example.com'), null)

      const base = { kind: 'individual', tenant: null, account: null, emails: [], disabled: false } as const
      await rejectsCode(admin().upsertPrincipal({ ...base, name: 'alice' }), 'DIRECTORY_CONFLICT')
      await rejectsCode(
        admin().upsertPrincipal({ ...base, name: 'x', emails: ['alice@example.com'] }),
        'DIRECTORY_CONFLICT',
      )
      await rejectsCode(
        admin().upsertPrincipal({ ...base, name: 'x', emails: ['x@elsewhere.example'] }),
        'DIRECTORY_INVALID',
      )
      await rejectsCode(
        admin().upsertPrincipal({ ...base, name: 'x', emails: ['not-an-address'] }),
        'DIRECTORY_INVALID',
      )
      await rejectsCode(admin().upsertPrincipal({ ...base, name: 'has space' }), 'DIRECTORY_INVALID')
      await rejectsCode(admin().upsertPrincipal({ ...base, name: '' }), 'DIRECTORY_INVALID')
      await rejectsCode(
        admin().upsertPrincipal({ ...base, name: 'x', kind: 'robot' as 'individual' }),
        'DIRECTORY_INVALID',
      )
      await rejectsCode(
        admin().upsertPrincipal({ ...base, name: 'x', roles: ['root' as 'operator'] }),
        'DIRECTORY_INVALID',
      )
      await rejectsCode(admin().upsertPrincipal({ ...base, name: 'x', members: [alice.id] }), 'DIRECTORY_INVALID')
      await rejectsCode(
        admin().upsertPrincipal({ ...base, name: 'x', tenant: 'ghost' as TenantId }),
        'DIRECTORY_INVALID',
      )
      const fixed = await admin().upsertPrincipal({
        ...base,
        id: 'p-fixed' as PrincipalId,
        name: 'fixed',
        kind: 'shared',
        account: 'a-fixed' as never,
      })
      assert.equal(fixed.id, 'p-fixed')
      assert.equal(fixed.account, 'a-fixed')
      // one identifier, one principal: lookup reads logins before addresses, so a login equal to another's address
      // would take over that address (SASL, send rights, grantees)
      await rejectsCode(admin().upsertPrincipal({ ...base, name: 'alice@example.com' }), 'DIRECTORY_CONFLICT')
      const loginAddress = await admin().upsertPrincipal({ ...base, name: 'login@example.com' })
      await rejectsCode(
        admin().upsertPrincipal({ ...base, name: 'y', emails: ['login@example.com'] }),
        'DIRECTORY_CONFLICT',
      )
      const self = await admin().upsertPrincipal({ ...loginAddress, emails: ['login@example.com'] })
      assert.deepEqual(self.emails, ['login@example.com'])
      await admin().deletePrincipal(loginAddress.id)
      const group = await admin().upsertPrincipal({ ...base, name: 'nogroup', kind: 'group' })
      assert.equal(group.account, null)
      assert.deepEqual(group.members, [])
      // a list's account holds its archive (haraka-suite/lists)
      const list = await admin().upsertPrincipal({ ...base, name: 'somelist', kind: 'list' })
      assert.ok(list.account)
      assert.equal((await admin().upsertPrincipal({ ...list, displayName: 'Some list' })).account, list.account)
      await admin().deletePrincipal(list.id)
    })

    test('address resolution: exact, case, subaddress, alias, domain alias, catch-all, lists', async () => {
      const aliceBefore = (await dir.lookup('alice')) as NonNullable<Awaited<ReturnType<typeof dir.lookup>>>
      const base = { tenant: 'acme' as TenantId, account: null, disabled: false } as const
      const bob = await admin().upsertPrincipal({
        ...base,
        kind: 'individual',
        name: 'bob',
        emails: ['bob@example.com'],
      })
      const carol = await admin().upsertPrincipal({
        ...base,
        kind: 'individual',
        name: 'carol',
        emails: ['carol@example.com'],
        disabled: true,
      })
      const devs = await admin().upsertPrincipal({
        ...base,
        kind: 'group',
        name: 'devs',
        emails: ['devs@example.com'],
        members: [bob.id, carol.id],
      })
      const all = await admin().upsertPrincipal({
        ...base,
        kind: 'list',
        name: 'all',
        emails: ['all@example.com'],
        members: [aliceBefore.id, devs.id, bob.id],
      })
      await admin().upsertPrincipal({ ...devs, members: [bob.id, carol.id, all.id] })
      await rejectsCode(admin().upsertPrincipal({ ...all, members: [all.id] }), 'DIRECTORY_INVALID')
      await admin().upsertAlias({
        address: 'Postmaster@example.com',
        targets: ['alice@example.com', 'ops@remote.example'],
        tenant: null,
      })

      const r = (a: string) => dir.resolveAddress(a)
      const alice = (await dir.principal(aliceBefore.id)) as NonNullable<Awaited<ReturnType<typeof dir.lookup>>>
      assert.deepEqual(alice.memberOf, [all.id])
      assert.deepEqual(await r('ALICE@example.COM'), { type: 'principal', principal: alice, detail: null })
      assert.deepEqual(await r('alice+lists@example.com'), { type: 'principal', principal: alice, detail: 'lists' })
      assert.deepEqual(await r('alice+a+b@example.net'), { type: 'principal', principal: alice, detail: 'a+b' })
      assert.deepEqual(await r('postmaster@example.com'), {
        type: 'alias',
        targets: ['alice@example.com', 'ops@remote.example'],
      })
      assert.deepEqual(await r('postmaster+x@example.net'), {
        type: 'alias',
        targets: ['alice@example.com', 'ops@remote.example'],
      })
      const list = await r('all@example.com')
      assert.equal(list.type, 'list')
      assert.deepEqual(list.type === 'list' && [...list.members].sort(), ['alice@example.com', 'bob@example.com'])
      assert.deepEqual(await r('nobody@example.com'), { type: 'unknown' })
      assert.deepEqual(await r('+x@example.com'), { type: 'unknown' })
      assert.deepEqual(await r('alice@relay.example'), { type: 'unknown' })
      assert.deepEqual(await r('alice@unknown.example'), { type: 'unknown' })
      assert.deepEqual(await r('no-at-sign'), { type: 'unknown' })
      assert.deepEqual(await r('trailing@'), { type: 'unknown' })

      await admin().upsertDomain({
        name: 'example.com' as DomainName,
        tenant: 'acme' as TenantId,
        kind: 'local',
        catchAll: bob.id,
      })
      assert.deepEqual(await r('whatever@example.com'), {
        type: 'principal',
        principal: await dir.principal(bob.id),
        detail: null,
      })
      assert.equal((await dir.domain('example.com'))?.catchAll, bob.id)
      await admin()
        .upsertDomain({
          name: 'loop-a.example' as DomainName,
          tenant: null,
          kind: 'alias',
          aliasOf: 'loop-b.example' as DomainName,
        })
        .catch(() => {})
      assert.equal((await r('x@loop-a.example')).type, 'unknown')
      assert.equal(carol.disabled, true)
      assert.deepEqual((await dir.principal(bob.id))?.memberOf, [all.id, devs.id].sort())
    })

    test('aliases: CRUD and validation', async () => {
      await rejectsCode(
        admin().upsertAlias({ address: 'bob@example.com', targets: ['x@y.example'], tenant: null }),
        'DIRECTORY_CONFLICT',
      )
      await rejectsCode(
        admin().upsertAlias({ address: 'x@nowhere.example', targets: ['x@y.example'], tenant: null }),
        'DIRECTORY_INVALID',
      )
      await rejectsCode(
        admin().upsertAlias({ address: 'x@example.com', targets: [], tenant: null }),
        'DIRECTORY_INVALID',
      )
      await rejectsCode(
        admin().upsertAlias({ address: 'x@example.com', targets: ['X@example.com'], tenant: null }),
        'DIRECTORY_INVALID',
      )
      await admin().upsertAlias({
        address: 'sales@example.com',
        targets: ['bob@example.com'],
        tenant: 'acme' as TenantId,
      })
      assert.deepEqual(await admin().listAliases({ tenant: 'acme' as TenantId }), [
        { address: 'sales@example.com', targets: ['bob@example.com'], tenant: 'acme' },
      ])
      assert.equal((await admin().listAliases({ domain: 'example.com' })).length, 2)
      assert.equal((await admin().listAliases({ tenant: null })).length, 1)
      assert.equal((await admin().listAliases({ domain: 'none.example' })).length, 0)
      await admin().deleteAlias('SALES@example.com')
      await rejectsCode(admin().deleteAlias('sales@example.com'), 'DIRECTORY_NOT_FOUND')
    })

    test('passwords: scrypt + SCRAM rows, verify, rehash on new parameters', async () => {
      const bob = (await dir.lookup('bob')) as NonNullable<Awaited<ReturnType<typeof dir.lookup>>>
      await admin().setPassword(bob.id, 'correct horse')
      assert.deepEqual(await dir.verifyPassword(bob.id, 'correct horse'), { ok: true, credential: 'password' })
      assert.deepEqual(await dir.verifyPassword(bob.id, 'wrong'), { ok: false })
      assert.deepEqual(await dir.verifyPassword('p-fixed' as PrincipalId, 'anything'), { ok: false })
      const scram = await dir.scramSecrets(bob.id, 'SCRAM-SHA-256')
      assert.equal(scram?.iterations, 4096)
      assert.equal(scram?.storedKey.length, 32)
      assert.equal(await dir.scramSecrets('p-fixed' as PrincipalId, 'SCRAM-SHA-256'), null)
      const before = (await dir.credentials(bob.id)).map((c) => c.id)
      const stronger = new SqlDirectory({ db, scrypt: { ln: 5, r: 8, p: 1 }, scramIterations: 4096, now: () => now })
      assert.equal((await stronger.verifyPassword(bob.id, 'correct horse')).ok, true)
      const afterRehash = (await dir.credentials(bob.id)).map((c) => c.id)
      assert.notDeepEqual(afterRehash, before)
      assert.equal((await stronger.verifyPassword(bob.id, 'correct horse')).ok, true)
      await rejectsCode(admin().setPassword(bob.id, ''), 'DIRECTORY_INVALID')
      await rejectsCode(admin().setPassword('p-ghost' as PrincipalId, 'x'), 'DIRECTORY_NOT_FOUND')
    })

    test('app passwords: create, scopes, last used, revoke', async () => {
      const bob = (await dir.lookup('bob')) as NonNullable<Awaited<ReturnType<typeof dir.lookup>>>
      const { credential, secret } = await admin().createAppPassword(bob.id, 'phone', ['imap', 'smtp'])
      assert.match(secret, /^[a-z2-7]{4}(-[a-z2-7]{4}){5}$/)
      assert.deepEqual(await dir.verifyPassword(bob.id, secret), {
        ok: true,
        credential: 'app-password',
        credentialId: credential.id,
        scopes: ['imap', 'smtp'],
      })
      now += 10 * 60_000
      await dir.verifyPassword(bob.id, secret)
      const listed = (await dir.credentials(bob.id)).find((c) => c.id === credential.id)
      assert.equal(listed?.lastUsedAt, now)
      assert.equal(listed?.label, 'phone')
      now += 60_000
      await dir.verifyPassword(bob.id, secret)
      assert.equal((await dir.credentials(bob.id)).find((c) => c.id === credential.id)?.lastUsedAt, now - 60_000)
      const alice = (await dir.lookup('alice')) as NonNullable<Awaited<ReturnType<typeof dir.lookup>>>
      assert.deepEqual(await dir.verifyPassword(alice.id, secret), { ok: false })
      const all = await admin().createAppPassword(alice.id, 'all', [])
      assert.deepEqual((await dir.verifyPassword(alice.id, all.secret)).scopes, [])
      await admin().revokeCredential(bob.id, credential.id)
      assert.deepEqual(await dir.verifyPassword(bob.id, secret), { ok: false })
      await rejectsCode(admin().revokeCredential(bob.id, credential.id), 'DIRECTORY_NOT_FOUND')
      await rejectsCode(admin().createAppPassword('p-ghost' as PrincipalId, 'x', []), 'DIRECTORY_NOT_FOUND')
    })

    test('TOTP: enrol, consume each step once, remove', async () => {
      const bob = (await dir.lookup('bob')) as NonNullable<Awaited<ReturnType<typeof dir.lookup>>>
      assert.equal(await dir.totp.secret(bob.id), null)
      assert.equal(await dir.totp.consume(bob.id, 5), false)
      await admin().setTotp(bob.id, 'JBSWY3DPEHPK3PXP')
      assert.equal(await dir.totp.secret(bob.id), 'JBSWY3DPEHPK3PXP')
      assert.equal(await dir.totp.consume(bob.id, 100), true)
      assert.equal(await dir.totp.consume(bob.id, 100), false)
      assert.equal(await dir.totp.consume(bob.id, 99), false)
      assert.equal(await dir.totp.consume(bob.id, 101), true)
      const totp = (await dir.credentials(bob.id)).find((c) => c.kind === 'totp')
      assert.equal(totp?.lastUsedAt, undefined)
      await admin().setTotp(bob.id, null)
      assert.equal(await dir.totp.secret(bob.id), null)
      await rejectsCode(admin().setTotp('p-ghost' as PrincipalId, null), 'DIRECTORY_NOT_FOUND')
    })

    test('WebAuthn credentials: add, find, list, counter, revoke', async () => {
      const bob = (await dir.lookup('bob')) as NonNullable<Awaited<ReturnType<typeof dir.lookup>>>
      const cred = {
        id: 'cred-1',
        principal: bob.id,
        publicKey: { kty: 'OKP', crv: 'Ed25519', x: 'AA' },
        signCount: 0,
        label: 'key',
        createdAt: now,
      }
      await dir.webauthn.add(cred)
      await rejectsCode(dir.webauthn.add(cred), 'DIRECTORY_CONFLICT')
      assert.deepEqual(await dir.webauthn.find('cred-1'), cred)
      assert.equal(await dir.webauthn.find('nope'), null)
      assert.deepEqual(
        (await dir.webauthn.list(bob.id)).map((c) => c.id),
        ['cred-1'],
      )
      assert.equal(await dir.webauthn.used('cred-1', 0, now), true)
      assert.equal(await dir.webauthn.used('cred-1', 5, now), true)
      assert.equal(await dir.webauthn.used('cred-1', 5, now), false)
      assert.equal(await dir.webauthn.used('cred-1', 0, now), false)
      assert.equal((await dir.webauthn.find('cred-1'))?.signCount, 5)
      const listed = (await dir.credentials(bob.id)).find((c) => c.id === 'cred-1')
      assert.deepEqual([listed?.kind, listed?.label, listed?.lastUsedAt], ['webauthn', 'key', now])
      await dir.webauthn.add({ ...cred, id: 'cred-2', label: undefined })
      assert.equal((await dir.webauthn.find('cred-2'))?.label, undefined)
      await admin().revokeCredential(bob.id, 'cred-1')
      await admin().revokeCredential(bob.id, 'cred-2')
      assert.deepEqual(await dir.webauthn.list(bob.id), [])
    })

    test('listing principals: tenant, kind, search, paging', async () => {
      const page1 = await admin().listPrincipals({ limit: 2 })
      assert.equal(page1.items.length, 2)
      assert.ok(page1.next)
      const page2 = await admin().listPrincipals({ limit: 2, after: page1.next as string })
      assert.ok(page2.items.every((p) => p.name > (page1.next as string)))
      const everyone = await admin().listPrincipals({})
      assert.equal(everyone.next, null)
      assert.deepEqual(
        everyone.items.map((p) => p.name),
        [...everyone.items.map((p) => p.name)].sort(),
      )
      assert.deepEqual(
        (await admin().listPrincipals({ kind: 'group' })).items.map((p) => p.name),
        ['devs', 'nogroup'],
      )
      assert.deepEqual(
        (await admin().listPrincipals({ search: 'SMITH' })).items.map((p) => p.name),
        [],
      )
      assert.deepEqual(
        (await admin().listPrincipals({ search: 'alice s' })).items.map((p) => p.name),
        ['alice'],
      )
      assert.deepEqual(
        (await admin().listPrincipals({ search: 'carol@' })).items.map((p) => p.name),
        ['carol'],
      )
      assert.deepEqual((await admin().listPrincipals({ search: '%' })).items, [])
      assert.ok((await admin().listPrincipals({ tenant: null })).items.every((p) => p.tenant === null))
      assert.ok((await admin().listPrincipals({ tenant: 'acme' as TenantId })).items.every((p) => p.tenant === 'acme'))
    })

    test('tenants and deletes', async () => {
      assert.deepEqual(await admin().listTenants(), [{ id: 'acme', name: 'Acme' }])
      await admin().upsertTenant({ id: 'acme' as TenantId, name: 'Acme Inc' })
      await admin().upsertTenant({ id: 'empty' as TenantId, name: 'Empty' })
      await rejectsCode(admin().upsertTenant({ id: 'bad id' as TenantId, name: 'x' }), 'DIRECTORY_INVALID')
      await rejectsCode(admin().deleteTenant('acme' as TenantId), 'DIRECTORY_IN_USE')
      await admin().deleteTenant('empty' as TenantId)
      await rejectsCode(admin().deleteTenant('empty' as TenantId), 'DIRECTORY_NOT_FOUND')
      const bob = (await dir.lookup('bob')) as NonNullable<Awaited<ReturnType<typeof dir.lookup>>>
      await admin().deletePrincipal(bob.id)
      assert.equal(await dir.principal(bob.id), null)
      assert.equal((await dir.domain('example.com'))?.catchAll, undefined)
      await rejectsCode(admin().deletePrincipal(bob.id), 'DIRECTORY_NOT_FOUND')
    })

    test('kv table: get/set/ttl/incr/delete/sweep', async () => {
      const kv = new SqlKeyValueStore(db, () => now)
      assert.equal(await kv.get('a'), null)
      await kv.set('a', '1')
      await kv.set('a', '2', 10)
      assert.equal(await kv.get('a'), '2')
      assert.equal(await kv.incr('n'), 1)
      assert.equal(await kv.incr('n', 4), 5)
      assert.equal(await kv.incr('t', 1, 10), 1)
      assert.equal(await kv.incr('t', 1, 1000), 2)
      now += 11_000
      assert.equal(await kv.get('a'), null)
      assert.equal(await kv.delete('a'), false)
      assert.equal(await kv.incr('t', 1, 10), 1)
      assert.equal(await kv.delete('n'), true)
      assert.equal(await kv.delete('n'), false)
      now += 11_000
      assert.equal(await kv.sweep(), 2)
      await Promise.all(Array.from({ length: 50 }, () => kv.incr('race')))
      assert.equal(await kv.get('race'), '50')
      for (let i = 0; i < 500; i++) await kv.set(`bulk${i % 3}`, 'x', 1)
      now += 2000
      assert.equal(await kv.sweep(), 3)
    })

    test('a signal that is already aborted stops the call', async () => {
      const ac = new AbortController()
      ac.abort(new Error('stop'))
      await assert.rejects(dir.lookup('alice', ac.signal), /stop/)
      await assert.rejects(admin().setTotp('p-fixed' as PrincipalId, null, ac.signal), /stop/)
    })
  })
}

/**
 * A v2 directory (before per-domain subaddress separators) on an empty `db` upgrades in place: its domains keep their
 * rows and take the server's separators.
 */
export async function v2UpgradeChecks(db: SqlDb): Promise<void> {
  await db.run('CREATE TABLE schema_version (version INTEGER NOT NULL)')
  for (const s of [...SCHEMA_V1, ...SCHEMA_V2]) await db.run(s)
  await db.run('INSERT INTO schema_version (version) VALUES (2)')
  await db.run("INSERT INTO domains (name, tenant, kind, created_at) VALUES ('old.example', NULL, 'local', 1)")
  assert.deepEqual(await migrate(db), { from: 2, to: SCHEMA_VERSION })
  const dir = new SqlDirectory({ db, ...fastHash, separators: '-' })
  assert.deepEqual(await dir.domain('old.example'), { name: 'old.example', tenant: null, kind: 'local' })
  await dir.admin.upsertDomain({ name: 'old.example' as DomainName, tenant: null, kind: 'local', separators: '+' })
  assert.equal((await dir.domain('old.example'))?.separators, '+')
}

/**
 * A v5 directory (before the per-domain video call switch) on an empty `db` upgrades in place: each domain keeps its
 * row and its booking page switch, and reads as allowing video calls until the switch is set.
 */
export async function v5UpgradeChecks(db: SqlDb): Promise<void> {
  await db.run('CREATE TABLE schema_version (version INTEGER NOT NULL)')
  for (const s of [...SCHEMA_V1, ...SCHEMA_V2, ...SCHEMA_V3, ...SCHEMA_V4, ...SCHEMA_V5]) await db.run(s)
  await db.run('INSERT INTO schema_version (version) VALUES (5)')
  await db.run(
    "INSERT INTO domains (name, tenant, kind, booking_pages, created_at) VALUES ('old.example', NULL, 'local', 0, 1), ('plain.example', NULL, 'local', NULL, 1)",
  )
  assert.deepEqual(await migrate(db), { from: 5, to: SCHEMA_VERSION })
  assert.ok(SCHEMA_VERSION > 5)
  const dir = new SqlDirectory({ db, ...fastHash })
  assert.deepEqual(await dir.domain('old.example'), {
    name: 'old.example',
    tenant: null,
    kind: 'local',
    bookingPages: false,
  })
  assert.deepEqual(await dir.domain('plain.example'), { name: 'plain.example', tenant: null, kind: 'local' })
  await dir.admin.upsertDomain({ name: 'old.example' as DomainName, tenant: null, kind: 'local', videoCalls: false })
  assert.equal((await dir.domain('old.example'))?.videoCalls, false)
}

/**
 * A v6 directory (booking page addresses unique across the server) on an empty `db` upgrades in place: each registry
 * entry moves under the mail domain of its owner's primary address, and a second run changes nothing.
 */
export async function v6UpgradeChecks(db: SqlDb): Promise<void> {
  await db.run('CREATE TABLE schema_version (version INTEGER NOT NULL)')
  for (const s of [...SCHEMA_V1, ...SCHEMA_V2, ...SCHEMA_V3, ...SCHEMA_V4, ...SCHEMA_V5, ...SCHEMA_V6]) await db.run(s)
  await db.run('INSERT INTO schema_version (version) VALUES (6)')
  await db.run(
    "INSERT INTO principals (id, kind, name, account, disabled, roles, created_at, updated_at) VALUES ('p-matt', 'individual', 'matt@harakamail.test', 'acc-matt', 0, '[]', 1, 1)",
  )
  await db.run(
    "INSERT INTO emails (address, principal, position) VALUES ('matt@sergeant.test', 'p-matt', 1), ('Matt@Harakamail.Test', 'p-matt', 0)",
  )
  const kv = new SqlKeyValueStore(db)
  // Postgres text cannot hold the NUL that separated a v6 registry value: only SQLite installs have such entries
  const legacy = db.dialect === 'sqlite'
  if (legacy) {
    await kv.set('booking:slug:meet-with-matt', 'acc-matt\u0000b1', { keep: true })
    await kv.set('booking:slug:orphaned-page', 'acc-gone\u0000b2', { keep: true })
  }
  await kv.set('booking:slug-lock:meet-with-matt', 'x', { ttl: 60 })
  await kv.set('auth:other', 'unchanged')
  assert.deepEqual(await migrate(db), { from: 6, to: SCHEMA_VERSION })
  assert.ok(SCHEMA_VERSION > 6)
  const keys = async () => (await db.all('SELECT key FROM kv')).map((r) => String(r.key)).sort()
  const expected = [
    'auth:other',
    'booking:slug-lock:meet-with-matt',
    ...(legacy ? ['booking:slug:harakamail.test:meet-with-matt', 'booking:slug:orphaned-page'] : []),
  ]
  assert.deepEqual(await keys(), expected)
  if (legacy) assert.equal(await kv.get('booking:slug:harakamail.test:meet-with-matt'), '["acc-matt","b1"]')
  for (const step of SCHEMA_V7) assert.equal(typeof step === 'string' ? await db.run(step) : await step(db), undefined)
  assert.deepEqual(await keys(), expected)
}

/**
 * A v7 directory (before the per-domain files switch) on an empty `db` upgrades in place: each domain keeps its row
 * and reads as allowing files until the switch is set.
 */
export async function v7UpgradeChecks(db: SqlDb): Promise<void> {
  await db.run('CREATE TABLE schema_version (version INTEGER NOT NULL)')
  for (const s of [...SCHEMA_V1, ...SCHEMA_V2, ...SCHEMA_V3, ...SCHEMA_V4, ...SCHEMA_V5, ...SCHEMA_V6]) await db.run(s)
  await db.run('INSERT INTO schema_version (version) VALUES (7)')
  await db.run(
    "INSERT INTO domains (name, tenant, kind, video_calls, created_at) VALUES ('old.example', NULL, 'local', 0, 1)",
  )
  assert.deepEqual(await migrate(db), { from: 7, to: SCHEMA_VERSION })
  assert.ok(SCHEMA_VERSION > 7)
  const dir = new SqlDirectory({ db, ...fastHash })
  assert.deepEqual(await dir.domain('old.example'), {
    name: 'old.example',
    tenant: null,
    kind: 'local',
    videoCalls: false,
  })
  await dir.admin.upsertDomain({ name: 'old.example' as DomainName, tenant: null, kind: 'local', files: false })
  assert.equal((await dir.domain('old.example'))?.files, false)
}

/**
 * A v8 directory (before the per-domain language default) on an empty `db` upgrades in place: each domain keeps its
 * row and its files switch, and has no language until one is set.
 */
export async function v8UpgradeChecks(db: SqlDb): Promise<void> {
  await db.run('CREATE TABLE schema_version (version INTEGER NOT NULL)')
  for (const s of [...SCHEMA_V1, ...SCHEMA_V2, ...SCHEMA_V3, ...SCHEMA_V4, ...SCHEMA_V5, ...SCHEMA_V6, ...SCHEMA_V8])
    await db.run(s)
  await db.run('INSERT INTO schema_version (version) VALUES (8)')
  await db.run(
    "INSERT INTO domains (name, tenant, kind, files_enabled, created_at) VALUES ('old.example', NULL, 'local', 0, 1), ('plain.example', NULL, 'local', NULL, 1)",
  )
  assert.deepEqual(await migrate(db), { from: 8, to: SCHEMA_VERSION })
  assert.ok(SCHEMA_VERSION > 8)
  assert.deepEqual(
    (await db.all('SELECT name, language FROM domains ORDER BY name')).map((r) => [r.name, r.language]),
    [
      ['old.example', null],
      ['plain.example', null],
    ],
  )
  const dir = new SqlDirectory({ db, ...fastHash })
  assert.deepEqual(await dir.domain('old.example'), { name: 'old.example', tenant: null, kind: 'local', files: false })
  assert.equal(await domainLanguage(dir, 'old.example'), null)
  await dir.admin.upsertDomain({ name: 'old.example' as DomainName, tenant: null, kind: 'local', language: 'fr-CA' })
  assert.equal(await domainLanguage(dir, 'old.example'), 'fr-CA')
}

/**
 * A v9 directory (before the DMARC report tables) on an empty `db` upgrades in place: each domain keeps its row and its
 * language, and has the DMARC reports switch off until it is set.
 */
export async function v9UpgradeChecks(db: SqlDb): Promise<void> {
  await db.run('CREATE TABLE schema_version (version INTEGER NOT NULL)')
  for (const s of [
    ...SCHEMA_V1,
    ...SCHEMA_V2,
    ...SCHEMA_V3,
    ...SCHEMA_V4,
    ...SCHEMA_V5,
    ...SCHEMA_V6,
    ...SCHEMA_V8,
    ...SCHEMA_V9,
  ])
    await db.run(s)
  await db.run('INSERT INTO schema_version (version) VALUES (9)')
  await db.run(
    "INSERT INTO domains (name, tenant, kind, language, created_at) VALUES ('old.example', NULL, 'local', 'fr-CA', 1)",
  )
  assert.deepEqual(await migrate(db), { from: 9, to: SCHEMA_VERSION })
  assert.ok(SCHEMA_VERSION > 9)
  const dir = new SqlDirectory({ db, ...fastHash })
  assert.deepEqual(await dir.domain('old.example'), {
    name: 'old.example',
    tenant: null,
    kind: 'local',
    language: 'fr-CA',
  })
  await dir.admin.upsertDomain({ name: 'old.example' as DomainName, tenant: null, kind: 'local', dmarcReports: true })
  assert.equal((await dir.domain('old.example'))?.dmarcReports, true)
  assert.deepEqual(await db.all('SELECT * FROM dmarc_reports'), [])
}
