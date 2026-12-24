import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import type { AccountId, PrincipalId } from 'haraka/core'
import { Attribute, Change, Client } from 'ldapts'
import {
  LDAP_ADMIN_DN,
  LDAP_ADMIN_PASSWORD,
  LDAP_BASE_DN,
  type LdapServer,
  OPENLDAP_START_MS,
  startOpenLdap,
} from '../../../../../conformance/auth/ldap.ts'
import { DirectoryError } from '../../src/auth/directory/errors.ts'
import { domainLanguage } from '../../src/auth/directory/domain-language.ts'
import { directoryPrincipals } from '../../src/auth/sharing.ts'
import {
  createLdapDirectory,
  escapeFilterValue,
  type LdapDirectoryOptions,
  ldapAccountId,
} from '../../src/auth/directory/ldap.ts'

const PEOPLE = `ou=people,${LDAP_BASE_DN}`
const dnOf = (uid: string) => `uid=${uid},${PEOPLE}`
const TLS = { rejectUnauthorized: false }

let server: LdapServer
let admin: Client
const opened: { close(): Promise<void> }[] = []

const open = (options: Partial<LdapDirectoryOptions> = {}) => {
  const dir = createLdapDirectory({
    url: server.url,
    bindDn: LDAP_ADMIN_DN,
    bindPassword: LDAP_ADMIN_PASSWORD,
    baseDn: LDAP_BASE_DN,
    domains: ['example.com', { name: 'Example.org.' }, { name: 'example.net', catchAll: 'dave' }],
    ...options,
  })
  opened.push(dir)
  return dir
}

const unavailable = (err: unknown) =>
  err instanceof DirectoryError && err.code === 'DIRECTORY_UNAVAILABLE' && err.temporary

// --test-timeout also bounds this hook, and is shorter than the container's two start waits plus seeding
before(
  async () => {
    server = await startOpenLdap()
    admin = new Client({ url: server.url })
    await admin.bind(LDAP_ADMIN_DN, LDAP_ADMIN_PASSWORD)
  },
  { timeout: 2 * OPENLDAP_START_MS + 60_000 },
)

after(async () => {
  for (const dir of opened) await dir.close()
  await admin?.unbind()
  await server?.stop()
})

