import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import type { BlobId, PrincipalId } from 'haraka/core'
import { type FileCondition, type FileFilter, type FileNodeId, type FileQuery, type NodeRole, ROOT_ID } from '#files'
import type {
  FileAclRow,
  FileChangeRow,
  FileLockRow,
  FileNodeRow,
  FilesAccountRow,
  FilesTables,
  FileSubscriptionRow,
  NodeState,
} from '#store'

type Row = Record<string, unknown>

const big = (v: unknown) => BigInt(v as bigint)
const str = (v: unknown) => (v === null ? null : (v as string))

function toNode(r: Row): FileNodeRow {
  return {
    id: r.id as FileNodeId,
    parent: str(r.parent) as FileNodeId | null,
    name: r.name as string,
    nameKey: r.name_key as string,
    type: r.type === 1n ? 'file' : 'directory',
    role: str(r.role) as NodeRole | null,
    blob: str(r.blob) as BlobId | null,
    size: Number(r.size),
    mediaType: str(r.media_type),
    executable: r.executable === 1n,
    created: Number(r.created),
    modified: Number(r.modified),
    accessed: Number(r.accessed),
    changed: Number(r.changed),
    modseq: big(r.modseq),
    createdToken: big(r.created_token),
    syncToken: big(r.sync_token),
    trashed:
      r.trashed_at === null
        ? null
        : { at: Number(r.trashed_at), parent: r.restore_parent as FileNodeId, name: r.restore_name as string },
    state: Number(r.state) as NodeState,
  }
}

const toAcl = (r: Row): FileAclRow => ({
  node: r.node as FileNodeId,
  grantee: r.grantee as string,
  rights: r.rights as string,
})

const toLock = (r: Row): FileLockRow => ({
  token: r.token as string,
  node: r.node as FileNodeId,
  principal: r.principal as PrincipalId,
  owner: str(r.owner),
  infinite: r.infinite === 1n,
  expiresAt: Number(r.expires),
  created: Number(r.created),
})

const toChange = (r: Row): FileChangeRow => ({
  token: big(r.token),
  node: r.node as FileNodeId,
  parent: str(r.parent) as FileNodeId | null,
  name: r.name as string,
  op: r.op as FileChangeRow['op'],
  isDir: r.is_dir === 1n,
  createdToken: big(r.created_token),
})

const SUBTREE = `WITH RECURSIVE sub(id, depth) AS (
  SELECT value, 0 FROM json_each(?)
  UNION ALL SELECT n.id, sub.depth + 1 FROM file_node n JOIN sub ON n.parent = sub.id)`

/**
 * What a filter's plain conditions let SQL rule out. Only conditions every row must meet narrow (a plain condition, or
 * the members of an AND); OR, NOT and the text conditions are the engine's.
 */
function narrow(filter: FileFilter | null, where: string[], params: SQLInputValue[]): void {
  if (filter === null) return
  if ('operator' in filter) {
    if (filter.operator === 'AND') for (const f of filter.conditions) narrow(f, where, params)
    return
  }
  const c: FileCondition = filter
  const add = (sql: string, ...values: SQLInputValue[]) => {
    where.push(sql)
    params.push(...values)
  }
  if (c.parentId !== undefined) add('parent = ?', c.parentId)
  if (c.isTopLevel !== undefined) add(c.isTopLevel ? 'parent = ?' : 'parent <> ?', ROOT_ID)
  if (c.nodeType !== undefined) add('type = ?', c.nodeType === 'file' ? 1 : 0)
  if (c.role !== undefined) add('role = ?', c.role)
  if (c.hasAnyRole !== undefined) where.push(c.hasAnyRole ? 'role IS NOT NULL' : 'role IS NULL')
  if (c.blobId !== undefined) add('blob = ?', c.blobId)
  if (c.isExecutable !== undefined) add('executable = ?', c.isExecutable ? 1 : 0)
  if (c.createdBefore !== undefined) add('created < ?', c.createdBefore)
  if (c.createdAfter !== undefined) add('created >= ?', c.createdAfter)
  if (c.modifiedBefore !== undefined) add('modified < ?', c.modifiedBefore)
  if (c.modifiedAfter !== undefined) add('modified >= ?', c.modifiedAfter)
  if (c.accessedBefore !== undefined) add('accessed < ?', c.accessedBefore)
  if (c.accessedAfter !== undefined) add('accessed >= ?', c.accessedAfter)
  if (c.minSize !== undefined) add('size >= ?', c.minSize)
  if (c.maxSize !== undefined) add('size < ?', c.maxSize)
}

