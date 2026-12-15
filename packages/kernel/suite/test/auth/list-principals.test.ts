import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { DomainName, PrincipalId } from 'haraka/core'
import { migrate, openSqliteDb, type SqlDb, SqlDirectory } from '#auth'

/** The SQLite directory, counting the statements it sends. */
async function counted(): Promise<{ dir: SqlDirectory; reads: () => number }> {
  const inner = openSqliteDb(':memory:')
  await migrate(inner)
  let reads = 0
  const db: SqlDb = {
    dialect: inner.dialect,
    all: (sql, params, signal) => {
      reads++
      return inner.all(sql, params, signal)
    },
    run: (sql, params, signal) => inner.run(sql, params, signal),
    transaction: (fn, signal) => inner.transaction(fn, signal),
    close: () => inner.close(),
  }
  return { dir: new SqlDirectory({ db, scrypt: { ln: 10, r: 8, p: 1 } }), reads: () => reads }
}

test('a page of principals costs a fixed number of reads, whatever its size', async () => {
  const { dir, reads } = await counted()
  const admin = dir.admin
  await admin.upsertDomain({ name: 'example.com' as DomainName, tenant: null, kind: 'local' })
  const people: PrincipalId[] = []
  for (let i = 0; i < 150; i++) {
    const p = await admin.upsertPrincipal({
      kind: 'individual',
      name: `u${String(i).padStart(3, '0')}`,
      tenant: null,
      account: null,
      emails: [`u${i}@example.com`, `alt${i}@example.com`],
      disabled: false,
      roles: i === 0 ? ['operator'] : [],
      ...(i === 1 ? { displayName: 'One', quota: { storage: 10, messages: null, mailboxes: null } } : {}),
    })
    people.push(p.id)
  }
  await admin.upsertPrincipal({
    kind: 'group',
    name: 'staff',
    tenant: null,
    account: null,
    emails: ['staff@example.com'],
    disabled: false,
    members: people.slice(0, 3),
  })
  const before = reads()
  const page = await admin.listPrincipals({ limit: 100 })
  assert.ok(reads() - before <= 4, `${reads() - before} reads for a page of 100`)
  assert.equal(page.items.length, 100)
  assert.equal(page.next, page.items.at(-1)?.name)
  for (const item of page.items) assert.deepEqual(item, await dir.principal(item.id))
  const rest = await admin.listPrincipals({ limit: 100, after: page.next as string })
  assert.equal(rest.items.length, 51)
  assert.equal(rest.next, null)
  for (const item of rest.items) assert.deepEqual(item, await dir.principal(item.id))
  assert.deepEqual(await admin.listPrincipals({ search: 'nobody' }), { items: [], next: null })
  await dir.close()
})