describe('lookup and principal', () => {
  it('reads a user by uid or by mail, case-insensitively', async () => {
    const dir = open()
    assert.equal(dir.name, 'ldap')
    assert.deepEqual(dir.capabilities, {
      write: false,
      scram: false,
      appPasswords: false,
      groups: true,
      subaddress: true,
    })
    assert.equal(await dir.separators?.('Example.org'), '+')
    assert.equal(await open({ separators: '-' }).separators?.('example.com'), '-')
    assert.equal(await dir.separators?.('elsewhere.example'), null)
    const alice = await dir.lookup(' Alice ')
    assert.ok(alice)
    assert.match(alice.id, /^ldap:[0-9a-f-]{36}$/)
    const staff = await dir.resolveAddress('staff@example.com')
    assert.equal(staff.type, 'list')
    assert.deepEqual(alice, {
      id: alice.id,
      kind: 'individual',
      name: 'alice',
      tenant: null,
      account: ldapAccountId(alice.id),
      emails: ['alice@example.com', 'postmaster@example.com', 'alice@example.org'],
      displayName: 'Alice L.',
      disabled: false,
      memberOf: [staff.type === 'list' ? staff.list.id : ''],
    })
    assert.deepEqual(await dir.lookup('ALICE@example.com'), alice)
    assert.deepEqual(await dir.principal(alice.id), alice)
    assert.match(alice.account ?? '', /^ldap-[0-9a-f]{32}$/)
  })

  it('answers null for unknown, empty, foreign and malformed ids', async () => {
    const dir = open()
    assert.equal(await dir.lookup('nobody'), null)
    assert.equal(await dir.lookup('  '), null)
    assert.equal(await dir.principal('sql:p1' as PrincipalId), null)
    assert.equal(await dir.principal('ldap:00000000-0000-0000-0000-000000000000' as PrincipalId), null)
    assert.equal(await dir.principal(`ldap:${dnOf('ghost')}` as PrincipalId), null)
    assert.equal(await dir.principal('ldap:=not a dn=' as PrincipalId), null)
  })

  it('reaches only users and groups through an id', async () => {
    const dir = open()
    const adminId = `ldap:${LDAP_ADMIN_DN}` as PrincipalId
    assert.equal(await dir.principal(adminId), null)
    assert.deepEqual(await dir.verifyPassword(adminId, LDAP_ADMIN_PASSWORD), { ok: false })
    const staff = await dir.resolveAddress('staff@example.com')
    assert.equal(staff.type, 'list')
    if (staff.type === 'list') assert.deepEqual(await dir.verifyPassword(staff.list.id, 'x'), { ok: false })
  })

  it('reads disabled users through the disabled filter', async () => {
    assert.equal((await open().lookup('carol'))?.disabled, true)
    assert.equal((await open().lookup('bob'))?.disabled, false)
    assert.equal((await open({ disabledFilter: null }).lookup('carol'))?.disabled, false)
    assert.equal((await open({ disabledFilter: '(sn=Builder)' }).lookup('bob'))?.disabled, true)
  })

  it('names nobody when a login matches more than one entry', async () => {
    assert.equal(await open({ userFilter: '(&(objectClass=inetOrgPerson)(uid=*{login}*))' }).lookup('a'), null)
    assert.equal(
      (await open({ userFilter: '(&(objectClass=inetOrgPerson)(cn={login}))' }).lookup('dave'))?.name,
      'dave',
    )
  })

  it('uses DNs for ids when no id attribute is configured', async () => {
    const dir = open({ attributes: { id: null } })
    const bob = await dir.lookup('bob')
    assert.equal(bob?.id, `ldap:${dnOf('bob')}`)
    assert.deepEqual(await dir.principal(bob.id), bob)
    assert.equal(await dir.principal('ldap:4f1e7a52-0000-0000-0000-000000000000' as PrincipalId), null)
    assert.deepEqual(bob.memberOf, [`ldap:cn=staff,ou=groups,${LDAP_BASE_DN}`])
  })

  it('skips values that are not addresses, and falls back to the DN for a missing name', async () => {
    assert.deepEqual((await open().lookup('dave'))?.emails, ['dave@example.com'])
    const dave = await open({ attributes: { name: ['employeeNumber'], displayName: [] } }).lookup('dave')
    assert.equal(dave?.name, dnOf('dave'))
    assert.equal(dave && 'displayName' in dave, false)
  })
})

describe('principalByAccount', () => {
  it('finds the owner of an account it has not seen, and nobody for a group or a foreign account', async () => {
    const alice = await open().lookup('alice')
    const staff = await open().resolveAddress('staff@example.com')
    assert.ok(alice && staff.type === 'list')
    const dir = open()
    assert.deepEqual(await dir.principalByAccount?.(ldapAccountId(alice.id)), alice)
    assert.equal(await dir.principalByAccount?.(ldapAccountId(staff.list.id)), null)
    assert.equal(await dir.principalByAccount?.(ldapAccountId('ldap:ghost' as PrincipalId)), null)
    assert.equal(await dir.principalByAccount?.('sql-account' as AccountId), null)
  })

  it('finds a principal it has returned without reading every id', async () => {
    const dir = open()
    const bob = await dir.lookup('bob')
    assert.ok(bob?.account)
    // cached, so a paused server fails only a search of every id
    await dir.principal(bob.id)
    await server.pause()
    try {
      assert.deepEqual(await dir.principalByAccount?.(bob.account), bob)
    } finally {
      await server.unpause()
    }
  })
})

