import { randomBytes, randomUUID } from 'node:crypto'
import type { BlobId, PrincipalId } from 'haraka/core'
import {
  type ApplyOptions,
  type BlobRef,
  type FileLock,
  type FileNode,
  type FileNodeId,
  FilesError,
  type FilesChange,
  type FilesChanges,
  type FileOp,
  type FilesErrorCode,
  type FilesToken,
  type FilesUsage,
  fileEtag,
  foldName,
  isTransientName,
  LOCK_DEFAULT_SECONDS,
  LOCK_MAX_SECONDS,
  LOCK_MIN_SECONDS,
  LOCK_OWNER_BYTES,
  MAX_CHILDREN,
  MAX_DEPTH,
  MAX_LOCKS_PER_ACCOUNT,
  MAX_SUBTREE_NODES,
  nameBytes,
  numberedName,
  type OpResult,
  type Page,
  type Precondition,
  PURGE_BATCH,
  type PutResult,
  QUERY_MAX_ROWS,
  ROOT_ID,
  type Resolved,
  type Times,
  TRASH_NAME,
  validateName,
  validatePath,
  type FileQuery,
  type LockRequest,
  type PutTarget,
} from '#files'
import type {
  FileAclRow,
  FileLockRow,
  FileNodeRow,
  FilesAccountRow,
  FileSubscriptionRow,
} from '../core/files-tables.ts'
import type {
  EngineAclOp,
  EngineApplyOptions,
  EngineApplyResult,
  EngineOp,
  FilesEngineOptions,
  FilesWriteLimits,
  FilesEnginePutOptions,
  AclChain,
} from './types.ts'
import { compareSortable, descendantTargets, indexedParent, matchesFilter, type Sortable } from './query-eval.ts'
import { type FilesStep as Step, filesTables as t } from './steps.ts'

const MAX = Number.MAX_SAFE_INTEGER
const MAX_TOKEN = 2n ** 63n - 1n
const CHUNK = 500
/** Rows a move reads to learn the height of a subtree and end the locks inside it. */
const MOVE_SCAN = 100_000
const MAX_RENAME_TRIES = 10_000

const fail = (code: FilesErrorCode, message: string, o: ConstructorParameters<typeof FilesError>[2] = {}) =>
  new FilesError(code, message, o)

const randomId = () => `N${randomBytes(12).toString('base64url')}`

/** The node a row stores, without the table's own columns. */
export function toNode(row: FileNodeRow): FileNode {
  return {
    id: row.id,
    parent: row.parent,
    name: row.name,
    type: row.type,
    role: row.role,
    blob: row.blob,
    size: row.size,
    mediaType: row.mediaType,
    executable: row.executable,
    created: row.created,
    modified: row.modified,
    accessed: row.accessed,
    changed: row.changed,
    modseq: row.modseq,
    createdToken: row.createdToken,
    syncToken: row.syncToken,
    trashed: row.trashed,
  }
}

function checkPrecondition(row: FileNodeRow | undefined, pre: Precondition | undefined): void {
  if (pre === undefined || pre.type === 'none') return
  const ok =
    pre.type === 'absent'
      ? row === undefined
      : row !== undefined && (pre.type === 'exists' || fileEtag(row) === pre.etag)
  if (!ok) throw fail('FILES_PRECONDITION', `precondition ${pre.type} failed`)
}

/** The state one batch builds up; written back once, with its token. */
interface Batch {
  readonly acc: FilesAccountRow
  readonly limits: FilesWriteLimits
  readonly o: Pick<EngineApplyOptions, 'lockTokens' | 'origin'>
  readonly now: number
  /** Directories whose `syncToken` moves with the batch. */
  readonly touched: Set<FileNodeId>
  token: FilesToken | null
  wrote: boolean
  storage: number
  nodes: number
}

/** One move, rename, trash or restore, validated and not yet written. */
interface MovePlan {
  readonly index: number
  readonly row: FileNodeRow
  readonly parent: FileNodeId
  readonly name: string
  readonly onExists: ApplyOptions['onExists']
  readonly mediaType?: string
  readonly executable?: boolean
  readonly times?: Times
  readonly trashed: 'keep' | 'clear' | { readonly at: number; readonly parent: FileNodeId; readonly name: string }
  readonly restoredToTopLevel?: boolean
  readonly moves: boolean
  /** The nodes whose locks end with the move. */
  readonly lockRoots: readonly FileNodeId[]
}

interface DestroyPlan {
  readonly rows: readonly FileNodeRow[]
  readonly bytes: number
  readonly nodes: number
}

const idsOf = (rows: readonly FileNodeRow[]) => rows.map((r) => r.id)

/**
 * The files store semantics as steps over `FilesTables`: one account, every write one atomic unit labelled with one
 * freshly allocated token. A step validates before it writes, so a refused op leaves nothing behind; the runner's atomic
 * unit undoes the rest if anything throws.
 */
export class FilesEngine {
  readonly #newId: () => string
  readonly #now: () => number
  readonly #newLockToken: () => string

  constructor(opts: FilesEngineOptions = {}) {
    this.#newId = opts.newId ?? randomId
    this.#now = opts.now ?? Date.now
    this.#newLockToken = opts.newLockToken ?? (() => `urn:uuid:${randomUUID()}`)
  }

  // ---- seeding and reads

  /** The first open creates the root and Trash, once. True if it did. */
  *seed(): Step<boolean> {
    const acc = yield* t.account()
    if (acc.seeded) return false
    const token = acc.token + 1n
    const now = this.#now()
    const row = (over: Partial<FileNodeRow> & Pick<FileNodeRow, 'id' | 'name' | 'role'>): FileNodeRow => ({
      parent: ROOT_ID as FileNodeId,
      nameKey: foldName(over.name),
      type: 'directory',
      blob: null,
      size: 0,
      mediaType: null,
      executable: false,
      created: now,
      modified: now,
      accessed: now,
      changed: now,
      modseq: token,
      createdToken: token,
      syncToken: token,
      trashed: null,
      state: 0,
      ...over,
    })
    yield* t.putNode(row({ id: ROOT_ID as FileNodeId, parent: null, name: '', role: 'root' }))
    const trash = row({ id: this.#newId() as FileNodeId, name: TRASH_NAME, role: 'trash' })
    yield* t.putNode(trash)
    yield* t.addChange({
      token,
      node: trash.id,
      parent: ROOT_ID as FileNodeId,
      name: trash.name,
      op: 'put',
      isDir: true,
      createdToken: token,
    })
    yield* t.setAccount({ ...acc, token, seeded: true })
    return true
  }

  *#live(id: FileNodeId): Step<FileNodeRow> {
    const row = yield* t.node(id)
    if (row?.state !== 0) throw fail('FILES_NO_NODE', `node ${id} does not exist`)
    return row
  }

  *#dir(id: FileNodeId): Step<FileNodeRow> {
    const row = yield* this.#live(id)
    if (row.type !== 'directory') throw fail('FILES_NOT_DIRECTORY', `${row.name} is not a directory`)
    return row
  }

