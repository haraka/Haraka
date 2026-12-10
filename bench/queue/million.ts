import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { parseArgs } from 'node:util'
import type { Address, TraceId } from '@haraka/core'
import { type Destination, type EnqueueRequest, makeAddress, type QueueStore } from '@haraka/queue'
import { createPostgresQueueStore } from '@haraka/queue-postgres'
import { createSqliteQueueStore } from '@haraka/queue-sqlite'
import pg from 'pg'
import { dropSchema, freshSchema, startPostgres } from '../../conformance/store/postgres.ts'

/**
 * The million-message queue benchmark (plans/bulk-outbound.md §8.2): fills `@haraka/queue-sqlite` (or, with
 * `--store postgres`, `@haraka/queue-postgres`) with deferred items, then a fresh process opens it and measures its RSS
 * and the latency of the scheduler and admin calls. Postgres runs at `--url`, else in a `postgres:17` container; its
 * memory is the database server's, not counted here. Budgets: RSS
 * under 150 MB, `lease()` p99 under 10 ms, `ready()` p99 under 20 ms. The RSS budget applies to what the process holds
 * beyond its loaded modules (`rssMb - rssBaselineMb`): in a checkout Node strips the TypeScript of every module it
 * loads, about 70 MB before the queue opens, which published packages (plain JS) do not cost.
 */

export const BUDGET = { rssMb: 150, leaseP99Ms: 10, readyP99Ms: 20 } as const

const DAY = 86_400_000
const BODY = `From: <bench@src.test>\r\nSubject: million\r\n\r\n${'x'.repeat(76).concat('\r\n').repeat(26)}`

const address = (a: string): Address => {
  const at = a.lastIndexOf('@')
  return makeAddress({ address: a, user: a.slice(0, at), host: a.slice(at + 1), original: a })
}

const destination = (domain: string): Destination => ({ class: 'remote', domain, transport: 'smtp', relay: null })
export const domainOf = (i: number) => `d${i}.bench.test`

export function request(n: number, rcpts: number, domains: number, holdUntil?: number): EnqueueRequest {
  return {
    traceId: '0af7651916cd43dd8448eb211c80319c' as TraceId,
    tenant: null,
    mailFrom: address('bench@src.test'),
    mailParams: {},
    rcpts: Array.from({ length: rcpts }, (_, k) => {
      const domain = domainOf((n * rcpts + k) % domains)
      return { address: address(`u${n}@${domain}`), params: {}, destination: destination(domain) }
    }),
    notes: {},
    origin: { session: null, txn: null, remoteIp: '192.0.2.1', auth: null },
    dsn: {},
    ...(holdUntil === undefined ? {} : { holdUntil }),
    body: new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(BODY))
        c.close()
      },
    }),
  }
}

export interface PreloadResult {
  readonly items: number
  readonly ms: number
  readonly itemsPerSec: number
}

/** Where the queue lives: a directory for SQLite; a database, a schema and the bodies' directory for Postgres. */
export type QueueSpec =
  | { readonly store: 'sqlite'; readonly dir: string }
  | { readonly store: 'postgres'; readonly dir: string; readonly url: string; readonly schema: string }

type Opened = QueueStore & { opened: Promise<void> }

const openStore = (spec: QueueSpec, fsync: boolean): Opened =>
  spec.store === 'sqlite'
    ? createSqliteQueueStore({ dir: spec.dir, fsync })
    : createPostgresQueueStore({ url: spec.url, schema: spec.schema, dir: spec.dir, fsync })

/**
 * Enqueues `items` items held for a day, `perRequest` recipients per message, one item per recipient domain: a
 * message's items share one body. fsync is off for the fill only.
 */
export async function preload(
  spec: QueueSpec,
  items: number,
  domains: number,
  perRequest: number,
): Promise<PreloadResult> {
  const store = openStore(spec, false)
  await store.opened
  const start = performance.now()
  try {
    const holdUntil = Date.now() + DAY
    const per = Math.min(perRequest, domains)
    let done = 0
    for (let n = 0; done < items; n++) {
      const got = await store.enqueue(request(n, Math.min(per, items - done), domains, holdUntil))
      done += got.length
    }
  } finally {
    await store.close()
  }
  const ms = performance.now() - start
  return { items, ms: Math.round(ms), itemsPerSec: Math.round(items / (ms / 1000)) }
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b)
  return Number((s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0).toFixed(2))
}

async function timed<T>(fn: () => Promise<T>, into: number[]): Promise<T> {
  const t = performance.now()
  const out = await fn()
  into.push(performance.now() - t)
  return out
}

export interface Measurement {
  readonly items: number
  readonly destinations: number
  /** After loading the modules, before opening: in a repo checkout most of it is Node's TypeScript stripping. */
  readonly rssBaselineMb: number
  readonly openMs: number
  readonly rssAfterOpenMb: number
  readonly rssMb: number
  readonly heapMb: number
  readonly readyMs: { p50: number; p99: number }
  readonly statsMs: number
  readonly listMs: number
  readonly listDomainMs: number
  readonly retryNow: { items: number; ms: number }
  readonly leaseMs: { p50: number; p99: number; n: number }
  readonly completeMs: { p50: number; p99: number }
  readonly enqueueMs: { p50: number; p99: number }
}

const mb = (bytes: number) => Math.round(bytes / 1024 / 1024)