describe('groups', () => {
  it('reads groupOfNames and groupOfUniqueNames with members, nested and dangling', async () => {
    const dir = open()
    const staff = await dir.resolveAddress('Staff@Example.com')
    assert.equal(staff.type, 'list')
    if (staff.type !== 'list') return
    const ids = await Promise.all(['alice', 'bob', 'carol'].map(async (u) => (await dir.lookup(u))?.id))
    const ops = await dir.resolveAddress('ops@example.com')
    assert.equal(ops.type, 'list')
    if (ops.type !== 'list') return
    assert.deepEqual(staff.list.members, [...ids, ops.list.id])
    assert.equal(staff.list.kind, 'group')
    assert.equal(staff.list.account, null)
    assert.equal(staff.list.name, 'staff')
    assert.equal(staff.list.displayName, 'staff')
    // carol is disabled; ops nests dave; uid=gone does not exist.
    assert.deepEqual(staff.members, ['alice@example.com', 'bob@example.com', 'dave@example.com'])
    assert.deepEqual(ops.members, ['dave@example.com'])
    assert.equal(ops.list.members?.length, 1)
    assert.deepEqual((await dir.lookup('dave'))?.memberOf, [ops.list.id])
  })
})

describe('resolveAddress and domain', () => {
  it('resolves like the SQL directory: alternates, subaddress, catch-all', async () => {
    const dir = open()
    const alice = await dir.lookup('alice')
    const dave = await dir.lookup('dave')
    assert.deepEqual(await dir.resolveAddress('alice+news@example.com'), {
      type: 'principal',
      principal: alice,
      detail: 'news',
    })
    for (const address of ['postmaster@example.com', 'ALICE@example.org']) {
      assert.deepEqual(await dir.resolveAddress(address), { type: 'principal', principal: alice, detail: null })
    }
    assert.deepEqual(await dir.resolveAddress('anything@example.net'), {
      type: 'principal',
      principal: dave,
      detail: null,
    })
    assert.deepEqual(await dir.resolveAddress('nobody@example.com'), { type: 'unknown' })
    assert.deepEqual(await dir.resolveAddress('alice@elsewhere.test'), { type: 'unknown' })
  })

  it('serves the configured domains', async () => {
    const dir = open({ domains: ['example.com', { name: 'example.net', catchAll: 'nobody' }] })
    assert.deepEqual(await dir.domain('Example.COM.'), { name: 'example.com', tenant: null, kind: 'local' })
    assert.deepEqual(await dir.domain('example.net'), { name: 'example.net', tenant: null, kind: 'local' })
    assert.equal(await dir.domain('example.org'), null)
    assert.equal(await domainLanguage(dir, 'Example.COM.'), null)
    assert.equal(await dir.firstDomain?.(), 'example.com')
  })
})

describe('verifyPassword', () => {
  it('binds as the user on its own connection', async () => {
    const dir = open()
    const alice = await dir.lookup('alice')
    assert.ok(alice)
    assert.deepEqual(await dir.verifyPassword(alice.id, 'alice-secret'), { ok: true, credential: 'password' })
    assert.deepEqual(await dir.verifyPassword(alice.id, 'wrong'), { ok: false })
    assert.deepEqual(await dir.verifyPassword(alice.id, ''), { ok: false })
    assert.deepEqual(await dir.verifyPassword('ldap:00000000-0000-0000-0000-000000000000' as PrincipalId, 'x'), {
      ok: false,
    })
    // The service connection is still bound as the service account.
    assert.equal((await dir.lookup('bob'))?.name, 'bob')
  })

  it('stops before binding once the signal is aborted', async () => {
    const dir = open()
    const alice = await dir.lookup('alice')
    assert.ok(alice)
    await dir.verifyPassword(alice.id, 'wrong')
    const abort = new AbortController()
    abort.abort(new Error('cancelled'))
    await assert.rejects(dir.verifyPassword(alice.id, 'alice-secret', abort.signal), /cancelled/)
    await assert.rejects(dir.lookup('bob', abort.signal), /cancelled/)
  })
})