/** `FilesTables` over the account's SQLite file (schema v5). Synchronous: callers bound each call to one page. */
export class SqliteFilesTables implements FilesTables {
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
    const name = `files${this.#depth++}`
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

  account(): FilesAccountRow {
    const r = this.#get('SELECT * FROM file_account WHERE id = 1') as Row
    return {
      token: big(r.token),
      trimmedBelow: big(r.trimmed_below),
      seeded: r.seeded === 1n,
      storage: Number(r.storage),
      nodes: Number(r.nodes),
    }
  }

  setAccount(a: FilesAccountRow): void {
    this.#run(
      'UPDATE file_account SET token = ?, trimmed_below = ?, seeded = ?, storage = ?, nodes = ? WHERE id = 1',
      a.token,
      a.trimmedBelow,
      a.seeded ? 1 : 0,
      a.storage,
      a.nodes,
    )
  }

  node(id: FileNodeId): FileNodeRow | undefined {
    const r = this.#get('SELECT * FROM file_node WHERE id = ?', id)
    return r && toNode(r)
  }

  child(parent: FileNodeId, nameKey: string): FileNodeRow | undefined {
    const r = this.#get('SELECT * FROM file_node WHERE parent = ? AND name_key = ? AND state = 0', parent, nameKey)
    return r && toNode(r)
  }

  children(parent: FileNodeId, after: string, limit: number): FileNodeRow[] {
    const cut = after.indexOf('\u0000')
    const key = cut < 0 ? after : after.slice(0, cut)
    const last = cut < 0 ? '' : after.slice(cut + 1)
    return this.#all(
      `SELECT * FROM file_node WHERE parent = ? AND state = 0 AND (name_key, id) > (?, ?)
       ORDER BY name_key, id LIMIT ?`,
      parent,
      key,
      last,
      limit,
    ).map(toNode)
  }

  childCount(parent: FileNodeId): number {
    return Number((this.#get('SELECT count(*) AS n FROM file_node WHERE parent = ? AND state = 0', parent) as Row).n)
  }

  byRole(role: NodeRole): FileNodeRow | undefined {
    const r = this.#get('SELECT * FROM file_node WHERE role = ? AND state = 0', role)
    return r && toNode(r)
  }

  ancestors(id: FileNodeId): FileNodeRow[] {
    return this.#all(
      `WITH RECURSIVE up(id, parent, depth) AS (
         SELECT id, parent, 0 FROM file_node WHERE id = ?
         UNION ALL SELECT p.id, p.parent, up.depth + 1 FROM file_node p JOIN up ON p.id = up.parent)
       SELECT n.* FROM up JOIN file_node n ON n.id = up.id ORDER BY up.depth DESC`,
      id,
    ).map(toNode)
  }

  subtree(id: FileNodeId, limit: number): FileNodeRow[] {
    return this.#all(
      `${SUBTREE} SELECT n.* FROM sub JOIN file_node n ON n.id = sub.id ORDER BY sub.depth, n.id LIMIT ?`,
      JSON.stringify([id]),
      limit,
    ).map(toNode)
  }

  byBlob(blob: BlobId, limit: number): FileNodeRow[] {
    return this.#all('SELECT * FROM file_node WHERE blob = ? AND state = 0 LIMIT ?', blob, limit).map(toNode)
  }

  search(q: FileQuery, after: FileNodeId | '', limit: number) {
    const where = ['state = 0', 'id <> ?', 'id > ?']
    const params: SQLInputValue[] = q.scope ? [JSON.stringify(q.scope), ROOT_ID, after] : [ROOT_ID, after]
    narrow(q.filter, where, params)
    const admitted: string[] = []
    if (q.scope) admitted.push('id IN (SELECT id FROM sub)')
    if (q.scopeNodes) {
      admitted.push('id IN (SELECT value FROM json_each(?))')
      params.push(JSON.stringify(q.scopeNodes))
    }
    if (admitted.length) where.push(`(${admitted.join(' OR ')})`)
    params.push(limit)
    const rows = this.#all(
      `${q.scope ? SUBTREE : ''} SELECT * FROM file_node WHERE ${where.join(' AND ')} ORDER BY id LIMIT ?`,
      ...params,
    ).map(toNode)
    return { rows, last: rows.length < limit ? null : (rows.at(-1) as FileNodeRow).id }
  }

  scan(after: FileNodeId | '', limit: number): FileNodeRow[] {
    return this.#all('SELECT * FROM file_node WHERE id > ? ORDER BY id LIMIT ?', after, limit).map(toNode)
  }

  byState(state: 1 | 2, limit: number): FileNodeRow[] {
    return this.#all('SELECT * FROM file_node WHERE state = ? LIMIT ?', state, limit).map(toNode)
  }

  trashedBefore(before: number, limit: number): FileNodeRow[] {
    return this.#all(
      'SELECT * FROM file_node WHERE state = 0 AND trashed_at < ? ORDER BY trashed_at, id LIMIT ?',
      before,
      limit,
    ).map(toNode)
  }

  /** An upsert: `INSERT OR REPLACE` would delete the row first and cascade away its ACL, subscriptions and locks. */
  putNode(n: FileNodeRow): void {
    this.#run(
      `INSERT INTO file_node (id, parent, name, name_key, type, role, blob, size, media_type, executable, created,
         modified, accessed, changed, modseq, created_token, sync_token, state, trashed_at, restore_parent, restore_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET parent = excluded.parent, name = excluded.name, name_key = excluded.name_key,
         type = excluded.type, role = excluded.role, blob = excluded.blob, size = excluded.size,
         media_type = excluded.media_type, executable = excluded.executable, created = excluded.created,
         modified = excluded.modified, accessed = excluded.accessed, changed = excluded.changed,
         modseq = excluded.modseq, created_token = excluded.created_token, sync_token = excluded.sync_token,
         state = excluded.state, trashed_at = excluded.trashed_at, restore_parent = excluded.restore_parent,
         restore_name = excluded.restore_name`,
      n.id,
      n.parent,
      n.name,
      n.nameKey,
      n.type === 'file' ? 1 : 0,
      n.role,
      n.blob,
      n.size,
      n.mediaType,
      n.executable ? 1 : 0,
      n.created,
      n.modified,
      n.accessed,
      n.changed,
      n.modseq,
      n.createdToken,
      n.syncToken,
      n.state,
      n.trashed?.at ?? null,
      n.trashed?.parent ?? null,
      n.trashed?.name ?? null,
    )
  }

  removeNode(id: FileNodeId): void {
    this.#run('DELETE FROM file_node WHERE id = ?', id)
  }

  blobs(after: BlobId | '', limit: number): BlobId[] {
    return this.#all('SELECT DISTINCT blob FROM file_node WHERE blob > ? ORDER BY blob LIMIT ?', after, limit).map(
      (r) => r.blob as BlobId,
    )
  }

  acl(node: FileNodeId): FileAclRow[] {
    return this.#all('SELECT * FROM file_acl WHERE node = ? ORDER BY grantee', node).map(toAcl)
  }

  aclFor(grantees: readonly string[]): FileAclRow[] {
    return this.#all(
      'SELECT * FROM file_acl WHERE grantee IN (SELECT value FROM json_each(?)) ORDER BY node, grantee',
      JSON.stringify(grantees),
    ).map(toAcl)
  }

  putAcl(node: FileNodeId, grantee: string, rights: string | null): void {
    if (rights === null) this.#run('DELETE FROM file_acl WHERE node = ? AND grantee = ?', node, grantee)
    else
      this.#run(
        `INSERT INTO file_acl (node, grantee, rights) VALUES (?, ?, ?)
         ON CONFLICT (node, grantee) DO UPDATE SET rights = excluded.rights`,
        node,
        grantee,
        rights,
      )
  }

  subscriptions(principal: string): FileSubscriptionRow[] {
    return this.#all('SELECT * FROM file_subscription WHERE principal = ? ORDER BY node', principal).map((r) => ({
      principal: r.principal as string,
      node: r.node as FileNodeId,
      subscribed: r.subscribed === 1n,
    }))
  }

  putSubscription(s: FileSubscriptionRow): void {
    this.#run(
      `INSERT INTO file_subscription (principal, node, subscribed) VALUES (?, ?, ?)
       ON CONFLICT (principal, node) DO UPDATE SET subscribed = excluded.subscribed`,
      s.principal,
      s.node,
      s.subscribed ? 1 : 0,
    )
  }

  lock(token: string): FileLockRow | undefined {
    const r = this.#get('SELECT * FROM file_lock WHERE token = ?', token)
    return r && toLock(r)
  }

  locksRootedAt(nodes: readonly FileNodeId[]): FileLockRow[] {
    return this.#all(
      'SELECT * FROM file_lock WHERE node IN (SELECT value FROM json_each(?)) ORDER BY created, token',
      JSON.stringify(nodes),
    ).map(toLock)
  }

  lockCount(): number {
    return Number((this.#get('SELECT count(*) AS n FROM file_lock') as Row).n)
  }

  putLock(l: FileLockRow): void {
    this.#run(
      `INSERT INTO file_lock (token, node, principal, owner, infinite, expires, created) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (token) DO UPDATE SET owner = excluded.owner, expires = excluded.expires`,
      l.token,
      l.node,
      l.principal,
      l.owner,
      l.infinite ? 1 : 0,
      l.expiresAt,
      l.created,
    )
  }

  removeLock(token: string): void {
    this.#run('DELETE FROM file_lock WHERE token = ?', token)
  }

  removeExpiredLocks(now: number): number {
    return this.#run('DELETE FROM file_lock WHERE expires <= ?', now)
  }

  addChange(c: FileChangeRow): void {
    this.#run(
      `INSERT INTO file_change (token, node, parent, name, op, is_dir, created_token) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      c.token,
      c.node,
      c.parent,
      c.name,
      c.op,
      c.isDir ? 1 : 0,
      c.createdToken,
    )
  }

  changes(
    scope: { readonly dir: FileNodeId } | { readonly account: true },
    since: bigint,
    until: bigint,
    limit: number,
  ): FileChangeRow[] {
    const dir = 'dir' in scope ? scope.dir : null
    return this.#all(
      `SELECT * FROM file_change WHERE token > ? AND token <= ?
         AND (? IS NULL OR parent = ? OR (op = 'acl' AND node = ?))
       ORDER BY token, pos LIMIT ?`,
      since,
      until,
      dir,
      dir,
      dir,
      limit,
    ).map(toChange)
  }

  trimChanges(before: bigint): number {
    return this.#run('DELETE FROM file_change WHERE token < ?', before)
  }

  /** `FilesDriver.deleteAccount`: every row goes; the counter moves past every token handed out, which expire. */
  reset(): void {
    this.atomic(() => {
      this.#run('DELETE FROM file_change')
      this.#run('DELETE FROM file_node')
      this.#run(
        'UPDATE file_account SET token = token + 1, trimmed_below = token + 2, seeded = 0, storage = 0, nodes = 0',
      )
    })
  }
}
