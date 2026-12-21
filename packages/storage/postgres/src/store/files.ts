import type { AccountId, BlobId, PrincipalId } from 'haraka/core'
import {
  type FileCondition,
  type FileFilter,
  FilesError,
  type FileNodeId,
  type FileQuery,
  type NodeRole,
  ROOT_ID,
} from 'haraka-suite/files'
import {
  type AsyncFilesTables,
  type FileAclRow,
  type FileChangeRow,
  type FileLockRow,
  type FileNodeRow,
  type FilesAccountRow,
  type FilesDriver,
  FilesEngine,
  type FilesRunner,
  type FileSubscriptionRow,
  type NodeState,
  engineFilesDriver,
  filesError,
  runFilesAsync,
} from 'haraka-suite/store'
import type pg from 'pg'
import { type Db, query, row, rows, transaction } from './sql.ts'

type Row = Record<string, unknown>

const COLUMNS = [
  'id',
  'parent',
  'name',
  'name_key',
  'type',
  'role',
  'blob',
  'size',
  'media_type',
  'executable',
  'created',
  'modified',
  'accessed',
  'changed',
  'modseq',
  'created_token',
  'sync_token',
  'state',
  'trashed_at',
  'restore_parent',
  'restore_name',
]
const NODE = COLUMNS.join(', ')
/** For queries that join `file_nodes` as `n`. */
const NODE_N = COLUMNS.map((c) => `n.${c}`).join(', ')

function toNode(r: Row): FileNodeRow {
  return {
    id: r.id as FileNodeId,
    parent: r.parent as FileNodeId | null,
    name: r.name as string,
    nameKey: r.name_key as string,
    type: r.type === 1 ? 'file' : 'directory',
    role: r.role as NodeRole | null,
    blob: r.blob as BlobId | null,
    size: Number(r.size),
    mediaType: r.media_type as string | null,
    executable: r.executable as boolean,
    created: Number(r.created),
    modified: Number(r.modified),
    accessed: Number(r.accessed),
    changed: Number(r.changed),
    modseq: r.modseq as bigint,
    createdToken: r.created_token as bigint,
    syncToken: r.sync_token as bigint,
    trashed:
      r.trashed_at === null
        ? null
        : { at: Number(r.trashed_at), parent: r.restore_parent as FileNodeId, name: r.restore_name as string },
    state: r.state as NodeState,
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
  owner: r.owner as string | null,
  infinite: r.infinite as boolean,
  expiresAt: Number(r.expires),
  created: Number(r.created),
})

const toChange = (r: Row): FileChangeRow => ({
  token: r.token as bigint,
  node: r.node as FileNodeId,
  parent: r.parent as FileNodeId | null,
  name: r.name as string,
  op: r.op as FileChangeRow['op'],
  isDir: r.is_dir as boolean,
  createdToken: r.created_token as bigint,
})

/** As `SqliteFilesTables.search`: what a filter's plain conditions let SQL rule out; OR, NOT and text are the engine's. */
function narrow(filter: FileFilter | null, where: string[], param: (v: unknown) => string): void {
  if (filter === null) return
  if ('operator' in filter) {
    if (filter.operator === 'AND') for (const f of filter.conditions) narrow(f, where, param)
    return
  }
  const c: FileCondition = filter
  if (c.parentId !== undefined) where.push(`parent = ${param(c.parentId)}`)
  if (c.isTopLevel !== undefined) where.push(`parent ${c.isTopLevel ? '=' : '<>'} ${param(ROOT_ID)}`)
  if (c.nodeType !== undefined) where.push(`type = ${c.nodeType === 'file' ? 1 : 0}`)
  if (c.role !== undefined) where.push(`role = ${param(c.role)}`)
  if (c.hasAnyRole !== undefined) where.push(c.hasAnyRole ? 'role IS NOT NULL' : 'role IS NULL')
  if (c.blobId !== undefined) where.push(`blob = ${param(c.blobId)}`)
  if (c.isExecutable !== undefined) where.push(`executable = ${c.isExecutable}`)
  if (c.createdBefore !== undefined) where.push(`created < ${param(c.createdBefore)}`)
  if (c.createdAfter !== undefined) where.push(`created >= ${param(c.createdAfter)}`)
  if (c.modifiedBefore !== undefined) where.push(`modified < ${param(c.modifiedBefore)}`)
  if (c.modifiedAfter !== undefined) where.push(`modified >= ${param(c.modifiedAfter)}`)
  if (c.accessedBefore !== undefined) where.push(`accessed < ${param(c.accessedBefore)}`)
  if (c.accessedAfter !== undefined) where.push(`accessed >= ${param(c.accessedAfter)}`)
  if (c.minSize !== undefined) where.push(`size >= ${param(c.minSize)}`)
  if (c.maxSize !== undefined) where.push(`size < ${param(c.maxSize)}`)
}