  *root(): Step<FileNode> {
    return toNode(yield* this.#live(ROOT_ID as FileNodeId))
  }

  *trashRow(): Step<FileNodeRow> {
    const row = yield* t.byRole('trash')
    if (!row) throw fail('FILES_CORRUPT', 'the account has no Trash directory')
    return row
  }

  *trashRoot(): Step<FileNode> {
    return toNode(yield* this.trashRow())
  }

  *get(ids: readonly FileNodeId[]): Step<FileNode[]> {
    const out: FileNode[] = []
    for (const id of new Set(ids)) {
      const row = yield* t.node(id)
      if (row?.state === 0) out.push(toNode(row))
    }
    return ids.flatMap((id) => out.find((n) => n.id === id) ?? [])
  }

  *child(parent: FileNodeId, name: string): Step<FileNode | null> {
    const row = yield* t.child(parent, foldName(name))
    return row ? toNode(row) : null
  }

  *list(parent: FileNodeId, page: { readonly after?: string; readonly limit: number }): Step<Page<FileNode>> {
    yield* this.#dir(parent)
    const rows = yield* t.children(parent, page.after ?? '', page.limit + 1)
    const items = rows.slice(0, page.limit)
    const last = items.at(-1)
    return {
      items: items.map(toNode),
      next: rows.length > page.limit && last ? `${last.nameKey}\u0000${last.id}` : null,
    }
  }

  *resolve(from: FileNodeId, segments: readonly string[]): Step<Resolved> {
    let node = yield* this.#live(from)
    for (const [i, segment] of segments.entries()) {
      const next = yield* t.child(node.id, foldName(segment))
      if (!next) return { node: toNode(node), rest: segments.slice(i) }
      node = next
    }
    return { node: toNode(node), rest: [] }
  }

  *ancestors(id: FileNodeId): Step<FileNode[]> {
    yield* this.#live(id)
    return (yield* t.ancestors(id)).map(toNode)
  }

  *nodesByBlob(blob: BlobId, limit: number): Step<FileNode[]> {
    return (yield* t.byBlob(blob, limit)).map(toNode)
  }

  *usage(): Step<FilesUsage> {
    const acc = yield* t.account()
    return { bytes: acc.storage, nodes: acc.nodes }
  }

  *token(): Step<FilesToken> {
    return (yield* t.account()).token
  }

  *blobs(after: BlobId | '', limit: number): Step<BlobId[]> {
    return yield* t.blobs(after, limit)
  }

  /** JMAP FileNode/query over the rows `search` offers; at most `QUERY_MAX_ROWS` are examined. */
  *query(
    q: FileQuery,
    window: { readonly position: number; readonly limit: number | null },
  ): Step<{ readonly ids: FileNodeId[]; readonly total: number }> {
    const below = new Map<FileNodeId, ReadonlySet<FileNodeId>>()
    for (const target of descendantTargets(q.filter)) {
      const chain = yield* t.ancestors(target)
      below.set(target, new Set(chain.slice(0, -1).map((r) => r.id)))
    }
    const matched: Sortable[] = []
    const parent = indexedParent(q.filter)
    const limit = parent === null ? QUERY_MAX_ROWS : MAX_CHILDREN
    const within =
      q.scope === undefined && q.scopeNodes === undefined
        ? null
        : new Set<FileNodeId>([...(q.scope ?? []), ...(q.scopeNodes ?? [])])
    let examined = 0
    const consider = function* (row: FileNodeRow): Step<void> {
      if (++examined > limit)
        throw fail('FILES_TOO_MANY', `a query examines at most ${limit} nodes`, { reason: 'query' })
      const chain = yield* t.ancestors(row.id)
      const depth = chain.length - 2
      if (q.depth !== null && depth > q.depth) return
      const ancestors = new Set(chain.slice(0, -1).map((r) => r.id))
      // the index lists what is under the parent, not what the scope admits
      if (parent !== null && within && !within.has(row.id) && !(q.scope ?? []).some((s) => ancestors.has(s))) return
      if (matchesFilter(q.filter, { row, depth, ancestors }, below)) matched.push({ row, path: chain.slice(1) })
    }
    if (parent !== null) {
      for (let after = ''; ; ) {
        const rows: FileNodeRow[] = yield* t.children(parent, after, CHUNK)
        for (const row of rows) yield* consider(row)
        if (rows.length < CHUNK) break
        const last = rows[CHUNK - 1] as FileNodeRow
        after = `${last.nameKey}\u0000${last.id}`
      }
    } else
      for (let after: FileNodeId | '' = ''; ; ) {
        const step: { rows: FileNodeRow[]; last: FileNodeId | null } = yield* t.search(q, after, CHUNK)
        for (const row of step.rows) yield* consider(row)
        if (step.last === null) break
        after = step.last
      }
    matched.sort((a, b) => compareSortable(q.sort, a, b))
    const start = Math.max(0, window.position)
    const end = window.limit === null ? undefined : start + window.limit
    return { ids: matched.slice(start, end).map((m) => m.row.id), total: matched.length }
  }

  /**
   * Rows with `since < token`, whole commits only: a page that would cut a commit ends before it (and takes the
   * commit whole when it alone exceeds `limit`), so the returned token resumes exactly.
   */
  *changesSince(
    scope: { readonly dir: FileNodeId } | { readonly account: true },
    since: FilesToken | null,
    limit: number,
  ): Step<FilesChanges> {
    const acc = yield* t.account()
    if ('dir' in scope) yield* this.#live(scope.dir)
    const from = since ?? 0n
    if (from < acc.trimmedBelow - 1n || from > acc.token)
      return { status: 'expired', oldest: acc.trimmedBelow, token: acc.token }
    let rows = yield* t.changes(scope, from, acc.token, limit + 1)
    let more = false
    let token = acc.token
    if (rows.length > limit) {
      more = true
      const cut = (rows[limit] as { token: FilesToken }).token
      rows = rows.filter((r) => r.token < cut)
      if (rows.length === 0) {
        rows = yield* t.changes(scope, cut - 1n, cut, MAX)
        more = (yield* t.changes(scope, cut, acc.token, 1)).length > 0
      }
      token = (rows.at(-1) as { token: FilesToken }).token
    }
    const changes: FilesChange[] = rows.map((r) =>
      r.op === 'acl'
        ? { op: 'acl', token: r.token, node: r.node }
        : {
            op: r.op,
            token: r.token,
            node: r.node,
            parent: r.parent,
            name: r.name,
            isDir: r.isDir,
            createdToken: r.createdToken,
          },
    )
    return { status: 'ok', changes, token, more }
  }

  /** Drops change rows below `before` (at most the current token + 1); older tokens then expire. */
  *trimTombstones(before: FilesToken): Step<number> {
    const acc = yield* t.account()
    if (before <= acc.trimmedBelow) return 0
    const bound = before > acc.token + 1n ? acc.token + 1n : before
    const n = yield* t.trimChanges(bound)
    yield* t.setAccount({ ...acc, trimmedBelow: bound })
    return n
  }

  // ---- batches

  #batch(acc: FilesAccountRow, limits: FilesWriteLimits, o: Pick<EngineApplyOptions, 'lockTokens' | 'origin'>): Batch {
    return { acc, limits, o, now: this.#now(), touched: new Set(), token: null, wrote: false, storage: 0, nodes: 0 }
  }

  /** The token of this batch, taken once. */
  #tok(b: Batch): FilesToken {
    b.token ??= b.acc.token + 1n
    return b.token
  }

