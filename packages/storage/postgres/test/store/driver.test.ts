import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId, MailboxId } from 'haraka/core'
import { type MailStoreDriver, StoreError, uidSet } from 'haraka-suite/store'
import { createPostgresDriver, type PostgresDriverOptions, SCHEMA_VERSION } from '#store'
import { closedPort, waitFor } from '@haraka/testing'
import pg from 'pg'
import { collect } from '../../../../../conformance/store/kit.ts'
import { freshSchema, lazyPostgres, waitForPostgres } from '../../../../../conformance/store/postgres.ts'
import { newMessage } from './support/workload.ts'

const ALICE = 'alice' as AccountId
const server = lazyPostgres()
let url: string
let admin: pg.Client
const opened: MailStoreDriver[] = []

before(async () => {
  url = await server.url()
  admin = new pg.Client({ connectionString: url })
  await admin.connect()
})
after(async () => {
  for (const d of opened) await d.close().catch(() => {})
  await admin.end()
  await server.stop()
})

const code =
  (c: string, temporary?: boolean) =>
  (err: unknown): boolean =>
    err instanceof StoreError && err.code === c && (temporary === undefined || err.temporary === temporary)

function driver(opts: Partial<PostgresDriverOptions> = {}): MailStoreDriver {
  const d = createPostgresDriver({ connectionString: url, schema: freshSchema(), ...opts })
  opened.push(d)
  return d
}

async function account(opts: Partial<PostgresDriverOptions> = {}) {
  const schema = opts.schema ?? freshSchema()
  const d = driver({ ...opts, schema })
  await d.migrate()
  await d.createAccount(ALICE, {
    mailboxes: [
      { name: 'INBOX', specialUse: [] },
      { name: 'Archive', specialUse: [] },
    ],
  })
  const a = await d.open(ALICE)
  const ids = Object.fromEntries((await a.mailboxes()).map((m) => [m.name, m.id])) as Record<string, MailboxId>
  return { d, a, schema, inbox: ids.INBOX as MailboxId, archive: ids.Archive as MailboxId }
}

/** Retries a call while it is STORE_UNAVAILABLE (a connection slower than the pool's wait, a dropped client). */
async function untilAvailable<T>(call: () => Promise<T>, tries = 100): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await call()
    } catch (err) {
      if (i === tries || !code('STORE_UNAVAILABLE')(err)) throw err
      await new Promise((r) => setTimeout(r, 20))
    }
  }
}

/** Waits until a backend of this database waits on a lock (the call under test is blocked). */
function blocked(): Promise<number> {
  return waitFor(async () => {
    const { rows } = await admin.query(
      `SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
    )
    return rows[0]?.pid as number | undefined
  }, 'a backend waiting on a lock')
}

describe('store-postgres test server', () => {
  it('waiting for an unreachable server gives up after the timeout', async () => {
    await assert.rejects(waitForPostgres(`postgres://x:y@127.0.0.1:${await closedPort()}/none`, 300))
  })

  it('a lazy server that never started stops at once', () => lazyPostgres().stop())
})

describe('store-postgres schema', () => {
  it('refuses a schema name that needs quoting', () => {
    assert.throws(() => createPostgresDriver({ schema: 'Bad-Name' }), code('STORE_CANNOT'))
  })

  it('migrate creates, is idempotent and serialises concurrent callers', async () => {
    const schema = freshSchema()
    const drivers = [1, 2, 3, 4, 5].map(() => driver({ schema }))
    const results = await Promise.all(drivers.map((d) => d.migrate()))
    assert.deepEqual(results.map((r) => r.from).toSorted(), [
      0,
      SCHEMA_VERSION,
      SCHEMA_VERSION,
      SCHEMA_VERSION,
      SCHEMA_VERSION,
    ])
    assert.ok(results.every((r) => r.to === SCHEMA_VERSION))
    assert.deepEqual(await drivers[0]?.migrate(), { from: SCHEMA_VERSION, to: SCHEMA_VERSION })
  })

  it('refuses a schema newer than the code, and verify reports it', async () => {
    const { d, a, schema } = await account()
    await admin.query(`UPDATE ${schema}.schema_version SET version = 99`)
    await assert.rejects(d.migrate(), code('STORE_SCHEMA'))
    assert.deepEqual(
      (await a.verify()).problems.map((p) => p.code),
      ['schema-version'],
    )
  })

  it('an unmigrated schema is STORE_SCHEMA', async () => {
    await assert.rejects(driver().open(ALICE), code('STORE_SCHEMA'))
  })
})

