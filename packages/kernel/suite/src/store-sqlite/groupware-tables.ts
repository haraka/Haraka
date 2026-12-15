import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import type {
  Collection,
  CollectionId,
  CollectionKind,
  Etag,
  GroupwareQuery,
  ObjectId,
  ParsedObject,
  ScheduleTag,
  SyncToken,
} from '#groupware'
import type { CollectionRow, GroupwareAccountRow, GroupwareChangeRow, GroupwareTables, ObjectRow } from '#store'

type Row = Record<string, unknown>

const big = (v: unknown) => BigInt(v as bigint)
const str = (v: unknown) => (v === null ? null : (v as string))
/** Open time-range bounds, in ms: beyond any JS Date. */
const FAR = 8.64e15

type CollectionProps = Omit<Collection, 'id' | 'kind' | 'name' | 'syncToken' | 'createdToken'>

function toCollection(r: Row): CollectionRow {
  return {
    id: r.id as CollectionId,
    kind: r.kind as CollectionKind,
    name: r.name as string,
    ...(JSON.parse(r.props as string) as CollectionProps),
    syncToken: big(r.sync_token),
    createdToken: big(r.created_token),
  }
}

function toObject(r: Row): ObjectRow {
  let parsed: ParsedObject | undefined
  return {
    id: r.id as ObjectId,
    collection: r.collection as CollectionId,
    name: r.name as string,
    uid: r.uid as string,
    etag: r.etag as Etag,
    scheduleTag: str(r.schedule_tag) as ScheduleTag | null,
    contentType: r.content_type as string,
    data: r.data as Uint8Array,
    // parsing is most of a row's cost, and listings (etags, sync, sizes) never read it
    get parsed() {
      parsed ??= JSON.parse(r.parsed as string) as ParsedObject
      return parsed
    },
    modseq: big(r.modseq),
    createdToken: big(r.created_token),
  }
}

function toChange(r: Row): GroupwareChangeRow {
  return {
    token: big(r.token),
    kind: r.kind as CollectionKind,
    collection: r.collection as CollectionId,
    object: str(r.object) as ObjectId | null,
    name: str(r.name),
    createdToken: big(r.created_token),
    removed: r.removed === 1n,
  }
}

/** `GroupwareTables` over the account's SQLite file (schema v3). Synchronous: callers bound each call to one page. */
export class SqliteGroupwareTables implements GroupwareTables {
  db: DatabaseSync
  readonly #stmts = new Map<string, StatementSync>()
  #depth = 0

  constructor(db: DatabaseSync) {
    this.db = db
  }

  /** Statements belong to a connection: a new one prepares its own. */
  reconnect(db: DatabaseSync): void {
    this.#stmts.clear()
    this.db = db
  }