  /** Writes the counters, the token and the directories' sync tokens of a batch that changed something. */
  *#flush(b: Batch): Step<void> {
    if (!b.wrote) return
    const token = this.#tok(b)
    for (const id of b.touched) {
      const dir = yield* t.node(id)
      if (dir?.state === 0) yield* t.putNode({ ...dir, syncToken: token })
    }
    yield* t.setAccount({ ...b.acc, token, storage: b.acc.storage + b.storage, nodes: b.acc.nodes + b.nodes })
  }

  *#log(
    b: Batch,
    op: 'put' | 'remove',
    row: FileNodeRow,
    parent: FileNodeId | null = row.parent,
    name: string = row.name,
  ): Step<void> {
    b.wrote = true
    yield* t.addChange({
      token: this.#tok(b),
      node: row.id,
      parent,
      name,
      op,
      isDir: row.type === 'directory',
      createdToken: row.createdToken,
    })
    if (parent !== null) b.touched.add(parent)
  }

  /** The quota and node limits for `bytes` and `nodes` more than the batch holds so far. */
  #room(b: Batch, bytes: number, nodes: number): void {
    const { maxNodes, storage } = b.limits
    if (nodes > 0 && maxNodes !== null && b.acc.nodes + b.nodes + nodes > maxNodes)
      throw fail('FILES_TOO_MANY', `at most ${maxNodes} files and folders`, { reason: 'nodes' })
    if (bytes > 0 && storage !== null && b.acc.storage + b.storage + bytes > storage)
      throw fail('FILES_OVER_QUOTA', 'the storage quota is full')
  }

  // ---- locks

  /** The live locks covering a node: its own and those of infinite-depth ancestors. */
  *#covering(id: FileNodeId, now: number): Step<FileLockRow[]> {
    if ((yield* t.lockCount()) === 0) return []
    const chain = yield* t.ancestors(id)
    const rooted = yield* t.locksRootedAt(chain.map((r) => r.id))
    return rooted.filter((l) => l.expiresAt > now && (l.node === id || l.infinite))
  }

  #mayUse(lock: FileLockRow, o: Pick<EngineApplyOptions, 'lockTokens' | 'origin'>): boolean {
    if (o.origin.protocol === 'system') return true
    if (o.origin.principal !== lock.principal) return false
    // JMAP, the webmail and MCP have no tokens: the lock's own principal writes through
    return o.origin.protocol !== 'webdav' || (o.lockTokens?.includes(lock.token) ?? false)
  }

  #blockedBy(lock: FileLockRow, blocked: FileNodeId): FilesError {
    return fail('FILES_LOCKED', `${blocked} is locked`, { lock: toLock(lock), blocked })
  }

  /** Each node must have no covering lock the caller may not use. */
  *#needTokens(b: Batch, ids: readonly FileNodeId[]): Step<void> {
    for (const id of ids)
      for (const lock of yield* this.#covering(id, b.now)) if (!this.#mayUse(lock, b.o)) throw this.#blockedBy(lock, id)
  }

  /** A write to a subtree needs the tokens of the locks rooted inside it too. */
  *#needTokensBelow(b: Batch, ids: readonly FileNodeId[]): Step<void> {
    if ((yield* t.lockCount()) === 0) return
    for (const lock of yield* t.locksRootedAt(ids))
      if (lock.expiresAt > b.now && !this.#mayUse(lock, b.o)) throw this.#blockedBy(lock, lock.node)
  }

  *#endLocks(rows: readonly FileNodeId[]): Step<void> {
    if ((yield* t.lockCount()) === 0) return
    for (const lock of yield* t.locksRootedAt(rows)) yield* t.removeLock(lock.token)
  }

  // ---- tree rules

  /** Level of a node below the root (a top-level node is 1) from the chain that ends at its parent. */
  #checkPath(parentChain: readonly FileNodeRow[], name: string, relative: readonly string[] = []): void {
    const names = [...parentChain.slice(1).map((r) => r.name), name, ...relative]
    const problem = validatePath(names)
    if (problem)
      throw fail('FILES_TOO_DEEP', `the path is too ${problem === 'too-deep' ? 'deep' : 'long'}`, { reason: problem })
  }

  #checkName(parent: FileNodeRow, name: string): void {
    const problem = validateName(name, { topLevel: parent.id === ROOT_ID })
    if (problem) throw fail('FILES_NAME_INVALID', `${JSON.stringify(name)} is not a valid name`, { reason: problem })
  }

  /** The first free `name (n)` under `parent`. */
  *#freeName(parent: FileNodeId, name: string, directory: boolean): Step<string> {
    for (let n = 2; n < MAX_RENAME_TRIES; n++) {
      const candidate = numberedName(name, n, { directory })
      if (!(yield* t.child(parent, foldName(candidate)))) return candidate
    }
    throw fail('FILES_TOO_MANY', `no free name for ${name}`, { reason: 'name' })
  }

  // ---- destroy

  /** What destroying `row` takes: the live rows, bytes and counts, after the rules and the locks. */
  *#destroyPlan(b: Batch, row: FileNodeRow, recursive: boolean): Step<DestroyPlan> {
    if (row.id === ROOT_ID || row.role !== null)
      throw fail('FILES_ROLE', `${row.name} cannot be destroyed`, { blocked: row.id })
    let rows: FileNodeRow[] = [row]
    if (row.type === 'directory') {
      if (!recursive) {
        if ((yield* t.childCount(row.id)) > 0) throw fail('FILES_HAS_CHILDREN', `${row.name} is not empty`)
      } else {
        const all = yield* t.subtree(row.id, MAX_SUBTREE_NODES + 1)
        if (all.length > MAX_SUBTREE_NODES)
          throw fail('FILES_TOO_MANY', `at most ${MAX_SUBTREE_NODES} nodes in one destroy`, { reason: 'subtree' })
        rows = all.filter((r) => r.state === 0)
        const held = rows.find((r) => r.role !== null)
        if (held) throw fail('FILES_ROLE', `${held.name} cannot be destroyed`, { blocked: held.id })
      }
    }
    if (row.parent !== null) yield* this.#needTokens(b, [row.id, row.parent])
    yield* this.#needTokensBelow(b, idsOf(rows))
    return { rows, bytes: rows.reduce((n, r) => n + r.size, 0), nodes: rows.length }
  }

  /** Hides the rows (purge pending), releases their quota and locks, and logs them as removed. */
  *#destroyDo(b: Batch, plan: DestroyPlan, unshared: FileNodeId[]): Step<void> {
    const token = this.#tok(b)
    for (const row of plan.rows) {
      yield* t.putNode({ ...row, state: 1, modseq: token })
      yield* this.#log(b, 'remove', row)
      if (row.type === 'directory' && (yield* t.acl(row.id)).length > 0) {
        for (const entry of yield* t.acl(row.id)) yield* t.putAcl(row.id, entry.grantee, null)
        unshared.push(row.id)
      }
    }
    yield* this.#endLocks(idsOf(plan.rows))
    b.nodes -= plan.nodes
    b.storage -= plan.bytes
  }

  /**
   * The row at a name an op wants. `fail` refuses; `rename` takes the next free name; `replace` returns the plan to
   * destroy it, after the checks of FILENODE.md §5.3, for the caller to run once its other checks passed.
   */
  *#slot(
    b: Batch,
    parent: FileNodeRow,
    name: string,
    o: { readonly onExists: ApplyOptions['onExists']; readonly removeChildren: boolean; readonly directory: boolean },
    source: readonly FileNodeRow[],
  ): Step<{ readonly name: string; readonly replaced: DestroyPlan | null }> {
    const occupant = yield* t.child(parent.id, foldName(name))
    if (!occupant) return { name, replaced: null }
    if (o.onExists === 'fail') throw fail('FILES_EXISTS', `${name} exists`, { existingId: occupant.id })
    if (o.onExists === 'rename') return { name: yield* this.#freeName(parent.id, name, o.directory), replaced: null }
    if (source.some((r) => r.id === occupant.id))
      throw fail('FILES_CYCLE', `${name} is the node itself or one of its ancestors`)
    const plan = yield* this.#destroyPlan(b, occupant, o.removeChildren)
    return { name, replaced: plan }
  }

  // ---- creating and copying

  /** A directory or file under `parent`. With `dry` it only checks. */
  *#create(
    b: Batch,
    spec: {
      readonly parent: FileNodeRow
      readonly name: string
      readonly blob: BlobRef | null
      readonly mediaType?: string | undefined
      readonly executable?: boolean | undefined
      readonly times?: Times | undefined
    },
    o: { readonly onExists: ApplyOptions['onExists']; readonly removeChildren: boolean },
    unshared: FileNodeId[],
    dry = false,
  ): Step<{ readonly node: FileNode; readonly destroyed: FileNodeId[] }> {
    const { parent, name, blob } = spec
    this.#checkName(parent, name)
    const chain = yield* t.ancestors(parent.id)
    this.#checkPath(chain, name)
    if ((yield* t.childCount(parent.id)) >= MAX_CHILDREN)
      throw fail('FILES_TOO_MANY', `at most ${MAX_CHILDREN} members in a directory`, { reason: 'children' })
    if (blob && blob.size > b.limits.maxFileSize)
      throw fail('FILES_TOO_BIG', `a file is at most ${b.limits.maxFileSize} bytes`)
    yield* this.#needTokens(b, [parent.id])
    const slot = yield* this.#slot(b, parent, name, { ...o, directory: blob === null }, [])
    this.#room(b, (blob?.size ?? 0) - (slot.replaced?.bytes ?? 0), 1 - (slot.replaced?.nodes ?? 0))
    const token = this.#tok(b)
    const now = b.now
    const row: FileNodeRow = {
      id: this.#newId() as FileNodeId,
      parent: parent.id,
      name: slot.name,
      nameKey: foldName(slot.name),
      type: blob ? 'file' : 'directory',
      role: null,
      blob: blob?.id ?? null,
      size: blob?.size ?? 0,
      mediaType: blob ? (spec.mediaType ?? 'application/octet-stream') : null,
      executable: blob ? (spec.executable ?? false) : false,
      created: spec.times?.created ?? now,
      modified: spec.times?.modified ?? now,
      accessed: spec.times?.accessed ?? now,
      changed: now,
      modseq: token,
      createdToken: token,
      syncToken: token,
      trashed: null,
      state: 0,
    }
    if (dry) return { node: toNode(row), destroyed: [] }
    if (slot.replaced) yield* this.#destroyDo(b, slot.replaced, unshared)
    yield* t.putNode(row)
    yield* this.#log(b, 'put', row)
    b.nodes += 1
    b.storage += row.size
    return { node: toNode(row), destroyed: slot.replaced ? idsOf(slot.replaced.rows) : [] }
  }

  *#copy(
    b: Batch,
    op: Extract<FileOp, { readonly op: 'copy' }>,
    o: { readonly onExists: ApplyOptions['onExists']; readonly removeChildren: boolean },
    unshared: FileNodeId[],
  ): Step<{ readonly node: FileNode; readonly destroyed: FileNodeId[] }> {
    const src = yield* this.#live(op.id)
    if (src.id === ROOT_ID || src.role !== null)
      throw fail('FILES_ROLE', `${src.name} cannot be copied`, { blocked: src.id })
    const parent = yield* this.#dir(op.parent)
    this.#checkName(parent, op.name)
    const chain = yield* t.ancestors(parent.id)
    if (src.type === 'directory' && chain.some((r) => r.id === src.id))
      throw fail('FILES_CYCLE', `${src.name} cannot be copied into itself`)
    let rows: FileNodeRow[] = [src]
    if (src.type === 'directory' && op.recursive) {
      const all = yield* t.subtree(src.id, MAX_SUBTREE_NODES + 1)
      if (all.length > MAX_SUBTREE_NODES)
        throw fail('FILES_TOO_MANY', `at most ${MAX_SUBTREE_NODES} nodes in one copy`, { reason: 'subtree' })
      rows = all.filter((r) => r.state === 0)
    }
    // path and depth of every copied node under its new place
    const rel = new Map<FileNodeId, string[]>([[src.id, []]])
    for (const row of rows.slice(1)) rel.set(row.id, [...(rel.get(row.parent as FileNodeId) as string[]), row.name])
    for (const names of rel.values()) this.#checkPath(chain, op.name, names)
    if ((yield* t.childCount(parent.id)) >= MAX_CHILDREN)
      throw fail('FILES_TOO_MANY', `at most ${MAX_CHILDREN} members in a directory`, { reason: 'children' })
    yield* this.#needTokens(b, [parent.id])
    const slot = yield* this.#slot(
      b,
      parent,
      op.name,
      { ...o, directory: src.type === 'directory' },
      yield* t.ancestors(src.id),
    )
    const bytes = rows.reduce((n, r) => n + r.size, 0)
    this.#room(b, bytes - (slot.replaced?.bytes ?? 0), rows.length - (slot.replaced?.nodes ?? 0))
    if (slot.replaced) yield* this.#destroyDo(b, slot.replaced, unshared)
    const token = this.#tok(b)
    const ids = new Map<FileNodeId, FileNodeId>()
    let top: FileNodeRow | null = null
    for (const row of rows) {
      const id = this.#newId() as FileNodeId
      ids.set(row.id, id)
      const isTop = row.id === src.id
      const copy: FileNodeRow = {
        ...row,
        id,
        parent: isTop ? parent.id : (ids.get(row.parent as FileNodeId) as FileNodeId),
        name: isTop ? slot.name : row.name,
        nameKey: isTop ? foldName(slot.name) : row.nameKey,
        ...(isTop
          ? {
              ...(op.override?.mediaType !== undefined && row.type === 'file'
                ? { mediaType: op.override.mediaType }
                : {}),
              ...(op.override?.executable !== undefined && row.type === 'file'
                ? { executable: op.override.executable }
                : {}),
            }
          : {}),
        created: (isTop ? op.override?.times?.created : undefined) ?? b.now,
        modified: (isTop ? op.override?.times?.modified : undefined) ?? b.now,
        accessed: (isTop ? op.override?.times?.accessed : undefined) ?? b.now,
        changed: b.now,
        modseq: token,
        createdToken: token,
        syncToken: token,
        trashed: null,
        state: 0,
      }
      yield* t.putNode(copy)
      yield* this.#log(b, 'put', copy)
      if (isTop) top = copy
    }
    b.nodes += rows.length
    b.storage += bytes
    return { node: toNode(top as FileNodeRow), destroyed: slot.replaced ? idsOf(slot.replaced.rows) : [] }
  }

  *#setContent(
    b: Batch,
    op: {
      readonly id: FileNodeId
      readonly blob: BlobRef
      readonly mediaType?: string | undefined
      readonly times?: Times | undefined
      readonly if?: Precondition | undefined
    },
    dry = false,
  ): Step<FileNode> {
    const row = yield* this.#live(op.id)
    if (row.type === 'directory') throw fail('FILES_IS_DIRECTORY', `${row.name} is a directory`)
    checkPrecondition(row, op.if)
    yield* this.#needTokens(b, [row.id])
    if (op.blob.size > b.limits.maxFileSize)
      throw fail('FILES_TOO_BIG', `a file is at most ${b.limits.maxFileSize} bytes`)
    this.#room(b, op.blob.size - row.size, 0)
    const token = this.#tok(b)
    const next: FileNodeRow = {
      ...row,
      blob: op.blob.id,
      size: op.blob.size,
      mediaType: op.mediaType ?? row.mediaType,
      created: op.times?.created ?? row.created,
      modified: op.times?.modified ?? b.now,
      accessed: op.times?.accessed ?? row.accessed,
      changed: b.now,
      modseq: token,
    }
    if (dry) return toNode(next)
    // hidden, so every protocol and the quota skip it; the purge deletes it once the hold is released
    if (b.limits.held && row.blob !== op.blob.id)
      yield* t.putNode({ ...row, id: this.#newId() as FileNodeId, state: 2, modseq: token, trashed: null })
    yield* t.putNode(next)
    yield* this.#log(b, 'put', next)
    b.storage += op.blob.size - row.size
    return toNode(next)
  }

  *#acl(b: Batch, op: EngineAclOp): Step<FileNode> {
    const dir = yield* this.#dir(op.id)
    if (dir.role === 'trash') throw fail('FILES_ROLE', 'the Trash directory cannot be shared', { blocked: dir.id })
    const token = this.#tok(b)
    b.wrote = true
    yield* t.putAcl(dir.id, op.grantee, op.rights)
    const next = { ...dir, modseq: token }
    yield* t.putNode(next)
    yield* t.addChange({
      token,
      node: dir.id,
      parent: null,
      name: dir.name,
      op: 'acl',
      isDir: true,
      createdToken: dir.createdToken,
    })
    return toNode(next)
  }

  // ---- moving, renaming, trashing

  /** Root first: the rows from the root to `id`, as the batch's moves so far will leave the tree. */
  *#chainAfter(id: FileNodeId, moved: ReadonlyMap<FileNodeId, FileNodeId>): Step<FileNodeRow[]> {
    const rows: FileNodeRow[] = []
    for (let at: FileNodeId | null = id; at !== null; ) {
      const row: FileNodeRow = (yield* t.node(at)) as FileNodeRow
      rows.push(row)
      if (rows.length > MAX_DEPTH + 1) throw fail('FILES_CORRUPT', `${id} is deeper than any node may be`)
      at = moved.get(at) ?? row.parent
    }
    return rows.reverse()
  }

  /**
   * The checks of a move of `row` below `dest` as `name`, on the tree as the batch's earlier moves (`moved`: node to its
   * new parent) will leave it; the height of a moved directory is read when it could matter.
   */
  *#checkMove(
    row: FileNodeRow,
    dest: FileNodeRow,
    name: string,
    validate: boolean,
    moved: ReadonlyMap<FileNodeId, FileNodeId>,
  ): Step<readonly FileNodeId[]> {
    if (validate) this.#checkName(dest, name)
    const chain = yield* this.#chainAfter(dest.id, moved)
    if (chain.some((r) => r.id === row.id)) throw fail('FILES_CYCLE', `${row.name} cannot move into itself`)
    const here = yield* t.ancestors(row.id)
    let relative: string[][] = [[]]
    let lockRoots: FileNodeId[] = [row.id]
    if (row.type === 'directory') {
      const deeper =
        chain.length + 1 > here.length ||
        validatePath([...chain.slice(1).map((r) => r.name), name]) !== null ||
        nameBytes(name) + chain.length > here.length + nameBytes(row.name)
      if (deeper || (yield* t.lockCount()) > 0) {
        const all = yield* t.subtree(row.id, MOVE_SCAN + 1)
        if (all.length > MOVE_SCAN)
          throw fail('FILES_TOO_MANY', 'too many nodes under the directory to move it', { reason: 'subtree' })
        const live = all.filter((r) => r.state === 0)
        const rel = new Map<FileNodeId, string[]>([[row.id, []]])
        for (const r of live.slice(1)) rel.set(r.id, [...(rel.get(r.parent as FileNodeId) as string[]), r.name])
        relative = [...rel.values()]
        lockRoots = idsOf(live)
      }
    }
    for (const names of relative) this.#checkPath(chain, name, names)
    return lockRoots
  }

  *#planMove(
    b: Batch,
    index: number,
    op: Extract<FileOp, { readonly op: 'update' | 'trash' | 'restore' }>,
    onExists: ApplyOptions['onExists'],
    moved: ReadonlyMap<FileNodeId, FileNodeId>,
  ): Step<MovePlan> {
    const row = yield* this.#live(op.id)
    if (row.id === ROOT_ID) throw fail('FILES_ROLE', 'the root cannot change', { blocked: row.id })
    const trash = yield* this.trashRow()
    if (op.op === 'update') {
      const patch = op.patch
      checkPrecondition(row, op.if)
      if (patch.role !== undefined && patch.role !== row.role)
        throw fail(
          'FILES_ROLE',
          'roles are managed by the server',
          patch.role === 'trash' ? { existingId: trash.id } : {},
        )
      if (row.type === 'directory' && (patch.mediaType !== undefined || patch.executable !== undefined))
        throw fail('FILES_IS_DIRECTORY', `${row.name} is a directory`)
      const name = patch.name ?? row.name
      const parentId = patch.parent ?? (row.parent as FileNodeId)
      const moves = name !== row.name || parentId !== row.parent
      const scalar = {
        ...(patch.mediaType !== undefined ? { mediaType: patch.mediaType } : {}),
        ...(patch.executable !== undefined ? { executable: patch.executable } : {}),
        ...(patch.times !== undefined ? { times: patch.times } : {}),
      }
      if (!moves) {
        yield* this.#needTokens(b, [row.id])
        return { index, row, parent: parentId, name, onExists, ...scalar, trashed: 'keep', moves, lockRoots: [] }
      }
      if (row.role !== null) throw fail('FILES_ROLE', `${row.name} cannot be renamed or moved`, { blocked: row.id })
      const dest = yield* this.#dir(parentId)
      const lockRoots = yield* this.#checkMove(row, dest, name, true, moved)
      yield* this.#needTokens(b, [row.id, row.parent as FileNodeId, dest.id])
      yield* this.#needTokensBelow(b, lockRoots)
      if (dest.id !== row.parent && (yield* t.childCount(dest.id)) >= MAX_CHILDREN)
        throw fail('FILES_TOO_MANY', `at most ${MAX_CHILDREN} members in a directory`, { reason: 'children' })
      const trashed =
        dest.id === trash.id && row.parent !== trash.id
          ? { at: b.now, parent: row.parent as FileNodeId, name: row.name }
          : row.parent === trash.id && dest.id !== trash.id
            ? ('clear' as const)
            : ('keep' as const)
      return { index, row, parent: dest.id, name, onExists, ...scalar, trashed, moves, lockRoots }
    }
    if (row.role !== null) throw fail('FILES_ROLE', `${row.name} cannot be moved`, { blocked: row.id })
    if (op.op === 'trash') {
      const lockRoots = yield* this.#checkMove(row, trash, row.name, false, moved)
      yield* this.#needTokens(b, [row.id, row.parent as FileNodeId])
      yield* this.#needTokensBelow(b, lockRoots)
      return {
        index,
        row,
        parent: trash.id,
        name: row.name,
        onExists: 'rename',
        trashed: { at: b.now, parent: row.parent as FileNodeId, name: row.name },
        moves: true,
        lockRoots,
      }
    }
    if (row.parent !== trash.id || row.trashed === null)
      throw fail('FILES_UNSUPPORTED', `${row.name} is not in the Trash`, { reason: 'not-trashed' })
    const origin = yield* t.node(row.trashed.parent)
    const chain = origin?.state === 0 && origin.type === 'directory' ? yield* t.ancestors(origin.id) : []
    const back = chain.length > 0 && !chain.some((r) => r.id === trash.id)
    const dest = back ? (origin as FileNodeRow) : yield* this.#dir(ROOT_ID as FileNodeId)
    const lockRoots = yield* this.#checkMove(row, dest, row.trashed.name, false, moved)
    yield* this.#needTokens(b, [row.id, dest.id])
    yield* this.#needTokensBelow(b, lockRoots)
    return {
      index,
      row,
      parent: dest.id,
      name: row.trashed.name,
      onExists: 'rename',
      trashed: 'clear',
      restoredToTopLevel: !back,
      moves: true,
      lockRoots,
    }
  }

  /**
   * Writes one validated move over the name it wants (the row was lifted off its old key first). A taken name is
   * `onExists`'s call; a refusal leaves the row lifted for the caller to put back.
   */
  *#place(b: Batch, p: MovePlan, o: { readonly removeChildren: boolean }, unshared: FileNodeId[]): Step<FileNodeRow> {
    const dest = yield* this.#live(p.parent)
    let name = p.name
    let replaced: DestroyPlan | null = null
    if (p.moves) {
      const slot = yield* this.#slot(
        b,
        dest,
        p.name,
        { onExists: p.onExists, removeChildren: o.removeChildren, directory: p.row.type === 'directory' },
        yield* t.ancestors(p.row.id),
      )
      name = slot.name
      replaced = slot.replaced
    }
    if (replaced) yield* this.#destroyDo(b, replaced, unshared)
    const token = this.#tok(b)
    const row: FileNodeRow = {
      ...p.row,
      parent: p.parent,
      name,
      nameKey: foldName(name),
      mediaType: p.mediaType ?? p.row.mediaType,
      executable: p.executable ?? p.row.executable,
      created: p.times?.created ?? p.row.created,
      modified: p.times?.modified ?? p.row.modified,
      accessed: p.times?.accessed ?? p.row.accessed,
      changed: b.now,
      modseq: token,
      trashed: p.trashed === 'keep' ? p.row.trashed : p.trashed === 'clear' ? null : p.trashed,
    }
    yield* t.putNode(row)
    return row
  }

  // ---- apply

  /**
   * One batch in one commit. Sibling names are judged on the end state: destroys run first, then changes of content and
   * ACLs, then renames and moves (each lifted off its old name before any is placed, so names can swap), then creates
   * and copies in order. With `opts.atomic` the first refusal throws.
   */
  *apply(
    ops: readonly EngineOp[],
    o: EngineApplyOptions,
    limits: FilesWriteLimits,
    forced: ReadonlyMap<number, FilesError>,
  ): Step<EngineApplyResult> {
    const acc = yield* t.account()
    if (o.ifToken !== undefined && o.ifToken !== acc.token)
      throw fail('FILES_PRECONDITION', `state ${acc.token} is not ${o.ifToken}`)
    const b = this.#batch(acc, limits, o)
    const rm = { removeChildren: o.removeChildren ?? false }
    const results: (OpResult | undefined)[] = ops.map(() => undefined)
    const unshared: FileNodeId[] = []
    const refuse = (i: number, err: unknown) => {
      if (!(err instanceof FilesError) || o.atomic) throw err
      results[i] = { ok: false, error: err }
    }
    const ok = (i: number, node: FileNode | null, destroyed: readonly FileNodeId[] = [], extra = {}) => {
      results[i] = { ok: true, node, destroyed, ...extra }
    }
    for (const [i, err] of forced) refuse(i, err)
    const effective: EngineOp[] = [...ops]
    const pending = (kinds: EngineOp['op'][]) =>
      effective.flatMap((x, i) => (results[i] === undefined && kinds.includes(x.op) ? [i] : []))

    // a trash of a transient name or of a node already in the Trash is a destroy
    for (const i of pending(['trash'])) {
      try {
        const op = ops[i] as Extract<FileOp, { readonly op: 'trash' }>
        const row = yield* this.#live(op.id)
        const chain = yield* t.ancestors(row.id)
        if (isTransientName(row.name) || chain.some((r) => r.role === 'trash' && r.id !== row.id))
          effective[i] = { op: 'destroy', id: row.id, recursive: true }
      } catch (err) {
        refuse(i, err)
      }
    }

    // destroys, the deepest first: a directory is empty when its members went before it
    const destroys: { i: number; depth: number }[] = []
    for (const [i, op] of effective.entries()) {
      if (results[i] !== undefined || op.op !== 'destroy') continue
      destroys.push({ i, depth: (yield* t.ancestors(op.id)).length })
    }
    destroys.sort((x, y) => y.depth - x.depth)
    const deferred: number[] = []
    const destroyOp = function* (self: FilesEngine, i: number, final: boolean): Step<void> {
      try {
        const op = effective[i] as Extract<FileOp, { readonly op: 'destroy' }>
        const row = yield* self.#live(op.id)
        checkPrecondition(row, op.if)
        // a directory that still has members waits for the batch's moves, then answers on the end state
        if (!final && row.type === 'directory' && !op.recursive && (yield* t.childCount(row.id)) > 0) {
          deferred.push(i)
          return
        }
        const plan = yield* self.#destroyPlan(b, row, op.recursive)
        yield* self.#destroyDo(b, plan, unshared)
        ok(i, null, idsOf(plan.rows.slice(1)))
      } catch (err) {
        refuse(i, err)
      }
    }
    for (const { i } of destroys) yield* destroyOp(this, i, false)

    for (const i of pending(['set-content', 'acl'])) {
      try {
        const op = effective[i] as Extract<EngineOp, { readonly op: 'set-content' | 'acl' }>
        ok(i, op.op === 'acl' ? yield* this.#acl(b, op) : yield* this.#setContent(b, op))
      } catch (err) {
        refuse(i, err)
      }
    }

    // renames and moves
    const plans: MovePlan[] = []
    const moved = new Map<FileNodeId, FileNodeId>()
    const seen = new Set<FileNodeId>()
    for (const i of pending(['update', 'trash', 'restore'])) {
      try {
        const op = effective[i] as Extract<FileOp, { readonly op: 'update' | 'trash' | 'restore' }>
        if (seen.has(op.id))
          throw fail('FILES_UNSUPPORTED', `${op.id} is changed twice in one batch`, { reason: 'duplicate' })
        seen.add(op.id)
        const plan = yield* this.#planMove(b, i, op, o.onExists, moved)
        if (plan.moves) moved.set(plan.row.id, plan.parent)
        plans.push(plan)
      } catch (err) {
        refuse(i, err)
      }
    }
    for (const p of plans) if (p.moves) yield* t.putNode({ ...p.row, nameKey: `\u0001${p.row.id}` })
    const placed = new Map<FileNodeId, { plan: MovePlan; row: FileNodeRow }>()
    const undone = new Map<number, FilesError>()
    const putBack = function* back(plan: MovePlan): Step<void> {
      const holder = yield* t.child(plan.row.parent as FileNodeId, plan.row.nameKey)
      if (holder && holder.id !== plan.row.id) {
        // only a move placed earlier in this batch can hold a name this move lifted
        const later = placed.get(holder.id) as { plan: MovePlan; row: FileNodeRow }
        yield* back(later.plan)
        undone.set(later.plan.index, fail('FILES_EXISTS', `${later.plan.name} exists`, { existingId: plan.row.id }))
      }
      yield* t.putNode(plan.row)
      placed.delete(plan.row.id)
    }
    for (const p of plans) {
      try {
        placed.set(p.row.id, { plan: p, row: yield* this.#place(b, p, rm, unshared) })
      } catch (err) {
        if (p.moves) yield* putBack(p)
        refuse(p.index, err)
      }
    }
    for (const { plan, row } of placed.values()) {
      if (undone.has(plan.index)) continue
      if (plan.moves) {
        yield* this.#log(b, 'remove', plan.row)
        yield* this.#endLocks(plan.lockRoots)
      }
      yield* this.#log(b, 'put', row)
      ok(plan.index, toNode(row), [], plan.restoredToTopLevel ? { restoredToTopLevel: true } : {})
    }
    for (const [i, err] of undone) refuse(i, err)
    for (const i of deferred) yield* destroyOp(this, i, true)

    // creates and copies, in order
    const made = new Map<number, FileNodeId>()
    for (const i of pending(['mkdir', 'create', 'copy'])) {
      try {
        const op = effective[i] as Extract<FileOp, { readonly op: 'mkdir' | 'create' | 'copy' }>
        let r: { readonly node: FileNode; readonly destroyed: FileNodeId[] }
        if (op.op === 'copy') r = yield* this.#copy(b, op, { onExists: o.onExists, ...rm }, unshared)
        else {
          const ref = op.parent
          const parentId = typeof ref === 'string' ? ref : made.get(ref.after)
          if (parentId === undefined)
            throw fail('FILES_NO_NODE', `operation ${(ref as { after: number }).after} created no directory`)
          const parent = yield* this.#dir(parentId)
          r = yield* this.#create(
            b,
            {
              parent,
              name: op.name,
              blob: op.op === 'create' ? op.blob : null,
              ...(op.op === 'create' ? { mediaType: op.mediaType, executable: op.executable } : {}),
              ...(op.times ? { times: op.times } : {}),
            },
            { onExists: o.onExists, ...rm },
            unshared,
          )
          if (op.op === 'mkdir') made.set(i, r.node.id)
        }
        ok(i, r.node, r.destroyed)
      } catch (err) {
        refuse(i, err)
      }
    }

    yield* this.#flush(b)
    const newToken = b.wrote ? (b.token as FilesToken) : acc.token
    return { results: results as OpResult[], oldToken: acc.token, newToken, unshared }
  }

  // ---- put

  *#target(
    target: PutTarget,
    o: Pick<FilesEnginePutOptions, 'if'>,
  ): Step<{ readonly existing: FileNodeRow | undefined; readonly parent: FileNodeRow | null; readonly name: string }> {
    if (target.id !== undefined) {
      const existing = yield* this.#live(target.id)
      if (existing.type === 'directory') throw fail('FILES_IS_DIRECTORY', `${existing.name} is a directory`)
      checkPrecondition(existing, o.if)
      return { existing, parent: null, name: existing.name }
    }
    const parent = yield* this.#dir(target.parent as FileNodeId)
    const name = target.name as string
    const existing = yield* t.child(parent.id, foldName(name))
    if (existing?.type === 'directory') throw fail('FILES_IS_DIRECTORY', `${existing.name} is a directory`)
    checkPrecondition(existing, o.if)
    return { existing, parent, name }
  }

  /** `put` without the write: preconditions, locks, names, limits for a file of `size` bytes (null: not known). */
  *checkPut(target: PutTarget, size: number | null, o: FilesEnginePutOptions, limits: FilesWriteLimits): Step<void> {
    const acc = yield* t.account()
    const b = this.#batch(acc, limits, o)
    const blob = { id: '' as BlobId, size: size ?? 0 }
    const { existing, parent, name } = yield* this.#target(target, o)
    if (existing)
      yield* this.#setContent(b, { id: existing.id, blob, ...(o.mediaType ? { mediaType: o.mediaType } : {}) }, true)
    else
      yield* this.#create(
        b,
        { parent: parent as FileNodeRow, name, blob },
        { onExists: 'fail', removeChildren: false },
        [],
        true,
      )
  }

  /** Replaces the file's content, or creates it under `target.parent`, for a blob that is committed. */
  *put(
    target: PutTarget,
    blob: BlobRef,
    o: FilesEnginePutOptions,
    limits: FilesWriteLimits,
  ): Step<PutResult & { readonly token: FilesToken }> {
    const acc = yield* t.account()
    const b = this.#batch(acc, limits, o)
    const { existing, parent, name } = yield* this.#target(target, o)
    const times = o.modified === undefined ? undefined : { modified: o.modified }
    let node: FileNode
    if (existing)
      node = yield* this.#setContent(b, {
        id: existing.id,
        blob,
        ...(o.mediaType ? { mediaType: o.mediaType } : {}),
        ...(times ? { times } : {}),
      })
    else
      node = (yield* this.#create(
        b,
        {
          parent: parent as FileNodeRow,
          name,
          blob,
          ...(o.mediaType ? { mediaType: o.mediaType } : {}),
          ...(times ? { times } : {}),
        },
        { onExists: 'fail', removeChildren: false },
        [],
      )).node
    yield* this.#flush(b)
    return { node, created: existing === undefined, token: b.token as FilesToken }
  }

  // ---- locks

  #timeout(seconds: number | null): number {
    return Math.min(LOCK_MAX_SECONDS, Math.max(LOCK_MIN_SECONDS, seconds ?? LOCK_DEFAULT_SECONDS))
  }

  *lock(
    target: { readonly id: FileNodeId } | { readonly parent: FileNodeId; readonly name: string },
    req: LockRequest,
    empty: BlobRef,
    o: EngineApplyOptions,
    limits: FilesWriteLimits,
  ): Step<{ readonly lock: FileLock; readonly created: FileNode | null; readonly token: FilesToken | null }> {
    const acc = yield* t.account()
    const b = this.#batch(acc, limits, o)
    if (req.owner !== undefined && nameBytes(req.owner) > LOCK_OWNER_BYTES)
      throw fail('FILES_UNSUPPORTED', `a lock owner is at most ${LOCK_OWNER_BYTES} bytes`, { reason: 'owner' })
    yield* t.removeExpiredLocks(b.now)
    let created: FileNode | null = null
    let row: FileNodeRow
    if ('id' in target) row = yield* this.#live(target.id)
    else {
      const parent = yield* this.#dir(target.parent)
      const existing = yield* t.child(parent.id, foldName(target.name))
      if (existing) row = existing
      else {
        const r = yield* this.#create(
          b,
          { parent, name: target.name, blob: empty },
          { onExists: 'fail', removeChildren: false },
          [],
        )
        created = r.node
        row = yield* this.#live(r.node.id)
      }
    }
    const covering = yield* this.#covering(row.id, b.now)
    if (covering[0]) throw this.#blockedBy(covering[0], row.id)
    const infinite = row.type === 'directory' && req.infinite
    if (infinite) {
      const all = yield* t.subtree(row.id, MAX_SUBTREE_NODES + 1)
      if (all.length > MAX_SUBTREE_NODES)
        throw fail('FILES_TOO_MANY', `at most ${MAX_SUBTREE_NODES} nodes under a lock`, { reason: 'subtree' })
      const inside = (yield* t.locksRootedAt(idsOf(all))).find((l) => l.expiresAt > b.now)
      if (inside) throw this.#blockedBy(inside, inside.node)
    }
    if ((yield* t.lockCount()) >= MAX_LOCKS_PER_ACCOUNT)
      throw fail('FILES_TOO_MANY', `at most ${MAX_LOCKS_PER_ACCOUNT} locks`, { reason: 'locks' })
    const lock: FileLockRow = {
      token: this.#newLockToken(),
      node: row.id,
      principal: req.principal,
      owner: req.owner ?? null,
      infinite,
      expiresAt: b.now + this.#timeout(req.timeoutSeconds) * 1000,
      created: b.now,
    }
    yield* t.putLock(lock)
    yield* this.#flush(b)
    return { lock: toLock(lock), created, token: b.wrote ? (b.token as FilesToken) : null }
  }

  *#own(token: string, principal: PrincipalId, foreign: FilesErrorCode): Step<FileLockRow> {
    const lock = yield* t.lock(token)
    if (!lock || lock.expiresAt <= this.#now()) throw fail('FILES_NO_LOCK', `lock ${token} does not exist`)
    if (lock.principal !== principal) throw fail(foreign, `lock ${token} belongs to another principal`)
    return lock
  }

  *refreshLock(token: string, principal: PrincipalId, timeoutSeconds: number | null): Step<FileLock> {
    const lock = yield* this.#own(token, principal, 'FILES_NO_LOCK')
    const next = { ...lock, expiresAt: this.#now() + this.#timeout(timeoutSeconds) * 1000 }
    yield* t.putLock(next)
    return toLock(next)
  }

  *unlock(token: string, principal: PrincipalId): Step<void> {
    yield* this.#own(token, principal, 'FILES_NO_PERMISSION')
    yield* t.removeLock(token)
  }

  *locksOn(id: FileNodeId): Step<FileLock[]> {
    const row = yield* t.node(id)
    if (row?.state !== 0) return []
    return (yield* this.#covering(id, this.#now())).map(toLock)
  }

  *locksRootedAt(ids: readonly FileNodeId[]): Step<FileLock[]> {
    const now = this.#now()
    return (yield* t.locksRootedAt(ids)).filter((l) => l.expiresAt > now).map(toLock)
  }

  // ---- rows for the sharing view

  *aclChain(id: FileNodeId): Step<AclChain | null> {
    const chain = yield* t.ancestors(id)
    if (chain.length === 0 || chain.some((r) => r.state !== 0)) return null
    const acl: FileAclRow[] = []
    for (const row of chain) if (row.type === 'directory') for (const e of yield* t.acl(row.id)) acl.push(e)
    return { chain: chain.map(toNode), acl }
  }

  /** Every ACL entry on live directories: `haraka store verify` checks the share index against them. */
  *aclAll(): Step<FileAclRow[]> {
    const out: FileAclRow[] = []
    for (let after: FileNodeId | '' = ''; ; ) {
      const page: FileNodeRow[] = yield* t.scan(after, CHUNK)
      for (const row of page)
        if (row.state === 0 && row.type === 'directory') for (const e of yield* t.acl(row.id)) out.push(e)
      if (page.length < CHUNK) break
      after = (page.at(-1) as FileNodeRow).id
    }
    return out
  }

  *aclFor(grantees: readonly string[]): Step<FileAclRow[]> {
    const out: FileAclRow[] = []
    for (const entry of yield* t.aclFor(grantees)) {
      const dir = yield* t.node(entry.node)
      if (dir?.state === 0) out.push(entry)
    }
    return out
  }

  *subscriptions(principal: string): Step<FileSubscriptionRow[]> {
    return yield* t.subscriptions(principal)
  }

  /**
   * A sharee's own state: its row, and a new token so every state string moves, but no log row: the log is read by
   * everyone, and a sharee's subscription is not a change to the directory.
   */
  *setSubscription(principal: string, id: FileNodeId, subscribed: boolean): Step<FilesToken> {
    yield* this.#dir(id)
    const acc = yield* t.account()
    const token = acc.token + 1n
    yield* t.putSubscription({ principal, node: id, subscribed })
    yield* t.setAccount({ ...acc, token })
    return token
  }

  // ---- sweep and checks

  /** Deletes the rows a hold kept, then the purge-pending ones; the service calls it only for an account not on hold. */
  *purge(limit: number): Step<{ readonly purged: number; readonly freedBytes: number }> {
    const kept = yield* t.byState(2, Math.min(limit, PURGE_BATCH))
    const rows = kept.length > 0 ? kept : yield* t.byState(1, Math.min(limit, PURGE_BATCH))
    let freedBytes = 0
    for (const row of rows) {
      freedBytes += row.size
      yield* t.removeNode(row.id)
    }
    return { purged: rows.length, freedBytes }
  }

  *expiredTrash(before: number, limit: number): Step<FileNodeId[]> {
    return idsOf(yield* t.trashedBefore(before, limit))
  }

  /** The invariants the rows can show: counters, the tree, names, roles, tokens and the log. */
  *verify(): Step<string[]> {
    const problems: string[] = []
    const acc = yield* t.account()
    let storage = 0
    let nodes = 0
    let roots = 0
    const roles = new Map<string, number>()
    const parents = new Map<FileNodeId, FileNodeRow>()
    for (let after: FileNodeId | '' = ''; ; ) {
      const page: FileNodeRow[] = yield* t.scan(after, CHUNK)
      for (const row of page) {
        if (row.state === 0 && row.parent !== null) parents.set(row.id, row)
        if (row.state === 0 && row.role === null) {
          storage += row.size
          nodes += 1
        }
        if (row.role !== null && row.state === 0) roles.set(row.role, (roles.get(row.role) ?? 0) + 1)
        if (row.parent === null) roots += row.id === ROOT_ID ? 1 : 0
        if (row.nameKey !== foldName(row.name) && row.id !== ROOT_ID) problems.push(`name-key: ${row.id}`)
        if (row.modseq > acc.token || row.createdToken > row.modseq)
          problems.push(`node-token: ${row.id} at ${row.modseq}/${row.createdToken}, account ${acc.token}`)
        if ((row.type === 'file') !== (row.blob !== null)) problems.push(`blob-column: ${row.id}`)
        if (row.type === 'directory' && row.size !== 0) problems.push(`directory-size: ${row.id}`)
      }
      if (page.length < CHUNK) break
      after = (page.at(-1) as FileNodeRow).id
    }
    if (roots !== 1) problems.push(`root: ${roots} root rows`)
    for (const role of ['root', 'trash'])
      if ((roles.get(role) ?? 0) !== 1) problems.push(`roles: ${roles.get(role) ?? 0} ${role} directories`)
    for (const row of parents.values()) {
      let chain: FileNodeRow[]
      try {
        chain = yield* t.ancestors(row.id)
      } catch {
        problems.push(`cycle: ${row.id} is its own ancestor`)
        continue
      }
      const top = chain[0]
      if (top?.id !== ROOT_ID) problems.push(`orphan: ${row.id} is not below the root`)
      else {
        const above = chain.at(-2)
        if (above?.type !== 'directory') problems.push(`parent-type: ${row.id} sits under a file`)
        if (above && above.state !== 0) problems.push(`hidden-parent: ${row.id} is live under a hidden directory`)
        if (chain.length - 1 > MAX_DEPTH) problems.push(`depth: ${row.id} is ${chain.length - 1} deep`)
      }
    }
    if (storage !== acc.storage) problems.push(`storage: counted ${storage} bytes, stored ${acc.storage}`)
    if (nodes !== acc.nodes) problems.push(`nodes: counted ${nodes}, stored ${acc.nodes}`)
    let prev = 0n
    for (const r of yield* t.changes({ account: true }, acc.trimmedBelow - 1n, MAX_TOKEN, MAX)) {
      if (r.token < prev) problems.push(`changelog-order: ${r.token} after ${prev}`)
      prev = r.token
    }
    if (prev > acc.token) problems.push(`changelog-above-account: ${prev}`)
    return problems
  }
}

export function toLock(row: FileLockRow): FileLock {
  return {
    token: row.token,
    node: row.node,
    principal: row.principal,
    owner: row.owner,
    infinite: row.infinite,
    expiresAt: row.expiresAt,
  }
}
