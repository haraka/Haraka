import { randomBytes } from 'node:crypto'
import diagnostics_channel from 'node:diagnostics_channel'
import path from 'node:path'
import { type Infer, schema } from '@haraka/config/schema'
import {
  BOUNCE_CATEGORIES,
  type BounceCategory,
  clockServiceRef,
  HarakaError,
  importOptional,
  type Logger,
  metricsServiceRef,
  type QueueId,
  type Reply,
  type SuppressionList,
  suppressionListRef,
  type TenantId,
  type TraceId,
} from '#core'
import type { HarakaService, ServiceContext } from 'haraka'
import { ADMIN_PREFIX, suppressionAdminHandler, UNSUBSCRIBE_PREFIX, unsubscribeHandler } from './http.ts'
import { type Db, parseTarget, sqliteDb, SuppressionStore } from './store.ts'
import { readUnsubscribeToken, unsubscribeToken } from './token.ts'

/** suppression.ini; the `fbl` plugin reads it too. */
export const suppressionShape = {
  main: {
    /** `reject`: RCPT gets 550 5.7.1; `drop`: the recipient is accepted and its copy discarded. */
    action: 'enum:reject|drop=reject',
    /** `auto`: Postgres when queue.ini `store = postgres` (with its `[postgres] url`), else SQLite. */
    store: 'enum:auto|sqlite|postgres=auto',
  },
  sqlite: {
    /** Relative to the install root. */
    path: 'path=data/suppression.sqlite',
  },
  postgres: {
    /** Unset: queue.ini `[postgres] url`. */
    url: 'secret?',
    /** Postgres schema of the suppression tables. */
    schema: 'string=haraka_suppression',
  },
  bounce: {
    /** Hard bounces of one address within `window` that suppress it; 0 turns bounce suppression off. */
    threshold: { type: 'int', default: 1, min: 0 },
    /** The window `threshold` counts hard bounces in. */
    window: 'duration=30d',
    /** Bounce categories (`haraka/outbound` README) of a 5xx reply that count. */
    categories: 'list=invalid_recipient',
    /** How long a bounce entry lasts; 0: until removed. */
    expire: 'duration=0',
  },
  fbl: {
    /** The feedback-loop addresses: the `fbl` plugin takes mail to them as ARF reports. */
    addresses: 'list=',
    /** RFC 5965 feedback types that add a complaint entry. */
    types: 'list=abuse,fraud,virus',
    /**
     * Mailbox providers' report domains (a report's From domain or a parent of it) whose reports count without this
     * server's unsubscribe token in the reported message, when DKIM-signed in alignment with that From.
     */
    reporters: 'list=',
  },
  unsubscribe: {
    /** The HTTPS origin of one-click unsubscribe URLs; `https://<me>` when unset. */
    url: 'url?',
  },
} as const
export const suppressionSchema = schema(suppressionShape)
export type SuppressionConfig = Infer<typeof suppressionShape>

const HOUR = 3_600_000

/** A recipient counted as a hard bounce: a 5xx reply of one of `categories`. */
export function hardBounce(
  r: { readonly reply: Reply; readonly category?: BounceCategory },
  categories: readonly BounceCategory[],
): boolean {
  return r.reply.code >= 500 && r.category !== undefined && categories.includes(r.category)
}

/** `[bounce] categories`, checked: a misspelt name would count nothing. */
export function bounceCategories(names: readonly string[]): BounceCategory[] {
  for (const n of names)
    if (!Object.hasOwn(BOUNCE_CATEGORIES, n))
      throw new HarakaError('CONFIG_INVALID', `suppression.ini [bounce] categories: no category '${n}'`)
  return names as BounceCategory[]
}

async function openDb(ctx: ServiceContext, cfg: SuppressionConfig): Promise<{ db: Db; backend: string }> {
  const queue = ((await ctx.config.raw('queue.ini', 'ini')) ?? {}) as {
    main?: { store?: string }
    postgres?: { url?: string }
  }
  const backend =
    cfg.main.store === 'auto' ? (queue.main?.store === 'postgres' ? 'postgres' : 'sqlite') : cfg.main.store
  if (backend === 'postgres') {
    const url = cfg.postgres.url ?? queue.postgres?.url
    if (!url) throw new HarakaError('CONFIG_INVALID', 'suppression.ini store = postgres needs [postgres] url')
    const { postgresSuppressionDb } = await importOptional(
      import('@haraka/postgres'),
      '@haraka/postgres',
      'suppression.ini store = postgres',
    )
    return { db: await postgresSuppressionDb(url, cfg.postgres.schema), backend }
  }
  return { db: sqliteDb(path.resolve(ctx.root ?? process.cwd(), cfg.sqlite.path)), backend }
}

/** The bounced recipients of one attempt, as `haraka:delivery:bounced` publishes them (`haraka/outbound`). */
interface Bounced {
  readonly item: { readonly id: QueueId; readonly tenant: TenantId | null; readonly traceId: TraceId }
  readonly recipients: readonly {
    readonly address: string
    readonly reply: Reply
    readonly category?: BounceCategory
  }[]
}

/**
 * The `suppression` service: the per-tenant suppression list (`suppressionListRef`) in SQLite or Postgres, hard
 * bounces added from outbound's outcomes, the RFC 8058 one-click unsubscribe endpoint and the operator API.
 */
