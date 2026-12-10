import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { Authenticator, createLdapDirectory } from '@haraka/auth'
import { waitFor } from '@haraka/testing'
import { ctx, testLog } from './support.ts'
import { type FakeLdap, type LdapOp, startFakeLdap } from './fake-ldap.ts'

// An unknown LDAP login must make the server do what a known one does, so its
// answer time cannot tell whether the account exists. Measured as the operations the server answers, not wall-clock.
const BASE = 'dc=example,dc=com'
const ADMIN = `cn=admin,${BASE}`
const ALICE = `uid=alice,ou=people,${BASE}`

let ldap: FakeLdap
before(async () => {
  ldap = await startFakeLdap([
    { dn: ADMIN, password: 'service-secret', attributes: {} },
    {
      dn: ALICE,
      password: 'alice-secret',
      attributes: { entryUUID: 'e-alice-0001', uid: 'alice', mail: 'alice@example.com' },
    },
  ])
})
after(() => ldap.close())

const summary = (ops: readonly LdapOp[]) => ({
  connections: new Set(ops.map((o) => o.conn)).size,
  binds: ops.filter((o) => o.op === 'bind').length,
  searches: ops.filter((o) => o.op === 'search').length,
  unbinds: ops.filter((o) => o.op === 'unbind').length,
  order: ops.map((o) => o.op).join(','),
})

/** Every connection that bound as a user (not the service account) has sent its unbind. */
const passwordChecksUnbound = (ops: readonly LdapOp[]) =>
  ops
    .filter((o) => o.op === 'bind' && o.dn !== ADMIN)
    .every((b) => ops.some((o) => o.conn === b.conn && o.op === 'unbind'))

/** The server's work for each attempt, on a fresh directory (cold caches), then again on the same one (warm). */
async function work(login: string, password: string, options: { disabledFilter?: null } = {}) {
  const directory = createLdapDirectory({
    url: ldap.url,
    bindDn: ADMIN,
    bindPassword: 'service-secret',
    baseDn: BASE,
    domains: ['example.com'],
    ...options,
  })
  const auth = new Authenticator({ directory, log: testLog().log })
  // an earlier directory's close() may still deliver its unbind; only this directory's connections count
  const earlier = new Set(ldap.ops.map((o) => o.conn))
  const out = []
  try {
    for (let i = 0; i < 2; i++) {
      const from = ldap.ops.length
      const r = await auth.password(ctx(), 'PLAIN', login, password, null)
      assert.equal(r.ok, false)
      const ops = () => ldap.ops.slice(from).filter((o) => !earlier.has(o.conn))
      // the directory's unbind of a password-check connection is sent without waiting for the server
      await waitFor(() => passwordChecksUnbound(ops()), 'the unbind of each password-check connection')
      out.push(summary(ops()))
    }
  } finally {
    await directory.close()
  }
  return out
}

describe('LDAP decoy', () => {
  test('an unknown login makes the server do what a wrong password for a known one does', async () => {
    const known = await work('alice', 'wrong-password')
    assert.equal(known[0]?.binds, 2, 'service bind and the user bind')
    assert.deepEqual(await work('nobody', 'wrong-password'), known)
    assert.deepEqual(await work('nobody@example.com', 'wrong-password'), known)
  })

  test('also without the disabled check', async () => {
    const known = await work('alice', 'wrong-password', { disabledFilter: null })
    assert.deepEqual(await work('nobody', 'wrong-password', { disabledFilter: null }), known)
  })

  test('an empty password binds nothing, known or not', async () => {
    const known = await work('alice', '')
    assert.equal(known[1]?.binds, 0)
    assert.deepEqual(await work('nobody', ''), known)
  })

  test('the decoy bind names an entry that does not exist', async () => {
    const from = ldap.ops.length
    await work('nobody', 'wrong-password')
    const binds = ldap.ops.slice(from).filter((o) => o.op === 'bind' && o.dn !== ADMIN)
    assert.ok(binds.length > 0)
    for (const b of binds) assert.match(b.dn, /^cn=haraka-decoy-[0-9a-f]{16},dc=example,dc=com$/)
  })
})
