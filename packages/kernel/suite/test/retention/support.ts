import type { AccountId, MailboxId, Metrics, PrincipalId, TenantId } from 'haraka/core'
import { createLogger } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import {
  type AccountStore,
  createFilesService,
  createGroupwareService,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createMemoryFilesDriver,
  createMemoryGroupwareDriver,
  createStoreService,
} from '#store'
import { createMemoryArchive, createRetention, type Owner, type PrincipalRef, type RetentionOptions } from '#retention'

export const DAY = 86_400_000
export const ORIGIN = { protocol: 'imap', session: null } as const
export const ALICE = 'alice' as AccountId
export const BOB = 'bob' as AccountId
export const CAROL = 'carol' as AccountId

/** The directory as retention sees it: alice in tenant t1, bob in t2, carol without one, a group without a mailbox. */
export const PRINCIPALS: Record<string, PrincipalRef> = {
  alice: { id: 'p-alice' as PrincipalId, name: 'alice@one.test', tenant: 't1' as TenantId, account: 'alice' },
  bob: { id: 'p-bob' as PrincipalId, name: 'bob@two.test', tenant: 't2' as TenantId, account: 'bob' },
  carol: { id: 'p-carol' as PrincipalId, name: 'carol@three.test', tenant: null, account: 'carol' },
  team: { id: 'p-team' as PrincipalId, name: 'team@one.test', tenant: 't1' as TenantId, account: null },
}

export function recordingMetrics() {
  const counts = new Map<string, number>()
  const metric = (name: string) => ({
    inc(labels: Record<string, string> = {}, by = 1) {
      const key = `${name}${Object.keys(labels).length ? JSON.stringify(labels) : ''}`
      counts.set(key, (counts.get(key) ?? 0) + by)
    },
    set() {},
    dec() {},
    observe() {},
  })
  const metrics: Metrics = { counter: metric, gauge: metric, histogram: metric }
  return { metrics, counts }
}

export const raw = (n: number | string) =>
  `From: s${n}@example.com\r\nTo: alice@one.test\r\nSubject: message ${n}\r\nMessage-ID: <m${n}@example.com>\r\n\r\nbody ${n}\r\n`

/** A memory store, groupware store and archive with retention over them, on a clock the test moves. */
export async function setup(extra: Partial<RetentionOptions> = {}) {
  let clock = Date.UTC(2026, 0, 1)
  const now = () => clock
  const driver = createMemoryDriver({ now })
  const gwDriver = createMemoryGroupwareDriver()
  const archive = createMemoryArchive()
  const { metrics, counts } = recordingMetrics()
  const owner = async (account: AccountId): Promise<Owner | null> => {
    const p = Object.values(PRINCIPALS).find((x) => x.account === account)
    return p ? { principal: p.id, tenant: p.tenant } : null
  }
  const retention = createRetention({
    archive,
    log: createLogger({ sinks: [] }, { scope: 'admin' }),
    metrics,
    now,
    owner,
    principal: async (ref) => Object.values(PRINCIPALS).find((p) => p.id === ref || p.name === ref) ?? null,
    tenantExists: async (t) => t === 't1' || t === 't2',
    actor: async () => 'tester',
    holdRefreshMs: 10_000,
    intervalMs: DAY,
    tombstoneMaxAgeMs: 0,
    pageSize: 2,
    schedule: false,
    ...extra,
  })
  const notifier = createInProcessNotifier()
  const blobs = createMemoryBlobStore()
  const store = createStoreService({
    driver,
    blobs,
    notifier,
    indexer: messageIndexer,
    hold: retention.hold,
    now,
  })
  const groupware = createGroupwareService({ driver: gwDriver, notifier, hold: retention.hold })
  const filesDriver = createMemoryFilesDriver({ now })
  const files = createFilesService({ driver: filesDriver, blobs, notifier, hold: retention.hold, now })
  retention.attach({ store, driver, groupware: gwDriver, files })
  await retention.start()
  for (const a of [ALICE, BOB, CAROL]) await store.ensureAccount(a)
  const opened: AccountStore[] = []
  const open = async (a: AccountId) => {
    const s = await store.open(a)
    opened.push(s)
    return s
  }
  const box = async (s: AccountStore, name: string) =>
    ((await s.mailboxes()).find((m) => m.name === name) as { id: MailboxId }).id
  const append = async (s: AccountStore, mailbox: string, ...ns: (number | string)[]) => {
    for (const n of ns)
      await s.append(await box(s, mailbox), [{ blob: await put(s, raw(n)), flags: [], internalDate: clock }], ORIGIN)
  }
  const api = async (method: string, route: string, body?: unknown) => {
    const res = await retention.handle(
      new Request(`http://admin/api/v1/retention${route}`, {
        method,
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      }),
    )
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }
  /** POST /runs, then GET /runs/<id> until the run ended: its final state (the report, or the failure). */
  const runNow = async (body: unknown = {}) => {
    const started = await api('POST', '/runs', body)
    if (started.status !== 202) throw new Error(`POST /runs: ${started.status} ${JSON.stringify(started.body)}`)
    for (;;) {
      const state = await api('GET', `/runs/${started.body.id}`)
      if (state.body.status !== 'running') return state.body
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
  return {
    retention,
    store,
    groupware,
    files,
    driver,
    gwDriver,
    archive,
    counts,
    open,
    box,
    append,
    api,
    runNow,
    advance: (ms: number) => {
      clock += ms
    },
    now,
    async close() {
      for (const s of opened) await s.close()
      await retention.stop()
      await store.close()
    },
  }
}

async function put(s: AccountStore, text: string) {
  const w = s.blobWriter()
  await w.write(Buffer.from(text))
  return w.commit()
}

export type Setup = Awaited<ReturnType<typeof setup>>