export async function suppressionService(ctx: ServiceContext): Promise<HarakaService> {
  const cfg = (await ctx.config.load('suppression.ini', suppressionSchema)).current().value
  const hard = bounceCategories(cfg.bounce.categories)
  const log = ctx.log.child({ origin: 'suppression' })
  const { db, backend } = await openDb(ctx, cfg)
  const store = new SuppressionStore(db)
  const clock = ctx.services.get(clockServiceRef)
  const now = () => clock.now()
  const metrics = ctx.services.get(metricsServiceRef)
  const added = metrics.counter('suppression_added_total', 'Suppression list entries added', ['reason'])
  const hits = metrics.counter('suppression_hits_total', 'Recipients found on the suppression list', ['reason'])
  // the suite's `i18n.ini [main] language`, read at start
  const serverLanguage = (((await ctx.config.raw('i18n.ini', 'ini')) ?? {}) as { main?: { language?: string } }).main
    ?.language
  const secret = await store.meta('unsubscribe_secret', () => randomBytes(32).toString('base64url'))
  let base = cfg.unsubscribe.url ?? `https://${ctx.me}`
  while (base.endsWith('/')) base = base.slice(0, -1)

  const list: SuppressionList = {
    action: cfg.main.action as SuppressionList['action'],
    async check(tenant, addresses, signal) {
      signal?.throwIfAborted()
      const found = await store.check(tenant, addresses, now())
      for (const e of found) if (e) hits.inc({ reason: e.reason })
      return found
    },
    async add(input, signal) {
      signal?.throwIfAborted()
      const target = parseTarget(input.target)
      if (target === null)
        throw new HarakaError('SUPPRESSION_INVALID', `${input.target} is neither an address nor a domain`)
      const entry = await store.add({ ...input, target, source: input.source.slice(0, 200) }, now())
      added.inc({ reason: entry.reason })
      return entry
    },
    async remove(tenant, target, signal) {
      signal?.throwIfAborted()
      return store.remove(tenant, parseTarget(target) ?? target.toLowerCase())
    },
    async list(query, signal) {
      signal?.throwIfAborted()
      return store.list(query, now())
    },
    unsubscribeUrl: (tenant, address) => `${base}${UNSUBSCRIBE_PREFIX}/${unsubscribeToken(secret, tenant, address)}`,
    unsubscribeTarget(url) {
      let path: string
      try {
        path = new URL(url).pathname
      } catch {
        return null
      }
      const at = path.lastIndexOf(`${UNSUBSCRIBE_PREFIX}/`)
      return at === -1 ? null : readUnsubscribeToken(secret, path.slice(at + UNSUBSCRIBE_PREFIX.length + 1))
    },
  }

  const pending = new Set<Promise<void>>()
  const track = (p: Promise<void>) => {
    pending.add(p)
    void p.finally(() => pending.delete(p))
  }
  const onBounced = (message: unknown) => {
    if (cfg.bounce.threshold === 0) return
    track(countBounces(message as Bounced, list, store, cfg, hard, now, log))
  }
  const bounced = diagnostics_channel.channel('haraka:delivery:bounced')
  bounced.subscribe(onBounced)
  const purge = () =>
    track(store.purge(now(), cfg.bounce.window).catch((err) => log.warn(`purge failed: ${(err as Error).message}`)))
  const purger = setInterval(purge, HOUR)
  purger.unref()

  return {
    name: 'suppression',
    provides: [{ ref: suppressionListRef, impl: list }],
    http: [
      { prefix: ADMIN_PREFIX, auth: 'operator', maxBodyBytes: 16 << 20, handle: suppressionAdminHandler(list) },
      {
        prefix: UNSUBSCRIBE_PREFIX,
        auth: 'none',
        maxBodyBytes: 4096,
        handle: unsubscribeHandler(list, secret, serverLanguage),
      },
    ],
    start: async () => purge(),
    async drain() {
      bounced.unsubscribe(onBounced)
      clearInterval(purger)
      await Promise.all(pending)
      await store.close()
    },
    health: () => [{ name: 'suppression', ok: true, detail: backend }],
  }
}

async function countBounces(
  m: Bounced,
  list: SuppressionList,
  store: SuppressionStore,
  cfg: SuppressionConfig,
  hard: readonly BounceCategory[],
  now: () => number,
  serviceLog: Logger,
): Promise<void> {
  const log = serviceLog.child({ queue_id: m.item.id, trace_id: m.item.traceId })
  const tenant = m.item.tenant
  for (const r of m.recipients) {
    if (!hardBounce(r, hard)) continue
    try {
      const count = await store.countBounce(tenant, r.address, now(), cfg.bounce.window)
      if (count < cfg.bounce.threshold) continue
      const expires = cfg.bounce.expire > 0 ? now() + cfg.bounce.expire : null
      await list.add({ tenant, target: r.address, reason: 'bounce', source: 'bounce', expires })
      await store.clearBounces(tenant, r.address)
      log.info(
        `suppressed ${r.address}: ${count} hard bounce(s), last ${r.reply.code} ${r.reply.enhanced} (${r.category})`,
      )
    } catch (err) {
      log.warn(`could not count the bounce of ${r.address}: ${(err as Error).message}`)
    }
  }
}
