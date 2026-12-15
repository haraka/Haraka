import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { createLdapDirectory } from '#auth'
import { type FakeLdap, startFakeLdap } from './fake-ldap.ts'

// Share dialogs and JMAP Principal/query page through `search`: the work for one page must grow with the page, not
// with the directory. Measured as the operations the server answers.
const BASE = 'dc=example,dc=com'
const ADMIN = `cn=admin,${BASE}`
const PEOPLE = 600
const uid = (i: number) => `u${String(i).padStart(4, '0')}`

let ldap: FakeLdap
before(async () => {
  ldap = await startFakeLdap([
    { dn: ADMIN, password: 'service-secret', attributes: {} },
    ...Array.from({ length: PEOPLE }, (_, i) => ({
      dn: `uid=${uid(i)},ou=people,${BASE}`,
      password: 'x',
      attributes: { objectClass: 'inetOrgPerson', uid: uid(i), mail: `${uid(i)}@example.com` },
    })),
    {
      dn: `cn=staff,ou=groups,${BASE}`,
      password: 'x',
      attributes: { objectClass: 'groupOfNames', cn: 'staff', member: `uid=${uid(0)},ou=people,${BASE}` },
    },
  ])
})
after(() => ldap.close())

const open = () =>
  createLdapDirectory({
    url: ldap.url,
    bindDn: ADMIN,
    bindPassword: 'service-secret',
    baseDn: BASE,
    domains: ['example.com'],
    attributes: { id: null },
  })

async function searches<T>(run: () => Promise<T>): Promise<{ value: T; searches: number }> {
  const from = ldap.ops.length
  const value = await run()
  return { value, searches: ldap.ops.slice(from).filter((o) => o.op === 'search').length }
}

describe('LDAP search', () => {
  test('hydrates only the page it returns', async () => {
    const dir = open()
    try {
      const first = await searches(async () => (await dir.search?.({ limit: 10 })) ?? { items: [], next: null })
      assert.equal(first.value.items.length, 10)
      // one scan, then per principal of the page about three searches (its entry, disabled check, groups)
      assert.ok(first.searches <= 40, `${first.searches} searches for a page of 10 among ${PEOPLE + 1}`)
      const ids = first.value.items.map((p) => p.id)
      assert.deepEqual(ids, [...ids].sort())
      assert.equal(first.value.next, ids.at(-1))
      const second = await dir.search?.({ limit: 10, after: first.value.next as string })
      assert.ok(second?.items.every((p) => p.id > (ids.at(-1) as string)))
      assert.equal(second?.items.length, 10)
    } finally {
      await dir.close()
    }
  })

  test('caps a page at 500', async () => {
    const dir = open()
    try {
      const page = await dir.search?.({ limit: 10_000 })
      assert.equal(page?.items.length, 500)
      assert.equal(page?.next, page?.items.at(-1)?.id)
      const rest = await dir.search?.({ limit: 10_000, after: page?.next as string })
      assert.equal(rest?.items.length, PEOPLE + 1 - 500)
      assert.equal(rest?.next, null)
    } finally {
      await dir.close()
    }
  })

  test('filters by kind before it pages', async () => {
    const dir = open()
    try {
      const groups = await dir.search?.({ kind: 'group' })
      assert.deepEqual(
        groups?.items.map((p) => [p.kind, p.name]),
        [['group', 'staff']],
      )
      const people = await dir.search?.({ kind: 'individual', limit: 5 })
      assert.equal(people?.items.length, 5)
      assert.ok(people?.items.every((p) => p.kind === 'individual'))
      assert.deepEqual(await dir.search?.({ kind: 'shared' }), { items: [], next: null })
    } finally {
      await dir.close()
    }
  })
})
