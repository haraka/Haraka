import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import pg from 'pg'
import { startSink } from '../../../../conformance/outbound/sink.ts'
import { dropSchema, freshSchema, lazyPostgres } from '../../../../conformance/store/postgres.ts'
import { sha, TOKEN_A } from '../../../../plugins/bulk-inject/test/support.ts'
import { recordSink } from '../../haraka/test/support.ts'
import { createServer } from '../src/index.ts'

const db = lazyPostgres()
after(() => db.stop())

const SERVERS = 3
const REQUESTS = 2
const RECIPIENTS = 100

it('every recipient answered queued is delivered once, while Postgres refuses connections', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-suite-inject-pg-'))
  const admin = new pg.Client({ connectionString: await db.url() })
  await admin.connect()
  const schema = freshSchema()
  // servers sharing one queue (as the workers of `nodes > 1`) whose pools add up past what the server allows them: the
  // role's connection limit refuses the rest with 53300, as a server past max_connections does
  const role = `r_${schema}`
  await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'pw' CONNECTION LIMIT 4`)
  await admin.query(`GRANT CREATE ON DATABASE ${admin.database} TO ${role}`)
  const url = new URL(await db.url())
  url.username = role
  url.password = 'pw'
  const sink = await startSink()
  const servers: Awaited<ReturnType<typeof createServer>>[] = []
  try {
    for (let n = 0; n < SERVERS; n++) {
      const server = await createServer({
        config: {
          services: ['outbound', 'bulk-inject'],
          http: { main: { port: 0 } },
          queue: {
            main: { store: 'postgres', fsync: false },
            postgres: { url: url.href, schema, pool: 4 },
            bodies: { dir: path.join(tmp, 'bodies') },
          },
          outbound: {
            main: { poll: '50ms' },
            retry: { schedule: '100ms*50' },
            tls: { mode: 'none' },
            relay: { host: '127.0.0.1', port: sink.port },
          },
          'bulk-inject': {
            store: { path: path.join(tmp, `kv-${n}.sqlite`) },
            'token:acme': { secret_sha256: sha(TOKEN_A), tenant: 'acme', domains: 'acme.example' },
          },
        },
        log: { sinks: [recordSink()] },
      })
      servers.push(server)
      await server.listen()
    }
    const inject = async (server: (typeof servers)[number], first: number) => {
      const res = await fetch(`http://127.0.0.1:${server.http?.port}/api/v1/inject`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN_A}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          envelope_from: 'bounces@acme.example',
          content: { from: { email: 'news@acme.example' }, subject: 'Hi', text: 'Hello' },
          recipients: Array.from({ length: RECIPIENTS }, (_, k) => ({ email: `u${first + k}@dest.example` })),
        }),
      })
      assert.equal(res.status, 200)
      return ((await res.json()) as { recipients: { email: string; status: string }[] }).recipients
    }
    const answers = (
      await Promise.all(
        servers.flatMap((server, n) =>
          Array.from({ length: REQUESTS }, (_, r) => inject(server, (n * REQUESTS + r) * RECIPIENTS)),
        ),
      )
    ).flat()
    const queued = answers.filter((a) => a.status === 'queued').map((a) => a.email)
    assert.equal(queued.length, SERVERS * REQUESTS * RECIPIENTS)
    // three processes share four connections; a loaded machine delivers slowly, but none waits out another's idle
    // client (10 s) without a delivery
    let last = { count: 0, at: performance.now() }
    await waitFor(
      () => {
        const now = performance.now()
        if (sink.messages.length > last.count) last = { count: sink.messages.length, at: now }
        assert.ok(now - last.at < 8000, `delivery stalled at ${last.count}`)
        return sink.messages.length >= queued.length
      },
      'every queued recipient delivered',
      { timeoutMs: 90_000 },
    )
    // past the retry schedule: an attempt sent again would be in by now
    await new Promise((r) => setTimeout(r, 1000))
    const delivered = sink.messages.flatMap((m) => m.to)
    assert.equal(delivered.length, new Set(delivered).size, 'no recipient delivered twice')
    assert.deepEqual(delivered.sort(), queued.sort())
  } finally {
    for (const s of servers) await s.close()
    await sink.close()
    await dropSchema(await db.url(), schema)
    await admin.query(`DROP OWNED BY ${role}`)
    await admin.query(`DROP ROLE ${role}`)
    await admin.end()
    await fs.rm(tmp, { recursive: true, force: true })
  }
})
