import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { migrate, openSqliteDb, scramMechanism, SqlDirectory } from '@haraka/auth'
import type { DomainName } from '@haraka/core'
import { authenticator, ctx, drive, type Fixture, fixture, scramClient, text } from './support.ts'

// An unauthenticated client must not learn whether an account exists or is disabled, from the answer
// or from its timing.
let f: Fixture
before(async () => {
  f = await fixture()
})
after(() => f.close())

describe('timing', () => {
  test('an unknown login costs a password hash, as a known one does', async () => {
    const db = openSqliteDb(':memory:')
    await migrate(db)
    // a cost where a hash takes milliseconds and a lookup microseconds
    const dir = new SqlDirectory({ db, scrypt: { ln: 13, r: 8, p: 1 } })
    await dir.admin.upsertDomain({ name: 'example.com' as DomainName, tenant: null, kind: 'local' })
    const p = await dir.admin.upsertPrincipal({
      kind: 'individual',
      name: 'carol',
      tenant: null,
      account: null,
      emails: ['carol@example.com'],
      disabled: false,
    })
    await dir.admin.setPassword(p.id, 'carol-password')
    await dir.admin.upsertPrincipal({
      kind: 'shared',
      name: 'support',
      tenant: null,
      account: null,
      emails: [],
      disabled: false,
    })
    const { auth } = authenticator(dir)
    // CPU time, not wall time: a hash costs the same CPU however loaded the machine is, and the logins take turns so
    // a burst of load cannot fall on one of them only
    const cpuMs = async (login: string) => {
      const start = process.cpuUsage()
      const r = await auth.password(ctx(), 'PLAIN', login, 'wrong-password', null)
      const used = process.cpuUsage(start)
      assert.equal(r.ok, false)
      return (used.user + used.system) / 1000
    }
    const logins = ['carol', 'nobody', 'support']
    await cpuMs('carol')
    const times = new Map(logins.map((l) => [l, [] as number[]]))
    for (let i = 0; i < 7; i++) for (const login of logins) times.get(login)?.push(await cpuMs(login))
    const median = (login: string) => (times.get(login) ?? []).sort((a, b) => a - b)[3] as number
    const known = median('carol')
    for (const login of ['nobody', 'support']) {
      const other = median(login)
      assert.ok(other > known * 0.4, `${login}: ${other.toFixed(2)} ms vs a known login's ${known.toFixed(2)} ms`)
    }
    db.close()
  })
})

describe('disabled accounts', () => {
  test('a wrong password gets the same answer as for an enabled account; only the right one hears "disabled"', async () => {
    const { auth } = authenticator(f.dir)
    const wrong = await auth.password(ctx(), 'PLAIN', 'bob', 'guess', null)
    assert.equal(!wrong.ok && wrong.reason, 'bad-credentials')
    const right = await auth.password(ctx(), 'PLAIN', 'bob', 'builder1', null)
    assert.equal(!right.ok && right.reason, 'disabled')
  })

  test('SCRAM: a wrong proof is invalid-proof, the right one is refused after it checks out', async () => {
    const { auth, failures } = authenticator(f.dir)
    const scram = scramMechanism(auth, { serverSecret: Buffer.alloc(32, 1), iterations: 4096 })
    const run = async (password: string) => {
      const client = scramClient('bob', password)
      const ex = scram.start(ctx())
      const [first] = await drive(ex, client.first)
      assert.equal(first?.type, 'challenge')
      const final = client.final(text(first?.type === 'challenge' ? first.data : undefined))
      return ex.step(new TextEncoder().encode(final.message))
    }
    const wrong = await run('guess')
    assert.equal(wrong.type === 'failure' && text(wrong.data), 'e=invalid-proof')
    const right = await run('builder1')
    assert.equal(right.type, 'failure')
    assert.deepEqual(
      failures.map((x) => x.reason),
      ['bad-credentials', 'disabled'],
    )
  })
})