  #q(sql: string): StatementSync {
    let stmt = this.#stmts.get(sql)
    if (!stmt) {
      stmt = this.db.prepare(sql)
      stmt.setReadBigInts(true)
      this.#stmts.set(sql, stmt)
    }
    return stmt
  }

  #all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.#q(sql).all(...params) as Row[]
  }

  #get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.#q(sql).get(...params) as Row | undefined
  }

  #run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.#q(sql).run(...params).changes)
  }

  /** Nested savepoints, as `SqliteTables.atomic`; outside a transaction the outermost one is the transaction. */
  atomic<T>(fn: () => T): T {
    const name = `gw${this.#depth++}`
    this.db.exec(`SAVEPOINT ${name}`)
    try {
      const result = fn()
      this.db.exec(`RELEASE ${name}`)
      this.#depth--
      return result
    } catch (err) {
      this.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`)
      this.#depth--
      throw err
    }
  }

  account(): GroupwareAccountRow {
    const r = this.#get('SELECT * FROM gw_account WHERE id = 1') as Row
    return {
      token: big(r.token),
      trimmedBelow: big(r.trimmed_below),
      seeded: r.seeded === 1n,
      storage: Number(r.storage),
    }
  }

  setAccount(a: GroupwareAccountRow): void {
    this.#run(
      'UPDATE gw_account SET token = ?, trimmed_below = ?, seeded = ?, storage = ? WHERE id = 1',
      a.token,
      a.trimmedBelow,
      a.seeded ? 1 : 0,
      a.storage,
    )
  }

  collections(kind: CollectionKind): CollectionRow[] {
    return this.#all('SELECT * FROM gw_collection WHERE kind = ?', kind).map(toCollection)
  }

  collection(id: CollectionId): CollectionRow | undefined {
    const r = this.#get('SELECT * FROM gw_collection WHERE id = ?', id)
    return r && toCollection(r)
  }

  collectionByName(kind: CollectionKind, name: string): CollectionRow | undefined {
    const r = this.#get('SELECT * FROM gw_collection WHERE kind = ? AND name = ?', kind, name)
    return r && toCollection(r)
  }

  putCollection(c: CollectionRow): void {
    const { id, kind, name, syncToken, createdToken, ...props } = c
    this.#run(
      `INSERT INTO gw_collection (id, kind, name, props, sync_token, created_token) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET props = excluded.props, sync_token = excluded.sync_token`,
      id,
      kind,
      name,
      JSON.stringify(props),
      syncToken,
      createdToken,
    )
  }

  removeCollection(id: CollectionId): void {
    this.#run('DELETE FROM gw_collection WHERE id = ?', id)
  }

  objects(collection: CollectionId, names: readonly string[] | null, after: string, limit: number): ObjectRow[] {
    if (names === null)
      return this.#all(
        'SELECT * FROM gw_object WHERE collection = ? AND name > ? ORDER BY name LIMIT ?',
        collection,
        after,
        limit,
      ).map(toObject)
    return this.#all(
      `SELECT * FROM gw_object WHERE collection = ? AND name > ? AND name IN (SELECT value FROM json_each(?))
       ORDER BY name LIMIT ?`,
      collection,
      after,
      JSON.stringify(names),
      limit,
    ).map(toObject)
  }

  objectsById(ids: readonly ObjectId[]): ObjectRow[] {
    if (!ids.length) return []
    return this.#all('SELECT * FROM gw_object WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(ids)).map(
      toObject,
    )
  }

  objectCount(collection: CollectionId): number {
    return Number((this.#get('SELECT count(*) AS n FROM gw_object WHERE collection = ?', collection) as Row).n)
  }

  objectsByModseq(collections: readonly CollectionId[], after: SyncToken, limit: number): ObjectRow[] {
    return this.#all(
      `SELECT * FROM gw_object WHERE collection IN (SELECT value FROM json_each(?)) AND modseq > ?
       ORDER BY modseq LIMIT ?`,
      JSON.stringify(collections),
      after,
      limit,
    ).map(toObject)
  }

  objectsByUid(collections: readonly CollectionId[], uid: string): ObjectRow[] {
    return this.#all(
      'SELECT * FROM gw_object WHERE uid = ? AND collection IN (SELECT value FROM json_each(?))',
      uid,
      JSON.stringify(collections),
    ).map(toObject)
  }

  putObject(o: ObjectRow): void {
    this.removeObject(o.collection, o.name)
    const index = o.parsed.index
    const calendar = index.kind === 'calendar' ? index : null
    const { pk } = this.#get(
      `INSERT INTO gw_object (id, collection, name, uid, component, floating, span_start, window_start, window_end, etag,
         schedule_tag, content_type, data, parsed, modseq, created_token)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING pk`,
      o.id,
      o.collection,
      o.name,
      o.uid,
      calendar?.component ?? null,
      calendar?.floating ? 1 : 0,
      calendar?.start ?? null,
      calendar?.window.start ?? null,
      calendar?.window.end ?? null,
      o.etag,
      o.scheduleTag,
      o.contentType,
      o.data,
      JSON.stringify(o.parsed),
      o.modseq,
      o.createdToken,
    ) as { pk: bigint }
    for (const i of calendar?.instances ?? [])
      this.#run('INSERT INTO gw_instance (object, start, end) VALUES (?, ?, ?)', pk, i.start, i.end)
  }

  removeObject(collection: CollectionId, name: string): void {
    this.#run('DELETE FROM gw_object WHERE collection = ? AND name = ?', collection, name)
  }

  /**
   * UID, component and time range narrow in SQL: a time range keeps rows with an instance near it, plus the rows the
   * index cannot rule out (floating, dateless, the range leaving their window). Text and e-mail are the engine's.
   */
  search(q: GroupwareQuery, after: ObjectId | '', limit: number) {
    const where = ['collection IN (SELECT value FROM json_each(?))', 'id > ?']
    const params: SQLInputValue[] = [JSON.stringify(q.collections), after]
    if (q.uid !== undefined) {
      where.push('uid = ?')
      params.push(q.uid)
    }
    if (q.component !== undefined) {
      where.push('component = ?')
      params.push(q.component)
    }
    if (q.timeRange) {
      const start = q.timeRange.start ?? -FAR
      const end = q.timeRange.end ?? FAR
      where.push(`(component IS NULL OR floating = 1 OR span_start IS NULL OR ? < window_start OR ? > window_end
        OR EXISTS (SELECT 1 FROM gw_instance i WHERE i.object = gw_object.pk AND i.start < ? AND i.end >= ?))`)
      params.push(start, end, end, start)
    }
    const ids = this.#all(
      `SELECT id FROM gw_object WHERE ${where.join(' AND ')} ORDER BY id LIMIT ?`,
      ...params,
      limit,
    ).map((r) => r.id as ObjectId)
    return { ids, last: ids.length < limit ? null : (ids.at(-1) as ObjectId) }
  }

  addChange(c: GroupwareChangeRow): void {
    this.#run(
      `INSERT INTO gw_change (token, kind, collection, object, name, created_token, removed)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      c.token,
      c.kind,
      c.collection,
      c.object,
      c.name,
      c.createdToken,
      c.removed ? 1 : 0,
    )
  }

  changes(since: SyncToken, until: SyncToken, collection: CollectionId | null, limit: number): GroupwareChangeRow[] {
    return this.#all(
      `SELECT * FROM gw_change WHERE token > ? AND token <= ? AND (? IS NULL OR collection = ?)
       ORDER BY token, pos LIMIT ?`,
      since,
      until,
      collection,
      collection,
      limit,
    ).map(toChange)
  }

  trimChanges(before: SyncToken): number {
    return this.#run('DELETE FROM gw_change WHERE token < ?', before)
  }

  sharingRows(prefix: string): { readonly key: string; readonly value: string }[] {
    return this.#all(
      'SELECT key, value FROM gw_sharing WHERE substr(key, 1, length(?)) = ? ORDER BY key',
      prefix,
      prefix,
    ).map((r) => ({ key: r.key as string, value: r.value as string }))
  }

  putSharingRow(key: string, value: string | null): void {
    if (value === null) this.#run('DELETE FROM gw_sharing WHERE key = ?', key)
    else
      this.#run(
        'INSERT INTO gw_sharing (key, value) VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value',
        key,
        value,
      )
  }

  /** `GroupwareDriver.deleteAccount`: every row goes; the counter moves past every token handed out, which expire. */
  reset(): void {
    this.atomic(() => {
      this.#run('DELETE FROM gw_sharing')
      this.#run('DELETE FROM gw_change')
      this.#run('DELETE FROM gw_collection')
      this.#run('UPDATE gw_account SET token = token + 1, trimmed_below = token + 2, seeded = 0, storage = 0')
    })
  }
}
