import type { AccountId } from 'haraka/core'
import {
  type Collection,
  type CollectionId,
  type CollectionKind,
  type Etag,
  GroupwareError,
  type GroupwareQuery,
  type ObjectId,
  type ParsedObject,
  type ScheduleTag,
  type SyncToken,
} from 'haraka-suite/groupware'
import {
  type AsyncGroupwareTables,
  type CollectionRow,
  engineGroupwareDriver,
  GroupwareEngine,
  type GroupwareAccountRow,
  type GroupwareChangeRow,
  type GroupwareDriver,
  type GroupwareRunner,
  groupwareError,
  type ObjectRow,
  runAsync,
} from 'haraka-suite/store'
import type pg from 'pg'
import { type Db, query, row, rows, transaction } from './sql.ts'

type Row = Record<string, unknown>
type CollectionProps = Omit<Collection, 'id' | 'kind' | 'name' | 'syncToken' | 'createdToken'>

const OBJECT = 'id, collection, name, uid, etag, schedule_tag, content_type, data, parsed, modseq, created_token'

function toCollection(r: Row): CollectionRow {
  return {
    id: r.id as CollectionId,
    kind: r.kind as CollectionKind,
    name: r.name as string,
    ...(JSON.parse(r.props as string) as CollectionProps),
    syncToken: r.sync_token as bigint,
    createdToken: r.created_token as bigint,
  }
}

function toObject(r: Row): ObjectRow {
  const data = r.data as Buffer
  return {
    id: r.id as ObjectId,
    collection: r.collection as CollectionId,
    name: r.name as string,
    uid: r.uid as string,
    etag: r.etag as Etag,
    scheduleTag: r.schedule_tag as ScheduleTag | null,
    contentType: r.content_type as string,
    data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    parsed: JSON.parse(r.parsed as string) as ParsedObject,
    modseq: r.modseq as bigint,
    createdToken: r.created_token as bigint,
  }
}

function toChange(r: Row): GroupwareChangeRow {
  return {
    token: r.token as bigint,
    kind: r.kind as CollectionKind,
    collection: r.collection as CollectionId,
    object: r.object as ObjectId | null,
    name: r.name as string | null,
    createdToken: r.created_token as bigint,
    removed: r.removed as boolean,
  }
}

/** Open time-range bounds, in ms: beyond any JS Date. */
const FAR = 8.64e15

/** `AsyncGroupwareTables` over one transaction, for one account (`gid`). */
export class PostgresGroupwareTables implements AsyncGroupwareTables {
  readonly tx: pg.PoolClient
  readonly gid: bigint

  constructor(tx: pg.PoolClient, gid: bigint) {
    this.tx = tx
    this.gid = gid
  }