/** `AsyncFilesTables` over one transaction, for one account (`fid`). */
export class PostgresFilesTables implements AsyncFilesTables {
  readonly tx: pg.PoolClient
  readonly fid: bigint

  constructor(tx: pg.PoolClient, fid: bigint) {
    this.tx = tx
    this.fid = fid
  }

  #rows(text: string, values: readonly unknown[] = []) {
    return rows<Row>(this.tx, text, [this.fid, ...values])
  }

  async account(): Promise<FilesAccountRow> {
    const r = (await row<Row>(
      this.tx,
      'SELECT token, trimmed_below, seeded, storage, nodes FROM file_accounts WHERE fid = $1',
      [this.fid],
    )) as Row
    return {
      token: r.token as bigint,
      trimmedBelow: r.trimmed_below as bigint,
      seeded: r.seeded as boolean,
      storage: Number(r.storage),
      nodes: Number(r.nodes),
    }
  }

  async setAccount(a: FilesAccountRow): Promise<void> {
    await this.#rows(
      'UPDATE file_accounts SET token = $2, trimmed_below = $3, seeded = $4, storage = $5, nodes = $6 WHERE fid = $1',
      [a.token, a.trimmedBelow, a.seeded, a.storage, a.nodes],
    )
  }

  async node(id: FileNodeId): Promise<FileNodeRow | undefined> {
    const [r] = await this.#rows(`SELECT ${NODE} FROM file_nodes WHERE fid = $1 AND id = $2`, [id])
    return r && toNode(r)
  }

  async child(parent: FileNodeId, nameKey: string): Promise<FileNodeRow | undefined> {
    const [r] = await this.#rows(
      `SELECT ${NODE} FROM file_nodes WHERE fid = $1 AND parent = $2 AND name_key = $3 AND state = 0`,
      [parent, nameKey],
    )
    return r && toNode(r)
  }

  async children(parent: FileNodeId, after: string, limit: number): Promise<FileNodeRow[]> {
    const cut = after.indexOf('\u0000')
    return (
      await this.#rows(
        `SELECT ${NODE} FROM file_nodes WHERE fid = $1 AND parent = $2 AND state = 0 AND (name_key, id) > ($3, $4)
         ORDER BY name_key, id LIMIT $5`,
        [parent, cut < 0 ? after : after.slice(0, cut), cut < 0 ? '' : after.slice(cut + 1), limit],
      )
    ).map(toNode)
  }

  async childCount(parent: FileNodeId): Promise<number> {
    const [r] = await this.#rows('SELECT count(*) AS n FROM file_nodes WHERE fid = $1 AND parent = $2 AND state = 0', [
      parent,
    ])
    return Number((r as Row).n)
  }

  async byRole(role: NodeRole): Promise<FileNodeRow | undefined> {
    const [r] = await this.#rows(`SELECT ${NODE} FROM file_nodes WHERE fid = $1 AND role = $2 AND state = 0`, [role])
    return r && toNode(r)
  }

  async ancestors(id: FileNodeId): Promise<FileNodeRow[]> {
    return (
      await this.#rows(
        `WITH RECURSIVE up(id, parent, depth) AS (
           SELECT id, parent, 0 FROM file_nodes WHERE fid = $1 AND id = $2
           UNION ALL SELECT p.id, p.parent, up.depth + 1 FROM file_nodes p JOIN up ON p.fid = $1 AND p.id = up.parent)
         SELECT ${NODE_N} FROM up JOIN file_nodes n ON n.fid = $1 AND n.id = up.id
         ORDER BY up.depth DESC`,
        [id],
      )
    ).map(toNode)
  }

  async subtree(id: FileNodeId, limit: number): Promise<FileNodeRow[]> {
    return (
      await this.#rows(
        `WITH RECURSIVE sub(id, depth) AS (
           SELECT id, 0 FROM file_nodes WHERE fid = $1 AND id = $2
           UNION ALL SELECT n.id, sub.depth + 1 FROM file_nodes n JOIN sub ON n.fid = $1 AND n.parent = sub.id)
         SELECT ${NODE_N} FROM sub JOIN file_nodes n ON n.fid = $1 AND n.id = sub.id
         ORDER BY sub.depth, n.id LIMIT $3`,
        [id, limit],
      )
    ).map(toNode)
  }

  async byBlob(blob: BlobId, limit: number): Promise<FileNodeRow[]> {
    return (
      await this.#rows(`SELECT ${NODE} FROM file_nodes WHERE fid = $1 AND blob = $2 AND state = 0 LIMIT $3`, [
        blob,
        limit,
      ])
    ).map(toNode)
  }

  async search(q: FileQuery, after: FileNodeId | '', limit: number) {
    const values: unknown[] = [after]
    const param = (v: unknown) => {
      values.push(v)
      return `$${values.length + 1}`
    }
    const where = ['fid = $1', 'state = 0', `id <> ${param(ROOT_ID)}`, 'id > $2']
    narrow(q.filter, where, param)
    const admitted: string[] = []
    if (q.scope) admitted.push('id IN (SELECT id FROM sub)')
    if (q.scopeNodes) admitted.push(`id = ANY(${param(q.scopeNodes)}::text[])`)
    if (admitted.length) where.push(`(${admitted.join(' OR ')})`)
    const cte = q.scope
      ? `WITH RECURSIVE sub(id) AS (
          SELECT id FROM file_nodes WHERE fid = $1 AND id = ANY(${param(q.scope)}::text[])
          UNION ALL SELECT n.id FROM file_nodes n JOIN sub ON n.fid = $1 AND n.parent = sub.id)`
      : ''
    const result = (
      await this.#rows(
        `${cte} SELECT ${NODE} FROM file_nodes WHERE ${where.join(' AND ')} ORDER BY id LIMIT ${param(limit)}`,
        values,
      )
    ).map(toNode)
    return { rows: result, last: result.length < limit ? null : (result.at(-1) as FileNodeRow).id }
  }

  async scan(after: FileNodeId | '', limit: number): Promise<FileNodeRow[]> {
    return (
      await this.#rows(`SELECT ${NODE} FROM file_nodes WHERE fid = $1 AND id > $2 ORDER BY id LIMIT $3`, [after, limit])
    ).map(toNode)
  }

  async byState(state: 1 | 2, limit: number): Promise<FileNodeRow[]> {
    return (
      await this.#rows(`SELECT ${NODE} FROM file_nodes WHERE fid = $1 AND state = $2 LIMIT $3`, [state, limit])
    ).map(toNode)
  }

  async trashedBefore(before: number, limit: number): Promise<FileNodeRow[]> {
    return (
      await this.#rows(
        `SELECT ${NODE} FROM file_nodes WHERE fid = $1 AND state = 0 AND trashed_at < $2
         ORDER BY trashed_at, id LIMIT $3`,
        [before, limit],
      )
    ).map(toNode)
  }

  async putNode(n: FileNodeRow): Promise<void> {
    await this.#rows(
      `INSERT INTO file_nodes (fid, ${NODE})
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
       ON CONFLICT (fid, id) DO UPDATE SET parent = excluded.parent, name = excluded.name, name_key = excluded.name_key,
         type = excluded.type, role = excluded.role, blob = excluded.blob, size = excluded.size,
         media_type = excluded.media_type, executable = excluded.executable, created = excluded.created,
         modified = excluded.modified, accessed = excluded.accessed, changed = excluded.changed,
         modseq = excluded.modseq, created_token = excluded.created_token, sync_token = excluded.sync_token,
         state = excluded.state, trashed_at = excluded.trashed_at, restore_parent = excluded.restore_parent,
         restore_name = excluded.restore_name`,
      [
        n.id,
        n.parent,
        n.name,
        n.nameKey,
        n.type === 'file' ? 1 : 0,
        n.role,
        n.blob,
        n.size,
        n.mediaType,
        n.executable,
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
      ],
    )
  }

  async removeNode(id: FileNodeId): Promise<void> {
    await this.#rows('DELETE FROM file_nodes WHERE fid = $1 AND id = $2', [id])
  }

  async blobs(after: BlobId | '', limit: number): Promise<BlobId[]> {
    return (
      await this.#rows('SELECT DISTINCT blob FROM file_nodes WHERE fid = $1 AND blob > $2 ORDER BY blob LIMIT $3', [
        after,
        limit,
      ])
    ).map((r) => r.blob as BlobId)
  }

  async acl(node: FileNodeId): Promise<FileAclRow[]> {
    return (
      await this.#rows('SELECT node, grantee, rights FROM file_acl WHERE fid = $1 AND node = $2 ORDER BY grantee', [
        node,
      ])
    ).map(toAcl)
  }

  async aclFor(grantees: readonly string[]): Promise<FileAclRow[]> {
    return (
      await this.#rows(
        'SELECT node, grantee, rights FROM file_acl WHERE fid = $1 AND grantee = ANY($2) ORDER BY node, grantee',
        [grantees],
      )
    ).map(toAcl)
  }

  async putAcl(node: FileNodeId, grantee: string, rights: string | null): Promise<void> {
    if (rights === null)
      await this.#rows('DELETE FROM file_acl WHERE fid = $1 AND node = $2 AND grantee = $3', [node, grantee])
    else
      await this.#rows(
        `INSERT INTO file_acl (fid, node, grantee, rights) VALUES ($1, $2, $3, $4)
         ON CONFLICT (fid, node, grantee) DO UPDATE SET rights = excluded.rights`,
        [node, grantee, rights],
      )
  }

  async subscriptions(principal: string): Promise<FileSubscriptionRow[]> {
    return (
      await this.#rows(
        'SELECT principal, node, subscribed FROM file_subscriptions WHERE fid = $1 AND principal = $2 ORDER BY node',
        [principal],
      )
    ).map((r) => ({
      principal: r.principal as string,
      node: r.node as FileNodeId,
      subscribed: r.subscribed as boolean,
    }))
  }

  async putSubscription(s: FileSubscriptionRow): Promise<void> {
    await this.#rows(
      `INSERT INTO file_subscriptions (fid, principal, node, subscribed) VALUES ($1, $2, $3, $4)
       ON CONFLICT (fid, principal, node) DO UPDATE SET subscribed = excluded.subscribed`,
      [s.principal, s.node, s.subscribed],
    )
  }

  async lock(token: string): Promise<FileLockRow | undefined> {
    const [r] = await this.#rows('SELECT * FROM file_locks WHERE fid = $1 AND token = $2', [token])
    return r && toLock(r)
  }

  async locksRootedAt(nodes: readonly FileNodeId[]): Promise<FileLockRow[]> {
    return (
      await this.#rows('SELECT * FROM file_locks WHERE fid = $1 AND node = ANY($2) ORDER BY created, token', [nodes])
    ).map(toLock)
  }

  async lockCount(): Promise<number> {
    const [r] = await this.#rows('SELECT count(*) AS n FROM file_locks WHERE fid = $1')
    return Number((r as Row).n)
  }

  async putLock(l: FileLockRow): Promise<void> {
    await this.#rows(
      `INSERT INTO file_locks (fid, token, node, principal, owner, infinite, expires, created)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (fid, token) DO UPDATE SET owner = excluded.owner, expires = excluded.expires`,
      [l.token, l.node, l.principal, l.owner, l.infinite, l.expiresAt, l.created],
    )
  }

  async removeLock(token: string): Promise<void> {
    await this.#rows('DELETE FROM file_locks WHERE fid = $1 AND token = $2', [token])
  }

  async removeExpiredLocks(now: number): Promise<number> {
    const r = await this.tx.query('DELETE FROM file_locks WHERE fid = $1 AND expires <= $2', [this.fid, now])
    return r.rowCount as number
  }

  async addChange(c: FileChangeRow): Promise<void> {
    await this.#rows(
      `INSERT INTO file_changes (fid, token, node, parent, name, op, is_dir, created_token)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [c.token, c.node, c.parent, c.name, c.op, c.isDir, c.createdToken],
    )
  }

  async changes(
    scope: { readonly dir: FileNodeId } | { readonly account: true },
    since: bigint,
    until: bigint,
    limit: number,
  ): Promise<FileChangeRow[]> {
    const dir = 'dir' in scope ? scope.dir : null
    return (
      await this.#rows(
        `SELECT token, node, parent, name, op, is_dir, created_token FROM file_changes
         WHERE fid = $1 AND token > $2 AND token <= $3 AND ($4::text IS NULL OR parent = $4 OR (op = 'acl' AND node = $4))
         ORDER BY token, seq LIMIT $5`,
        [since, until, dir, limit],
      )
    ).map(toChange)
  }

  async trimChanges(before: bigint): Promise<number> {
    const r = await this.tx.query('DELETE FROM file_changes WHERE fid = $1 AND token < $2', [this.fid, before])
    return r.rowCount as number
  }
}

export interface PostgresFilesOptions {
  readonly pageSize: number
  readonly retries: number
  readonly now?: () => number
}

/**
 * The files engine over Postgres: each call is one transaction; a write first locks the account's `file_accounts`
 * row, so writes of one account serialise and token order is commit order. Readers get one REPEATABLE READ snapshot.
 */
export function postgresFilesDriver(pool: Db, opts: PostgresFilesOptions): FilesDriver {
  const engine = new FilesEngine(opts.now ? { now: opts.now } : {})
  const runner =
    (fid: bigint): FilesRunner =>
    (step, mode, signal) =>
      transaction(
        pool,
        { retries: opts.retries, readOnly: mode === 'read' },
        async (tx) => {
          if (mode === 'write') await tx.query('SELECT 1 FROM file_accounts WHERE fid = $1 FOR UPDATE', [fid])
          return runFilesAsync(step(), new PostgresFilesTables(tx, fid))
        },
        signal,
      ).catch((err: unknown) => {
        throw filesError(err)
      })
  const fidOf = async (account: AccountId, create: boolean, signal?: AbortSignal) => {
    try {
      if (create)
        await query(pool, 'INSERT INTO file_accounts (name) VALUES ($1) ON CONFLICT DO NOTHING', [account], signal)
      const [r] = await query<{ fid: bigint }>(pool, 'SELECT fid FROM file_accounts WHERE name = $1', [account], signal)
      return r?.fid ?? null
    } catch (err) {
      throw filesError(err)
    }
  }
  return {
    name: 'postgres',
    async open(account, seed, signal) {
      const fid = await fidOf(account, seed, signal)
      if (fid === null) throw new FilesError('FILES_NO_NODE', `account ${account} does not exist`)
      const run = runner(fid)
      if (seed) await run(() => engine.seed(), 'write', signal)
      return engineFilesDriver(account, engine, run, opts.pageSize)
    },
    async deleteAccount(account, signal) {
      await transaction(
        pool,
        { retries: opts.retries },
        async (tx) => {
          const r = await row<{ fid: bigint }>(tx, 'SELECT fid FROM file_accounts WHERE name = $1 FOR UPDATE', [
            account,
          ])
          if (!r) return
          await tx.query('DELETE FROM file_changes WHERE fid = $1', [r.fid])
          await tx.query('DELETE FROM file_nodes WHERE fid = $1', [r.fid])
          // the counter moves past every token handed out, so they all expire
          await tx.query(
            'UPDATE file_accounts SET token = token + 1, trimmed_below = token + 2, seeded = false, storage = 0, nodes = 0 WHERE fid = $1',
            [r.fid],
          )
        },
        signal,
      ).catch((err: unknown) => {
        throw filesError(err)
      })
    },
    async *accounts(signal) {
      let after = ''
      for (;;) {
        const page = await query<{ name: AccountId }>(
          pool,
          'SELECT name FROM file_accounts WHERE seeded AND name > $1 ORDER BY name LIMIT $2',
          [after, opts.pageSize],
          signal,
        ).catch((err: unknown) => {
          throw filesError(err)
        })
        if (page.length) yield page.map((r) => r.name)
        if (page.length < opts.pageSize) return
        after = (page.at(-1) as { name: AccountId }).name
      }
    },
  }
}
