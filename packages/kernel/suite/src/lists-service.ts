import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  directoryServiceRef,
  domainLanguage,
  openSqliteDb,
  type SqlDb,
  SqlKeyValueStore,
  webAuthServiceRef,
} from '#auth'
import { schema } from '@haraka/config/schema'
import { clockServiceRef, dnsServiceRef, importOptional, listBouncesRef, type TraceId } from 'haraka/core'
import { mailingListsRef } from '#deliver'
import {
  createListEngine,
  createRequestLimiter,
  type ListArchive,
  ListStore,
  listArchive,
  listsArchiveHandler,
  listsAdminHandler,
  listsPublicHandler,
  migrateLists,
} from '#lists'
import { type HeldList, type HeldPosts, heldPostsRef } from '#onboard/todo'
import { dmarcPolicy } from 'haraka/mailauth'
import { signMessage } from 'haraka/outbound'
import { type Destination, type QueueItem, queueStoreRef } from 'haraka/queue'
import { sharingServiceRef, storeServiceRef } from '#store'
import type { HarakaService, ServiceContext } from 'haraka'
import { trustedAuthserv } from './auth-results.ts'
import { languageOfRef } from './i18n-server.ts'
import { arcForwardSeal, dkimKeys } from './signing.ts'

export const listsSchema = schema({
  main: {
    /** The HTTPS origin of the one-click unsubscribe, confirmation and archive pages; `https://<me>` when unset. */
    url: 'url?',
    /** Hard bounces within `bounce_window` that disable a member. */
    bounce_limit: { type: 'int', default: 3, min: 1 },
    /** The window `bounce_limit` counts hard bounces in. */
    bounce_window: 'duration=30d',
    /** Held posts per list; more are deferred. */
    max_held: { type: 'int', default: 1000, min: 0 },
    /**
     * The authserv-id of the MTA in front of this server (it delivers over LMTP, or relays). On mail it handed on
     * unchecked, its topmost Authentication-Results field vouches for a poster's From; unset, posts it relays from
     * members are moderated.
     */
    trusted_authserv_id: 'host?',
  },
  /**
   * Mail sent because a stranger asked (subscribe form, `+subscribe`, `+unsubscribe`, `+help`), counted per `window`.
   * 0 turns a bound off. A stranger's post held for moderation has its own counters with the same bounds.
   */
  limits: {
    /** Per client IP (IPv6: per /64): the web client, or the SMTP client that sent the command. */
    per_ip: { type: 'int', default: 10, min: 0 },
    /** Per address asked for (the form's address, the command's sender), over every list. */
    per_address: { type: 'int', default: 3, min: 0 },
    /** Over all clients and addresses. */
    global: { type: 'int', default: 200, min: 0 },
    /** The window the limits count in. */
    window: 'duration=1h',
  },
  store: {
    /** Where lists, members and held posts live. */
    backend: 'enum:sqlite|postgres=sqlite',
    /** SQLite file; a relative path is relative to the working directory. */
    path: 'path=data/lists.sqlite',
    /** Postgres connection string. */
    url: 'secret?',
    /** Postgres schema of the list tables. */
    schema: 'string=haraka_lists',
  },
})

const toAddress = (raw: string) => {
  const at = raw.lastIndexOf('@')
  const host = raw.slice(at + 1).toLowerCase()
  return { address: raw, user: raw.slice(0, at), host, original: raw, isNull: () => false, format: () => `<${raw}>` }
}

/**
 * The `lists` service: mailing lists on list principals of the directory (`haraka-suite/lists`). It gives the delivery step
 * `mailingListsRef`, gives the `fbl` plugin `listBouncesRef`, queues each member's copy (local members through delivery, others outbound), signs it with the
 * list domain's DKIM key and seals it with `arc.ini [seal]`, serves `/lists` and the operator API `/api/v1/lists`,
 * and counts its held posts for `/api/v1/todo` (`heldPostsRef`).
 */