/** Opens the filled queue (fsync on, as in production) and times the calls the scheduler and the admin API make. */
export async function measure(spec: QueueSpec, leases: number): Promise<Measurement> {
  const rssBaselineMb = mb(process.memoryUsage().rss)
  const t0 = performance.now()
  const store = openStore(spec, true)
  await store.opened
  const openMs = Math.round(performance.now() - t0)
  const rssAfterOpenMb = mb(process.memoryUsage().rss)
  try {
    const ready: number[] = []
    let destinations = 0
    for (let i = 0; i < 20; i++) destinations = (await timed(() => store.ready(), ready)).length
    const one: number[] = []
    const stats = await timed(() => store.stats(), one)
    await timed(() => store.list({}, { limit: 100 }), one)
    await timed(() => store.list({ domain: domainOf(1) }, { limit: 100 }), one)
    const retried = await timed(() => store.retryNow({ domain: domainOf(0) }), one)
    const [statsMs, listMs, listDomainMs, retryMs] = one.map((x) => Math.round(x))
    const lease: number[] = []
    const complete: number[] = []
    let n = 0
    while (n < leases) {
      const got = await timed(() => store.lease(destination(domainOf(0)), 10, 60_000), lease)
      if (got.length === 0) break
      for (const l of got) {
        await timed(
          () =>
            store.complete(
              l,
              l.item.rcpts.map((r) => ({ ...r, status: 'delivered' as const })),
            ),
          complete,
        )
        n++
      }
    }
    const enqueue: number[] = []
    for (let i = 0; i < 100; i++) await timed(() => store.enqueue(request(i, 1, 1)), enqueue)
    const mem = process.memoryUsage()
    return {
      items: stats.items,
      destinations,
      rssBaselineMb,
      openMs,
      rssAfterOpenMb,
      rssMb: mb(mem.rss),
      heapMb: mb(mem.heapUsed),
      readyMs: { p50: pct(ready, 50), p99: pct(ready, 99) },
      statsMs: statsMs as number,
      listMs: listMs as number,
      listDomainMs: listDomainMs as number,
      retryNow: { items: retried, ms: retryMs as number },
      leaseMs: { p50: pct(lease, 50), p99: pct(lease, 99), n },
      completeMs: { p50: pct(complete, 50), p99: pct(complete, 99) },
      enqueueMs: { p50: pct(enqueue, 50), p99: pct(enqueue, 99) },
    }
  } finally {
    await store.close()
  }
}

export interface Report {
  readonly store: QueueSpec['store']
  readonly preload: PreloadResult
  readonly measured: Measurement
  /** SQLite: the directory. Postgres: the schema's tables, indexes and TOAST, plus the bodies' directory. */
  readonly diskMb: number
  readonly withinBudget: boolean
}

async function du(dir: string): Promise<number> {
  let bytes = 0
  for (const e of await fs.readdir(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) bytes += (await fs.stat(path.join(e.parentPath, e.name))).size
  }
  return bytes
}

async function schemaBytes(url: string, schema: string): Promise<number> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    const { rows } = await client.query<{ bytes: string }>(
      `SELECT coalesce(sum(pg_total_relation_size(c.oid)), 0) AS bytes FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'r'`,
      [schema],
    )
    return Number(rows[0]?.bytes)
  } finally {
    await client.end()
  }
}

/**
 * `--measure <spec JSON> <leases>`: the measuring child; otherwise fill, measure in a fresh process, report.
 * `--store postgres [--url <url>]`: the Postgres store, in a fresh schema dropped afterwards.
 */
export async function main(argv: string[]): Promise<Report | Measurement> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      items: { type: 'string', default: '1000000' },
      domains: { type: 'string', default: '1000' },
      'per-message': { type: 'string', default: '100' },
      leases: { type: 'string', default: '1000' },
      measure: { type: 'boolean', default: false },
      store: { type: 'string', default: 'sqlite' },
      url: { type: 'string' },
    },
  })
  if (values.measure) return measure(JSON.parse(positionals[0] as string) as QueueSpec, Number(positionals[1]))
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-bench-million-'))
  const server = values.store === 'postgres' && !values.url ? await startPostgres() : null
  const url = values.url ?? server?.url
  const spec: QueueSpec =
    values.store === 'postgres'
      ? { store: 'postgres', dir, url: url as string, schema: freshSchema() }
      : { store: 'sqlite', dir }
  try {
    const items = Number(values.items)
    const fill = await preload(spec, items, Number(values.domains), Number(values['per-message']))
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [import.meta.filename, '--measure', JSON.stringify(spec), values.leases],
      { maxBuffer: 1 << 20 },
    )
    const measured = JSON.parse(stdout) as Measurement
    const withinBudget =
      measured.rssMb - measured.rssBaselineMb < BUDGET.rssMb &&
      measured.leaseMs.p99 < BUDGET.leaseP99Ms &&
      measured.readyMs.p99 < BUDGET.readyP99Ms
    const bytes = (await du(dir)) + (spec.store === 'postgres' ? await schemaBytes(spec.url, spec.schema) : 0)
    return { store: spec.store, preload: fill, measured, diskMb: mb(bytes), withinBudget }
  } finally {
    if (spec.store === 'postgres') await dropSchema(spec.url, spec.schema)
    await server?.stop()
    await fs.rm(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  process.stdout.write(`${JSON.stringify(await main(process.argv.slice(2)), null, 2)}\n`)
}