  #rows(text: string, values: readonly unknown[] = []) {
    return rows<Row>(this.tx, text, [this.gid, ...values])
  }

  async account(): Promise<GroupwareAccountRow> {
    const r = (await row<Row>(this.tx, 'SELECT token, trimmed_below, seeded, storage FROM gw_accounts WHERE gid = $1', [
      this.gid,
    ])) as Row
    return {
      token: r.token as bigint,
      trimmedBelow: r.trimmed_below as bigint,
      seeded: r.seeded as boolean,
      storage: Number(r.storage),
    }
  }

  async setAccount(a: GroupwareAccountRow): Promise<void> {
    await this.#rows(
      'UPDATE gw_accounts SET token = $2, trimmed_below = $3, seeded = $4, storage = $5 WHERE gid = $1',
      [a.token, a.trimmedBelow, a.seeded, a.storage],
    )
  }

  async collections(kind: CollectionKind): Promise<CollectionRow[]> {
    return (await this.#rows('SELECT * FROM gw_collections WHERE gid = $1 AND kind = $2', [kind])).map(toCollection)
  }

  async collection(id: CollectionId): Promise<CollectionRow | undefined> {
    const [r] = await this.#rows('SELECT * FROM gw_collections WHERE gid = $1 AND id = $2', [id])
    return r && toCollection(r)
  }

  async collectionByName(kind: CollectionKind, name: string): Promise<CollectionRow | undefined> {
    const [r] = await this.#rows('SELECT * FROM gw_collections WHERE gid = $1 AND kind = $2 AND name = $3', [
      kind,
      name,
    ])
    return r && toCollection(r)
  }

  async putCollection(c: CollectionRow): Promise<void> {
    const { id, kind, name, syncToken, createdToken, ...props } = c
    await this.#rows(
      `INSERT INTO gw_collections (gid, id, kind, name, props, sync_token, created_token)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (gid, id) DO UPDATE SET props = excluded.props, sync_token = excluded.sync_token`,
      [id, kind, name, JSON.stringify(props), syncToken, createdToken],
    )
  }

  async removeCollection(id: CollectionId): Promise<void> {
    await this.#rows('DELETE FROM gw_collections WHERE gid = $1 AND id = $2', [id])
  }

  async objects(
    collection: CollectionId,
    names: readonly string[] | null,
    after: string,
    limit: number,
  ): Promise<ObjectRow[]> {
    return (
      await this.#rows(
        `SELECT ${OBJECT} FROM gw_objects WHERE gid = $1 AND collection = $2 AND name > $3
         AND ($4::text[] IS NULL OR name = ANY($4)) ORDER BY name LIMIT $5`,
        [collection, after, names, limit],
      )
    ).map(toObject)
  }

  async objectsById(ids: readonly ObjectId[]): Promise<ObjectRow[]> {
    if (!ids.length) return []
    return (await this.#rows(`SELECT ${OBJECT} FROM gw_objects WHERE gid = $1 AND id = ANY($2)`, [ids])).map(toObject)
  }

  async objectCount(collection: CollectionId): Promise<number> {
    const [r] = await this.#rows('SELECT count(*) AS n FROM gw_objects WHERE gid = $1 AND collection = $2', [
      collection,
    ])
    return Number((r as Row).n)
  }

  async objectsByModseq(collections: readonly CollectionId[], after: SyncToken, limit: number): Promise<ObjectRow[]> {
    return (
      await this.#rows(
        `SELECT ${OBJECT} FROM gw_objects WHERE gid = $1 AND collection = ANY($2) AND modseq > $3
         ORDER BY modseq LIMIT $4`,
        [collections, after, limit],
      )
    ).map(toObject)
  }

  async objectsByUid(collections: readonly CollectionId[], uid: string): Promise<ObjectRow[]> {
    return (
      await this.#rows(`SELECT ${OBJECT} FROM gw_objects WHERE gid = $1 AND uid = $2 AND collection = ANY($3)`, [
        uid,
        collections,
      ])
    ).map(toObject)
  }

  async putObject(o: ObjectRow): Promise<void> {
    await this.removeObject(o.collection, o.name)
    const index = o.parsed.index
    const calendar = index.kind === 'calendar' ? index : null
    await this.#rows(
      `INSERT INTO gw_objects (gid, id, collection, name, uid, component, floating, span_start, window_start, window_end,
         etag, schedule_tag, content_type, data, parsed, modseq, created_token)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
      [
        o.id,
        o.collection,
        o.name,
        o.uid,
        calendar?.component ?? null,
        calendar?.floating ?? false,
        calendar?.start ?? null,
        calendar?.window.start ?? null,
        calendar?.window.end ?? null,
        o.etag,
        o.scheduleTag,
        o.contentType,
        Buffer.from(o.data.buffer, o.data.byteOffset, o.data.byteLength),
        JSON.stringify(o.parsed),
        o.modseq,
        o.createdToken,
      ],
    )
    const instances = calendar?.instances ?? []
    if (instances.length)
      await this.#rows(
        'INSERT INTO gw_instances (gid, object, start_ms, end_ms) SELECT $1, $2, unnest($3::float8[]), unnest($4::float8[])',
        [o.id, instances.map((i) => i.start), instances.map((i) => i.end)],
      )
  }

  async removeObject(collection: CollectionId, name: string): Promise<void> {
    await this.#rows('DELETE FROM gw_objects WHERE gid = $1 AND collection = $2 AND name = $3', [collection, name])
  }

  /** As `SqliteGroupwareTables.search`: UID, component and time range narrow in SQL; the engine checks the rest. */
  async search(q: GroupwareQuery, after: ObjectId | '', limit: number) {
    const values: unknown[] = [q.collections, after]
    const where = ['gid = $1', 'collection = ANY($2)', 'id > $3']
    const param = (v: unknown) => {
      values.push(v)
      return `$${values.length + 1}`
    }
    if (q.uid !== undefined) where.push(`uid = ${param(q.uid)}`)
    if (q.component !== undefined) where.push(`component = ${param(q.component)}`)
    if (q.timeRange) {
      const start = param(q.timeRange.start ?? -FAR)
      const end = param(q.timeRange.end ?? FAR)
      where.push(`(component IS NULL OR floating OR span_start IS NULL OR ${start}::float8 < window_start
        OR ${end}::float8 > window_end OR EXISTS (SELECT 1 FROM gw_instances i WHERE i.gid = gw_objects.gid
        AND i.object = gw_objects.id AND i.start_ms < ${end}::float8 AND i.end_ms >= ${start}::float8))`)
    }
    const limitParam = param(limit)
    const ids = (
      await this.#rows(`SELECT id FROM gw_objects WHERE ${where.join(' AND ')} ORDER BY id LIMIT ${limitParam}`, values)
    ).map((r) => r.id as ObjectId)
    return { ids, last: ids.length < limit ? null : (ids.at(-1) as ObjectId) }
  }

  async addChange(c: GroupwareChangeRow): Promise<void> {
    await this.#rows(
      `INSERT INTO gw_changes (gid, token, kind, collection, object, name, created_token, removed)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [c.token, c.kind, c.collection, c.object, c.name, c.createdToken, c.removed],
    )
  }

  async changes(
    since: SyncToken,
    until: SyncToken,
    collection: CollectionId | null,
    limit: number,
  ): Promise<GroupwareChangeRow[]> {
    return (
      await this.#rows(
        `SELECT token, kind, collection, object, name, created_token, removed FROM gw_changes
         WHERE gid = $1 AND token > $2 AND token <= $3 AND ($4::text IS NULL OR collection = $4)
         ORDER BY token, seq LIMIT $5`,
        [since, until, collection, limit],
      )
    ).map(toChange)
  }

  async trimChanges(before: SyncToken): Promise<number> {
    const r = await this.tx.query('DELETE FROM gw_changes WHERE gid = $1 AND token < $2', [this.gid, before])
    return r.rowCount as number
  }

  async sharingRows(prefix: string): Promise<{ readonly key: string; readonly value: string }[]> {
    return (
      await this.#rows('SELECT key, value FROM gw_sharing WHERE gid = $1 AND starts_with(key, $2) ORDER BY key', [
        prefix,
      ])
    ).map((r) => ({ key: r.key as string, value: r.value as string }))
  }

  async putSharingRow(key: string, value: string | null): Promise<void> {
    if (value === null) await this.#rows('DELETE FROM gw_sharing WHERE gid = $1 AND key = $2', [key])
    else
      await this.#rows(
        `INSERT INTO gw_sharing (gid, key, value) VALUES ($1, $2, $3)
         ON CONFLICT (gid, key) DO UPDATE SET value = excluded.value`,
        [key, value],
      )
  }
}