describe('filter injection (RFC 4515)', () => {
  const ATTACKS = ['*', '*)(uid=*', 'alice)(|(uid=*', 'x)(objectClass=*))(|(uid=x', '\\2a', 'ali\0ce']

  it('the unescaped filter would match everyone', async () => {
    const raw = `(&(objectClass=inetOrgPerson)(|(uid=${'*)(uid=*'})(mail=${'*)(uid=*'})))`
    const { searchEntries } = await admin.search(LDAP_BASE_DN, { filter: raw })
    assert.ok(searchEntries.length > 1)
    assert.equal(escapeFilterValue('*)(uid=*\\\0'), '\\2a\\29\\28uid=\\2a\\5c\\00')
  })

  it('escaped values match nothing', async () => {
    const dir = open({ userFilter: '(&(objectClass=inetOrgPerson)(|(uid={login})(cn={login})))' })
    for (const login of ATTACKS) {
      assert.equal(await dir.lookup(login), null, login)
      assert.deepEqual(await dir.resolveAddress(`${login}@example.com`), { type: 'unknown' }, login)
      assert.equal(await dir.principal(`ldap:${login}` as PrincipalId), null, login)
    }
  })
})

describe('cache', () => {
  it('reuses answers for the TTL on the injected clock, and evicts the oldest', async () => {
    let now = 0
    const dir = open({ now: () => now, cacheTtlMs: 60_000, cacheSize: 3 })
    assert.equal((await dir.lookup('bob'))?.displayName, 'Bob Builder')
    const displayName = (values: string[]) => new Attribute({ type: 'displayName', values })
    await admin.modify(dnOf('bob'), new Change({ operation: 'replace', modification: displayName(['Robert']) }))
    try {
      now = 59_999
      assert.equal((await dir.lookup('bob'))?.displayName, 'Bob Builder')
      now = 60_000
      assert.equal((await dir.lookup('bob'))?.displayName, 'Robert')
    } finally {
      await admin.modify(dnOf('bob'), new Change({ operation: 'delete', modification: displayName([]) }))
    }
    for (const u of ['alice', 'carol', 'dave']) await dir.lookup(u)
    assert.equal((await dir.lookup('bob'))?.displayName, 'Bob Builder')
  })
})

describe('transport', () => {
  it('speaks StartTLS and ldaps', async () => {
    for (const options of [
      { startTls: true, tlsOptions: TLS },
      { url: server.ldapsUrl, tlsOptions: TLS },
    ]) {
      const dir = open(options)
      const alice = await dir.lookup('alice')
      assert.ok(alice)
      assert.deepEqual(await dir.verifyPassword(alice.id, 'alice-secret'), { ok: true, credential: 'password' })
    }
  })

  it('refuses a bad filter when created', () => {
    assert.throws(
      () => open({ groupFilter: '(member={dn}' }),
      (err) => err instanceof DirectoryError && err.code === 'DIRECTORY_INVALID',
    )
  })

  it('reports an unreachable, misconfigured or unverifiable server as temporary', async () => {
    const closed = open({ url: 'ldap://127.0.0.1:1', timeoutMs: 1_000 })
    await assert.rejects(closed.lookup('alice'), unavailable)
    await assert.rejects(open({ bindPassword: 'wrong' }).lookup('alice'), unavailable)
    await assert.rejects(open({ baseDn: 'dc=nowhere,dc=test' }).lookup('alice'), unavailable)
    await assert.rejects(open({ startTls: true }).lookup('alice'), unavailable)
  })

  it('times out on a stalled server and reconnects once it is back', async () => {
    const dir = open({ timeoutMs: 500, cacheTtlMs: 0 })
    const alice = await dir.lookup('alice')
    assert.ok(alice)
    // Entries cached before the stall, so the user bind (plain) and the StartTLS exchange are what time out.
    const plain = open({ timeoutMs: 500 })
    const tls = open({ timeoutMs: 500, startTls: true, tlsOptions: TLS })
    for (const d of [plain, tls]) assert.equal((await d.verifyPassword(alice.id, 'alice-secret')).ok, true)
    await server.pause()
    try {
      await assert.rejects(dir.lookup('alice'), unavailable)
      for (const d of [plain, tls]) await assert.rejects(d.verifyPassword(alice.id, 'alice-secret'), unavailable)
    } finally {
      await server.unpause()
    }
    assert.equal((await dir.lookup('alice'))?.id, alice.id)
  })

  it('closes while a bind is in flight, and twice', async () => {
    const dir = open()
    const pending = dir.lookup('alice')
    await dir.close()
    await pending.catch(() => {})
    await dir.close()
  })
})