describe('store-postgres errors', () => {
  it('a closed driver refuses calls with the pg pool error', async () => {
    const d = createPostgresDriver({ connectionString: url })
    await d.close()
    await assert.rejects(d.open(ALICE), (err) => !(err instanceof StoreError) && /after calling end/.test(String(err)))
  })

  it('an unreachable server is STORE_UNAVAILABLE and temporary', async () => {
    const d = createPostgresDriver({ connectionString: `postgres://x:y@127.0.0.1:${await closedPort()}/none` })
    await assert.rejects(d.open(ALICE), code('STORE_UNAVAILABLE', true))
    await d.close()
  })

  it('pool exhaustion and a terminated backend are STORE_UNAVAILABLE; the driver recovers', async () => {
    const { schema, inbox } = await account()
    // one pooled connection and a short wait for it: what makes a second call exhaust the pool
    const one = driver({ schema, pool: { max: 1, connectionTimeoutMillis: 200 } })
    // under load a fresh connection can take longer than the 200 ms: retry until the pool holds one
    const a = await untilAvailable(() => one.open(ALICE))
    await untilAvailable(() => a.status(inbox))
    await admin.query('BEGIN')
    await admin.query(`SELECT 1 FROM ${schema}.mailboxes WHERE id = $1 FOR UPDATE`, [inbox])
    const append = a.append(inbox, [newMessage('1')]).catch((err: unknown) => err)
    const pid = await blocked()
    // the only connection waits on the lock until it is terminated, so this wait always runs out
    await assert.rejects(a.status(inbox), code('STORE_UNAVAILABLE', true))
    await admin.query('SELECT pg_terminate_backend($1)', [pid])
    assert.ok(code('STORE_UNAVAILABLE', true)(await append))
    await admin.query('ROLLBACK')
    assert.equal((await untilAvailable(() => a.status(inbox))).messages, 0)
    // the pool drops an idle client whose server went away and connects anew
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()`,
    )
    assert.equal((await untilAvailable(() => a.status(inbox))).messages, 0)
  })

  it('a deadlock is retried; with no retries left it is STORE_UNAVAILABLE', async () => {
    // Postgres checks for a deadlock once, deadlock_timeout after a backend starts waiting. The driver (1 s) must check
    // after the admin is queued, so it is the victim. Under load the admin can queue late; then the admin (3 s) is the
    // victim, the move goes through without a retry, and the round is repeated.
    const round = async (retries: number) => {
      const { a, schema, inbox, archive } = await account({ retries, pool: { options: '-c deadlock_timeout=1000' } })
      await a.append(inbox, [newMessage('1')])
      await admin.query("SET deadlock_timeout = '3s'")
      await admin.query('BEGIN')
      await admin.query(`SELECT 1 FROM ${schema}.mailboxes WHERE id = $1 FOR UPDATE`, [archive])
      const move = a.copy(inbox, uidSet([1]), archive, true).then(
        (r) => r.mapping,
        (err: StoreError) => err.code,
      )
      await blocked()
      const adminVictim = await admin.query(`SELECT 1 FROM ${schema}.mailboxes WHERE id = $1 FOR UPDATE`, [inbox]).then(
        () => false,
        (err: { code?: string }) => err.code === '40P01',
      )
      await admin.query(adminVictim ? 'ROLLBACK' : 'COMMIT')
      await admin.query('RESET deadlock_timeout')
      const result = await move
      return adminVictim ? null : result
    }
    for (const retries of [5, 0]) {
      let result: Awaited<ReturnType<typeof round>> = null
      for (let attempt = 0; attempt < 5 && result === null; attempt++) result = await round(retries)
      assert.deepEqual(result, retries ? [[1, 1]] : 'STORE_UNAVAILABLE', `retries ${retries}`)
    }
  })

  it('a racing CREATE of the same name is STORE_EXISTS', async () => {
    const { a, schema } = await account()
    const { rows } = await admin.query(`SELECT aid FROM ${schema}.accounts`)
    await admin.query('BEGIN')
    await admin.query(`INSERT INTO ${schema}.mailboxes VALUES ($1, 99, 'Race', '{}', 1, 1, 0, 0, 0)`, [rows[0].aid])
    const create = a.createMailbox('Race', {}).catch((err: unknown) => err)
    await blocked()
    await admin.query('COMMIT')
    assert.ok(code('STORE_EXISTS')(await create))
  })

  it('maps constraint, data and permission failures to StoreErrors', async () => {
    const { a, schema, inbox } = await account()
    const m = newMessage('1')
    const broken = { ...m, index: { ...m.index, sort: { ...m.index.sort, date: undefined as unknown as number } } }
    await assert.rejects(a.append(inbox, [broken]), code('STORE_INVARIANT'))
    await assert.rejects(a.setMetadata(null, [{ name: '/private/a\0b', value: null }]), code('STORE_CANNOT'))
    await admin.query(
      `DROP ROLE IF EXISTS outsider; CREATE ROLE outsider LOGIN PASSWORD 'p'; GRANT USAGE ON SCHEMA ${schema} TO outsider`,
    )
    const outsider = driver({ schema, connectionString: url.replace('postgres:haraka@', 'outsider:p@') })
    await assert.rejects(outsider.open(ALICE), code('STORE_UNAVAILABLE', false))
  })
})

describe('store-postgres data', () => {
  it('keeps strings jsonb cannot hold: NUL, lone surrogates, the escape mark', async () => {
    const { a, inbox } = await account()
    const m = newMessage('1')
    const odd = ['nul\0byte', 'lone \ud800 high', 'lone \udc00 low', '\uE000marked', 'plain ✓ 😀']
    const index = { ...m.index, preview: odd[0] as string, text: { ...m.index.text, attachmentNames: odd } }
    await a.append(inbox, [{ ...m, index }])
    const [meta] = await collect(a.meta(inbox, uidSet([1]), ['index', 'preview']))
    assert.deepEqual(meta?.index, index)
    assert.equal(meta?.preview, odd[0])
  })

  it('renames and deletes a mailbox whose name has characters outside the BMP with its children', async () => {
    const { a } = await account()
    const parent = await a.createMailbox('📁', {})
    await a.createMailbox('📁/a', {})
    await assert.rejects(a.deleteMailbox(parent.id), code('STORE_CANNOT'))
    await a.renameMailbox(parent.id, 'Files')
    assert.deepEqual(
      (await a.mailboxes()).map((m) => m.name).filter((n) => n.startsWith('Files')),
      ['Files', 'Files/a'],
    )
    assert.equal((await a.verify()).ok, true)
  })

  it('refuses an append past the last UID and a mailbox past the last UIDVALIDITY', async () => {
    const { a, schema, inbox } = await account()
    await admin.query(`UPDATE ${schema}.mailboxes SET uid_next = 4294967295 WHERE id = $1`, [inbox])
    await assert.rejects(a.append(inbox, [newMessage('1'), newMessage('2')]), code('STORE_LIMIT'))
    await a.append(inbox, [newMessage('3')])
    await admin.query(`UPDATE ${schema}.accounts SET uid_validity = 4294967295`)
    await assert.rejects(a.createMailbox('Full', {}), code('STORE_LIMIT'))
  })

  it('a deleted account fails cleanly under an open driver', async () => {
    const { d, a, inbox } = await account()
    await d.deleteAccount(ALICE)
    await assert.rejects(a.highestModseq(), code('STORE_NO_MAILBOX'))
    await assert.rejects(a.setMetadata(null, []), code('STORE_NO_MAILBOX'))
    await assert.rejects(a.createMailbox('X', {}), code('STORE_NO_MAILBOX'))
    await assert.rejects(a.status(inbox), code('STORE_NO_MAILBOX'))
  })

  it('lists accounts in pages; takes the server from pool options', async () => {
    const d = driver({ pageSize: 2, connectionString: undefined, pool: { connectionString: url } })
    await d.migrate()
    for (const name of ['c', 'a', 'b', 'd']) await d.createAccount(name as AccountId, { mailboxes: [] })
    assert.deepEqual(await collect(d.accounts()), ['a', 'b', 'c', 'd'])
  })

  it('verify reports every broken invariant', async () => {
    const { a, schema, inbox, archive } = await account()
    await a.append(inbox, [newMessage('1', ['\\Seen']), newMessage('2')])
    await a.createMailbox('P/Q', {})
    await a.setMetadata(archive, [{ name: '/private/x', value: Buffer.from('1') }])
    const s = (q: string) => admin.query(q.replaceAll('$s', schema))
    await s(`UPDATE $s.mailboxes SET uid_validity = (SELECT uid_validity FROM $s.mailboxes WHERE name = 'INBOX')
             WHERE name = 'Archive'`)
    await s(`UPDATE $s.mailboxes SET uid_validity = 4294967000, highest_modseq = 9999 WHERE name = 'P/Q'`)
    await s(`DELETE FROM $s.mailboxes WHERE name = 'P'`)
    await s(`UPDATE $s.messages SET uid = 7 WHERE uid = 2`)
    await s(`UPDATE $s.messages SET modseq = 9998, flags_lower = '{\\SEEN}' WHERE uid = 1`)
    await s(`UPDATE $s.accounts SET storage = storage + 1, trimmed_below = 2`)
    await s(`INSERT INTO $s.changes (aid, modseq, type, entry) SELECT aid, 1, 'metadata', '{}' FROM $s.accounts`)
    await s(`INSERT INTO $s.changes (aid, modseq, type, entry) SELECT aid, 10000, 'metadata', '{}' FROM $s.accounts`)
    await s(`INSERT INTO $s.metadata SELECT aid, 77, '/private/y', '\\x00' FROM $s.accounts`)
    const report = await a.verify()
    assert.equal(report.ok, false)
    assert.deepEqual([...new Set(report.problems.map((p) => p.code))].toSorted(), [
      'changelog-above-account',
      'changelog-order',
      'changelog-trim',
      'flags-lower',
      'metadata-orphan',
      'modseq-above-account',
      'modseq-above-mailbox',
      'orphan',
      'quota-counters',
      'uid-above-uidnext',
      'uidvalidity-counter',
      'uidvalidity-reused',
    ])
  })

  it('an aborted signal stops pages and transactions before any statement', async () => {
    const { a, inbox } = await account()
    const ac = new AbortController()
    ac.abort()
    const s = ac.signal
    await assert.rejects(a.append(inbox, [newMessage('1')], s))
    await assert.rejects(collect(a.meta(inbox, uidSet([1]), [], s)))
    await assert.rejects(collect(a.changedUids(inbox, 0n, s)))
    await assert.rejects(a.query(inbox, { key: 'all' }, s))
    await assert.rejects(a.sort(inbox, [], uidSet([1]), s))
    await assert.rejects(a.getAcl(inbox, s))
    await assert.rejects(a.getMetadata(null, [], { depth: 0 }, s))
    await assert.rejects(a.quota(s))
    await assert.rejects(a.highestModseq(s))
    assert.equal((await a.status(inbox)).messages, 0)
  })
})