export async function listsService(ctx: ServiceContext): Promise<HarakaService> {
  const cfg = (await ctx.config.load('lists.ini', listsSchema)).current().value
  let db: SqlDb
  if (cfg.store.backend === 'postgres') {
    if (!cfg.store.url) throw new Error('lists.ini [store] url is required for postgres')
    const { openPostgresDb } = await importOptional(
      import('@haraka/postgres/directory'),
      '@haraka/postgres',
      'lists.ini [store] backend = postgres',
    )
    db = await openPostgresDb({ connectionString: cfg.store.url, schema: cfg.store.schema })
  } else {
    const file = path.resolve(ctx.root ?? process.cwd(), cfg.store.path)
    await fs.mkdir(path.dirname(file), { recursive: true })
    db = openSqliteDb(file)
  }
  await migrateLists(db)
  const clock = ctx.services.find(clockServiceRef)
  let archives: ListArchive | undefined
  const store = new ListStore(db, clock ? () => clock.now() : undefined, async (list, address, signal) => {
    await archives?.subscriber(list, address, signal)
  })
  const directory = ctx.services.get(directoryServiceRef)
  const dns = ctx.services.get(dnsServiceRef)
  const log = ctx.log.child({ origin: 'lists' })
  const now = clock ? () => clock.now() : undefined
  const limiterOf = (scope?: string) =>
    createRequestLimiter({
      kv: new SqlKeyValueStore(db, now, 'list_kv'),
      log,
      limits: {
        perIp: cfg.limits.per_ip,
        perAddress: cfg.limits.per_address,
        global: cfg.limits.global,
        windowMs: cfg.limits.window,
      },
      ...(scope && { scope }),
    })
  const limiter = limiterOf()
  const keys = await dkimKeys(ctx)
  const seal = await arcForwardSeal(ctx)
  const route = async (host: string): Promise<Destination> => {
    const d = await directory.domain(host)
    return d !== null && d.kind !== 'relay'
      ? { class: 'local', domain: host, transport: 'store', relay: null }
      : { class: 'remote', domain: host, transport: 'smtp', relay: null }
  }
  const url = cfg.main.url ?? `https://${ctx.me}`
  const mail = ctx.services.find(storeServiceRef)
  const sharing = ctx.services.find(sharingServiceRef)
  if (mail && sharing) archives = listArchive({ mail, sharing, directory, store, log, ...(now && { now }) })
  const engine = createListEngine({
    store,
    directory,
    secret: await store.secret(),
    url,
    async send(m, signal) {
      const queue = ctx.services.find(queueStoreRef)
      if (!queue) throw new Error('the queue is not running')
      const to = toAddress(m.to)
      const [queued] = await queue.enqueue(
        {
          traceId: m.item?.traceId ?? (randomBytes(8).toString('hex') as TraceId),
          tenant: m.item?.tenant ?? null,
          mailFrom: toAddress(m.mailFrom),
          mailParams: {},
          rcpts: [{ address: to, params: {}, destination: await route(to.host) }],
          notes: m.notes,
          origin: m.item?.origin ?? { session: null, txn: null, remoteIp: null, auth: null },
          dsn: {},
          body: new ReadableStream({
            start(c) {
              c.enqueue(m.bytes)
              c.close()
            },
          }),
        },
        signal,
      )
      return (queued as QueueItem).id
    },
    dmarc: (domain, signal) => dmarcPolicy(domain, dns, signal),
    domainLanguage: (domain) => domainLanguage(directory, domain),
    serverLanguage: () => ctx.services.find(languageOfRef)?.serverDefault() ?? 'en',
    async sign(bytes, domain, signal) {
      const found = await keys.keys(domain, signal)
      return signMessage(bytes, found)
        .map((s) => `DKIM-Signature:${s}\r\n`)
        .join('')
    },
    ...(seal && { seal: (input) => seal.changed(input) }),
    ...(archives && { archive: archives }),
    log,
    limiter,
    heldLimiter: limiterOf('held'),
    bounceLimit: cfg.main.bounce_limit,
    bounceWindowMs: cfg.main.bounce_window,
    maxHeld: cfg.main.max_held,
    ...(cfg.main.trusted_authserv_id && { trustedAuthservId: cfg.main.trusted_authserv_id }),
    ownAuthservId: (await trustedAuthserv(ctx)).own(),
    ...(now && { now }),
  })
  const language = {
    languageOf: () => ctx.services.find(languageOfRef),
    domainLanguage: (domain: string) => domainLanguage(directory, domain),
  }
  const archive =
    mail &&
    listsArchiveHandler({
      engine,
      store,
      directory,
      mail,
      ...language,
      async viewer(request, signal) {
        const verified = await ctx.services.find(webAuthServiceRef)?.verifyRequest(request, undefined, signal)
        return verified?.ok ? verified.principal.emails : null
      },
    })
  const http = {
    engine,
    store,
    directory,
    limiter,
    url,
    ...language,
    ...(archive && { archive }),
    ...(archives && { listArchive: archives }),
  }
  const heldPosts: HeldPosts = {
    async heldLists(signal) {
      const out: HeldList[] = []
      for (const [list, held] of await store.heldCounts(signal)) {
        const p = await directory.principal(list, signal)
        out.push({ list, address: p?.emails[0] ?? p?.name ?? list, held })
      }
      return out.toSorted((a, b) => a.address.localeCompare(b.address))
    },
  }
  return {
    name: 'lists',
    http: [
      { prefix: '/lists', auth: 'none', handle: listsPublicHandler(http) },
      { prefix: '/api/v1/lists', auth: 'operator', handle: listsAdminHandler(http) },
    ],
    provides: [
      { ref: mailingListsRef, impl: engine },
      { ref: heldPostsRef, impl: heldPosts },
      { ref: listBouncesRef, impl: engine },
    ],
    async drain() {
      await db.close()
    },
    health: () => [{ name: 'lists', ok: true, detail: cfg.store.backend }],
  }
}
