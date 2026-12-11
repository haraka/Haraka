import fs from 'node:fs/promises'
import path from 'node:path'
import { directoryServiceRef, openSqliteDb, type SqlDb, SqlKeyValueStore } from '@haraka/auth'
import { bulkInjectSchema, createInjector, type DomainOwner, type InjectToken, parseTokens } from '@haraka/bulk-inject'
import { clockServiceRef, importOptional, kvServiceRef, suppressionListRef } from '@haraka/core'
import { signMessage } from '@haraka/outbound'
import { type Destination, queueStoreRef } from '@haraka/queue'
import type { HarakaService, ServiceContext } from 'haraka'
import { dkimKeys } from './signing.ts'

async function openStore(
  ctx: ServiceContext,
  store: { backend: string; path: string; url: string | null; schema: string },
) {
  if (store.backend === 'postgres') {
    if (!store.url) throw new Error('bulk-inject.ini [store] url is required for postgres')
    const { openPostgresDb } = await importOptional(
      import('@haraka/postgres/directory'),
      '@haraka/postgres',
      'bulk-inject.ini [store] backend = postgres',
    )
    return openPostgresDb({ connectionString: store.url, schema: store.schema })
  }
  const file = path.resolve(ctx.root ?? process.cwd(), store.path)
  await fs.mkdir(path.dirname(file), { recursive: true })
  return openSqliteDb(file)
}

/**
 * The `bulk-inject` service: `POST /api/v1/inject` (`@haraka/bulk-inject`) with bulk-inject.ini. Each copy is signed
 * with its From domain's DKIM key (as dkim_sign signs relayed mail) and queued for outbound; the suppression list
 * (`suppressionListRef`) and the directory (tenants' domains, local delivery) are used when the install has them.
 */
export async function bulkInjectService(ctx: ServiceContext): Promise<HarakaService> {
  const handle = await ctx.config.load('bulk-inject.ini', bulkInjectSchema)
  const cfg = handle.current().value
  const log = ctx.log.child({ origin: 'bulk-inject' })
  const rawIni = async () => ((await ctx.config.raw('bulk-inject.ini', 'ini')) ?? {}) as Record<string, unknown>
  // a broken token section fails the boot
  const bootRaw = await rawIni()
  let known: { raw: unknown; tokens: ReadonlyMap<string, InjectToken> } = { raw: bootRaw, tokens: parseTokens(bootRaw) }
  /**
   * Read per request: the loader caches the parsed file until it changes, so an edit (a revoked token) applies to the
   * next request. A broken edit keeps the tokens of the last good file.
   */
  const currentTokens = async (): Promise<ReadonlyMap<string, InjectToken>> => {
    let raw: Record<string, unknown>
    try {
      raw = await rawIni()
    } catch (err) {
      log.child({ scope: 'config' }).error(`bulk-inject.ini: ${(err as Error).message}: keeping the previous tokens`)
      return known.tokens
    }
    if (raw === known.raw) return known.tokens
    try {
      known = { raw, tokens: parseTokens(raw) }
    } catch (err) {
      log.child({ scope: 'config' }).error(`${(err as Error).message}: keeping the previous tokens`)
      known = { raw, tokens: known.tokens }
    }
    return known.tokens
  }
  if (known.tokens.size === 0)
    log.child({ scope: 'boot' }).warn('bulk-inject.ini has no [token:<name>] section: every request is refused')
  let db: SqlDb | null = null
  const clock = ctx.services.find(clockServiceRef)
  const now = clock ? () => clock.now() : Date.now
  let kv = ctx.services.find(kvServiceRef)
  if (kv === undefined) {
    db = await openStore(ctx, cfg.store)
    await db.run(
      'CREATE TABLE IF NOT EXISTS bulk_inject_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at BIGINT)',
    )
    kv = new SqlKeyValueStore(db, now, 'bulk_inject_kv')
  }
  const directory = ctx.services.find(directoryServiceRef)
  const domainOwner: DomainOwner = async (domain, signal) => {
    const d = await directory?.domain(domain, signal)
    return d ? { tenant: d.tenant } : null
  }
  const route = async (domain: string, signal?: AbortSignal): Promise<Destination> => {
    const d = await directory?.domain(domain, signal)
    return d && d.kind !== 'relay'
      ? { class: 'local', domain, transport: 'store', relay: null }
      : { class: 'remote', domain, transport: 'smtp', relay: null }
  }
  const keys = await dkimKeys(ctx)
  const injector = createInjector({
    settings: () => {
      const m = handle.current().value.main
      return {
        maxRecipients: m.max_recipients,
        maxMessageSize: m.max_message_size,
        rate: m.rate,
        idempotencyWindowMs: m.idempotency_window,
        poolHeader: m.pool_header,
        templateIterations: m.template_iterations,
        templateDepth: m.template_depth,
      }
    },
    tokens: currentTokens,
    kv,
    queue: () => ctx.services.find(queueStoreRef),
    route,
    domainOwner,
    // the suppression service may come after this one in config/services
    suppression: () => ctx.services.find(suppressionListRef),
    async sign(message, domain) {
      return signMessage(message, await keys.keys(domain))
        .map((s) => `DKIM-Signature:${s}\r\n`)
        .join('')
    },
    log,
    now,
  })
  return {
    name: 'bulk-inject',
    http: [
      {
        prefix: '/api/v1/inject',
        // the injector checks its own tokens: they are not operator credentials
        auth: 'none',
        get maxBodyBytes() {
          return handle.current().value.main.max_body
        },
        handle: (request, signal, client) => injector.handle(request, signal, client),
      },
    ],
    async drain() {
      await db?.close()
    },
  }
}