describe('startOpenLdap', () => {
  // Fake `docker` binaries: each answers one way, so the helper's failure paths run without Docker.
  const dirs: string[] = []
  after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))))
  const fakeDocker = async (name: string, script: string) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ldap-docker-'))
    dirs.push(dir)
    const bin = path.join(dir, name)
    await writeFile(bin, `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    return bin
  }

  it('fails when Docker reports no published port, and removes the container', async () => {
    const bin = await fakeDocker('noport', 'exit 0')
    await assert.rejects(startOpenLdap(bin), /no host port for 389/)
  })

  it('fails at once on any other docker error', async () => {
    const bin = await fakeDocker('broken', 'echo "no such image" >&2; exit 1')
    await assert.rejects(startOpenLdap(bin), /no such image/)
  })

  it('times out when the server never answers a bind, and removes the container', async () => {
    const bin = await fakeDocker(
      'silent',
      '[ "$1" = port ] && echo 127.0.0.1:1; [ "$1" = logs ] && echo "Running /container/run/process/slapd/run"; exit 0',
    )
    await assert.rejects(startOpenLdap(bin, 300), /timed out waiting for an admin bind/)
  })
})

describe('sharing over LDAP', () => {
  it('runs five overlapping walks, one paused across real I/O, each with complete pages', async () => {
    const dir = open()
    const all = (await dir.search?.({ limit: 500 }))?.items.map((p) => p.id).sort()
    assert.ok(all && all.length > 2)
    type Page = { readonly items: readonly { id: string }[]; readonly next: string | null }
    const walk = async (pause: boolean) => {
      const pages: Page[] = []
      let after: string | undefined
      do {
        const page = (await dir.search?.({ limit: 1, ...(after ? { after } : {}) })) as Page
        pages.push(page)
        after = page.next ?? undefined
        if (pause) await new Promise((resolve) => setTimeout(resolve, 50))
      } while (after)
      return pages
    }
    const walks = await Promise.all([walk(true), walk(false), walk(false), walk(false), walk(false)])
    for (const pages of walks) {
      assert.ok(pages.every((p) => p.items.length === 1))
      assert.deepEqual(pages.flatMap((p) => p.items.map((i) => i.id)).sort(), all)
    }
  })

  it('searches principals for share dialogs and resolves groups through directoryPrincipals', async () => {
    const dir = open()
    const alice = await dir.lookup('alice')
    assert.ok(alice)
    const found = await dir.search?.({ search: 'ali' })
    assert.ok(found?.items.some((p) => p.id === alice.id))
    const groups = await dir.search?.({ kind: 'group' })
    assert.ok(groups?.items.length && groups.items.every((p) => p.kind === 'group'))
    assert.deepEqual(await dir.search?.({ tenant: 't1' as never }), { items: [], next: null })
    const first = await dir.search?.({ limit: 1 })
    assert.equal(first?.items.length, 1)
    const second = await dir.search?.({ limit: 1, after: first?.next as string })
    assert.ok(second?.items[0] && second.items[0].id !== first?.items[0]?.id, 'the next page, in server order')
    const r = directoryPrincipals(dir)
    const staff = (await r.search({ tenant: null, kinds: ['group'], text: 'staff', limit: 10 })).items[0]
    assert.ok(staff)
    assert.equal((await r.lookup(`$${staff.name}`))?.id, staff.id)
    assert.ok((await r.groupsOf(alice.id)).includes(staff.id))
  })
})