export interface PostgresGroupwareOptions {
  readonly pageSize: number
  readonly retries: number
}

/**
 * The groupware engine over Postgres: each call is one transaction; a write first locks the account's `gw_accounts`
 * row, so writes of one account serialise and token order is commit order. Readers get one REPEATABLE READ snapshot.
 */
export function postgresGroupwareDriver(pool: Db, opts: PostgresGroupwareOptions): GroupwareDriver {
  const engine = new GroupwareEngine()
  const runner =
    (gid: bigint): GroupwareRunner =>
    (step, mode, signal) =>
      transaction(
        pool,
        { retries: opts.retries, readOnly: mode === 'read' },
        async (tx) => {
          if (mode === 'write') await tx.query('SELECT 1 FROM gw_accounts WHERE gid = $1 FOR UPDATE', [gid])
          return runAsync(step(), new PostgresGroupwareTables(tx, gid))
        },
        signal,
      ).catch((err: unknown) => {
        throw groupwareError(err)
      })
  const gidOf = async (account: AccountId, create: boolean, signal?: AbortSignal) => {
    try {
      if (create)
        await query(pool, 'INSERT INTO gw_accounts (name) VALUES ($1) ON CONFLICT DO NOTHING', [account], signal)
      const [r] = await query<{ gid: bigint }>(pool, 'SELECT gid FROM gw_accounts WHERE name = $1', [account], signal)
      return r?.gid ?? null
    } catch (err) {
      throw groupwareError(err)
    }
  }
  return {
    name: 'postgres',
    async open(account, defaults, signal) {
      const gid = await gidOf(account, defaults !== null, signal)
      if (gid === null) throw new GroupwareError('GW_NO_COLLECTION', `account ${account} does not exist`)
      const run = runner(gid)
      if (defaults) await run(() => engine.seed(defaults), 'write', signal)
      return engineGroupwareDriver(account, engine, run, opts.pageSize)
    },
    async deleteAccount(account, signal) {
      await transaction(
        pool,
        { retries: opts.retries },
        async (tx) => {
          const r = await row<{ gid: bigint }>(tx, 'SELECT gid FROM gw_accounts WHERE name = $1 FOR UPDATE', [account])
          if (!r) return
          await tx.query('DELETE FROM gw_sharing WHERE gid = $1', [r.gid])
          await tx.query('DELETE FROM gw_changes WHERE gid = $1', [r.gid])
          await tx.query('DELETE FROM gw_collections WHERE gid = $1', [r.gid])
          // the counter moves past every token handed out, so they all expire
          await tx.query(
            'UPDATE gw_accounts SET token = token + 1, trimmed_below = token + 2, seeded = false, storage = 0 WHERE gid = $1',
            [r.gid],
          )
        },
        signal,
      ).catch((err: unknown) => {
        throw groupwareError(err)
      })
    },
    async *accounts(signal) {
      let after = ''
      for (;;) {
        const page = await query<{ name: AccountId }>(
          pool,
          'SELECT name FROM gw_accounts WHERE seeded AND name > $1 ORDER BY name LIMIT $2',
          [after, opts.pageSize],
          signal,
        ).catch((err: unknown) => {
          throw groupwareError(err)
        })
        if (page.length) yield page.map((r) => r.name)
        if (page.length < opts.pageSize) return
        after = (page.at(-1) as { name: AccountId }).name
      }
    },
  }
}
