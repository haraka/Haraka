import type { BlobId } from 'haraka/core'
import type { FileNodeId, FilesToken, FileQuery, NodeRole } from '#files'
import type {
  FileAclRow,
  FileChangeRow,
  FileLockRow,
  FileNodeRow,
  FilesAccountRow,
  FilesTables,
  FileSubscriptionRow,
} from '../core/files-tables.ts'

export const INITIAL_FILES_ACCOUNT: FilesAccountRow = {
  token: 0n,
  trimmedBelow: 1n,
  seeded: false,
  storage: 0,
  nodes: 0,
}

const ROOT = 'root'

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const byCursor = (a: FileNodeRow, b: FileNodeRow) => compare(a.nameKey, b.nameKey) || compare(a.id, b.id)
const cursorOf = (row: FileNodeRow) => `${row.nameKey}\u0000${row.id}`

/**
 * `FilesTables` in plain maps, with the undo journal of `MemoryGroupwareTables`: every write records its inverse and a
 * throw replays the journal backwards. Rows are immutable, so handing them out needs no copy. Like the SQL drivers'
 * unique indexes, `putNode` refuses a second live row with a sibling's name key or a role already held.
 */
export class MemoryFilesTables implements FilesTables {
  #account: FilesAccountRow = INITIAL_FILES_ACCOUNT
  readonly #nodes = new Map<FileNodeId, FileNodeRow>()
  /** parent -> nameKey -> id, live rows only. */
  readonly #siblings = new Map<FileNodeId, Map<string, FileNodeId>>()
  readonly #acl = new Map<FileNodeId, Map<string, string>>()
  readonly #subscriptions = new Map<string, Map<FileNodeId, boolean>>()
  readonly #locks = new Map<string, FileLockRow>()
  #changes: FileChangeRow[] = []
  #journal: (() => void)[] | null = null

  #undo(fn: () => void): void {
    this.#journal?.push(fn)
  }

  #put<K, V>(map: Map<K, V>, key: K, value: V | undefined): void {
    const had = map.has(key)
    const old = map.get(key)
    this.#undo(() => (had ? map.set(key, old as V) : map.delete(key)))
    if (value === undefined) map.delete(key)
    else map.set(key, value)
  }

  atomic<T>(fn: () => T): T {
    if (this.#journal) return fn()
    const journal: (() => void)[] = []
    this.#journal = journal
    try {
      const result = fn()
      this.#journal = null
      return result
    } catch (err) {
      this.#journal = null
      for (const undo of journal.reverse()) undo()
      throw err
    }
  }

  account(): FilesAccountRow {
    return this.#account
  }

  setAccount(row: FilesAccountRow): void {
    const old = this.#account
    this.#undo(() => (this.#account = old))
    this.#account = row
  }

  node(id: FileNodeId): FileNodeRow | undefined {
    return this.#nodes.get(id)
  }

  #live(parent: FileNodeId): FileNodeRow[] {
    return [...(this.#siblings.get(parent)?.values() ?? [])].map((id) => this.#nodes.get(id) as FileNodeRow)
  }

  child(parent: FileNodeId, nameKey: string): FileNodeRow | undefined {
    const id = this.#siblings.get(parent)?.get(nameKey)
    return id === undefined ? undefined : this.#nodes.get(id)
  }

  children(parent: FileNodeId, after: string, limit: number): FileNodeRow[] {
    return this.#live(parent)
      .filter((row) => cursorOf(row) > after)
      .sort(byCursor)
      .slice(0, limit)
  }

  childCount(parent: FileNodeId): number {
    return this.#siblings.get(parent)?.size ?? 0
  }

  byRole(role: NodeRole): FileNodeRow | undefined {
    for (const row of this.#nodes.values()) if (row.state === 0 && row.role === role) return row
    return undefined
  }

  ancestors(id: FileNodeId): FileNodeRow[] {
    const chain: FileNodeRow[] = []
    for (let row = this.#nodes.get(id); row; row = row.parent === null ? undefined : this.#nodes.get(row.parent)) {
      chain.push(row)
      if (chain.length > 1000) throw new Error(`file tree cycle at ${id}`)
    }
    return chain.reverse()
  }

  subtree(id: FileNodeId, limit: number): FileNodeRow[] {
    const top = this.#nodes.get(id)
    if (!top) return []
    const children = Map.groupBy(
      [...this.#nodes.values()].filter((r) => r.parent !== null),
      (r) => r.parent as FileNodeId,
    )
    const out: FileNodeRow[] = []
    const queue = [top]
    for (let row = queue.shift(); row && out.length < limit; row = queue.shift()) {
      out.push(row)
      for (const child of (children.get(row.id) ?? []).sort(byCursor)) queue.push(child)
    }
    return out
  }

  byBlob(blob: BlobId, limit: number): FileNodeRow[] {
    return [...this.#nodes.values()]
      .filter((r) => r.state === 0 && r.type === 'file' && r.blob === blob)
      .sort((a, b) => compare(a.id, b.id))
      .slice(0, limit)
  }

  search(q: FileQuery, after: FileNodeId | '', limit: number) {
    let admitted: Set<FileNodeId> | null = null
    if (q.scope !== undefined || q.scopeNodes !== undefined) {
      admitted = new Set(q.scopeNodes)
      for (const top of q.scope ?? [])
        for (const row of this.subtree(top, Number.MAX_SAFE_INTEGER)) admitted.add(row.id)
    }
    const rows = [...this.#nodes.values()]
      .filter((r) => r.state === 0 && r.id !== ROOT && r.id > after && (admitted === null || admitted.has(r.id)))
      .sort((a, b) => compare(a.id, b.id))
      .slice(0, limit)
    return { rows, last: rows.length === limit ? (rows.at(-1) as FileNodeRow).id : null }
  }

  scan(after: FileNodeId | '', limit: number): FileNodeRow[] {
    return [...this.#nodes.values()]
      .filter((r) => r.id > after)
      .sort((a, b) => compare(a.id, b.id))
      .slice(0, limit)
  }

  byState(state: 1 | 2, limit: number): FileNodeRow[] {
    return [...this.#nodes.values()]
      .filter((r) => r.state === state)
      .sort((a, b) => compare(a.id, b.id))
      .slice(0, limit)
  }

  trashedBefore(before: number, limit: number): FileNodeRow[] {
    return [...this.#nodes.values()]
      .filter((r) => r.state === 0 && r.trashed !== null && r.trashed.at < before)
      .sort((a, b) => (a.trashed as { at: number }).at - (b.trashed as { at: number }).at || compare(a.id, b.id))
      .slice(0, limit)
  }

  putNode(row: FileNodeRow): void {
    const old = this.#nodes.get(row.id)
    if (row.state === 0 && row.parent !== null) {
      const taken = this.#siblings.get(row.parent)?.get(row.nameKey)
      if (taken !== undefined && taken !== row.id)
        throw new Error(`sibling name ${JSON.stringify(row.name)} is taken under ${row.parent}`)
    }
    if (row.state === 0 && row.role !== null) {
      const holder = this.byRole(row.role)
      if (holder && holder.id !== row.id) throw new Error(`role ${row.role} is held by ${holder.id}`)
    }
    if (old) this.#unlink(old)
    this.#put(this.#nodes, row.id, row)
    if (row.state === 0 && row.parent !== null) this.#link(row)
  }

  #link(row: FileNodeRow): void {
    const parent = row.parent as FileNodeId
    const siblings = this.#siblings.get(parent)
    if (siblings) this.#put(siblings, row.nameKey, row.id)
    else this.#put(this.#siblings, parent, new Map([[row.nameKey, row.id]]))
  }

  #unlink(row: FileNodeRow): void {
    if (row.state !== 0 || row.parent === null) return
    const siblings = this.#siblings.get(row.parent) as Map<string, FileNodeId>
    this.#put(siblings, row.nameKey, undefined)
  }

  removeNode(id: FileNodeId): void {
    const row = this.#nodes.get(id)
    if (!row) return
    this.#unlink(row)
    this.#put(this.#nodes, id, undefined)
    this.#put(this.#acl, id, undefined)
    for (const subs of this.#subscriptions.values()) if (subs.has(id)) this.#put(subs, id, undefined)
    for (const lock of this.#locks.values()) if (lock.node === id) this.#put(this.#locks, lock.token, undefined)
  }

  blobs(after: BlobId | '', limit: number): BlobId[] {
    const ids = new Set<BlobId>()
    for (const r of this.#nodes.values()) if (r.blob !== null && r.blob > after) ids.add(r.blob)
    return [...ids].sort(compare).slice(0, limit)
  }

  acl(node: FileNodeId): FileAclRow[] {
    return [...(this.#acl.get(node) ?? [])]
      .sort(([a], [b]) => compare(a, b))
      .map(([grantee, rights]) => ({ node, grantee, rights }))
  }

  aclFor(grantees: readonly string[]): FileAclRow[] {
    const out: FileAclRow[] = []
    for (const [node, entries] of this.#acl)
      for (const [grantee, rights] of entries) if (grantees.includes(grantee)) out.push({ node, grantee, rights })
    return out.sort((a, b) => compare(a.node, b.node) || compare(a.grantee, b.grantee))
  }

  putAcl(node: FileNodeId, grantee: string, rights: string | null): void {
    const entries = this.#acl.get(node)
    if (entries) this.#put(entries, grantee, rights ?? undefined)
    else if (rights !== null) this.#put(this.#acl, node, new Map([[grantee, rights]]))
  }

  subscriptions(principal: string): FileSubscriptionRow[] {
    return [...(this.#subscriptions.get(principal) ?? [])]
      .sort(([a], [b]) => compare(a, b))
      .map(([node, subscribed]) => ({ principal, node, subscribed }))
  }

  putSubscription(row: FileSubscriptionRow): void {
    const subs = this.#subscriptions.get(row.principal)
    if (subs) this.#put(subs, row.node, row.subscribed)
    else this.#put(this.#subscriptions, row.principal, new Map([[row.node, row.subscribed]]))
  }

  lock(token: string): FileLockRow | undefined {
    return this.#locks.get(token)
  }

  locksRootedAt(nodes: readonly FileNodeId[]): FileLockRow[] {
    return [...this.#locks.values()].filter((l) => nodes.includes(l.node)).sort((a, b) => compare(a.token, b.token))
  }

  lockCount(): number {
    return this.#locks.size
  }

  putLock(row: FileLockRow): void {
    this.#put(this.#locks, row.token, row)
  }

  removeLock(token: string): void {
    this.#put(this.#locks, token, undefined)
  }

  removeExpiredLocks(now: number): number {
    let n = 0
    for (const lock of [...this.#locks.values()])
      if (lock.expiresAt <= now) {
        this.#put(this.#locks, lock.token, undefined)
        n++
      }
    return n
  }

  addChange(row: FileChangeRow): void {
    const n = this.#changes.length
    this.#undo(() => this.#changes.splice(n))
    this.#changes.push(row)
  }

  changes(
    scope: { readonly dir: FileNodeId } | { readonly account: true },
    since: FilesToken,
    until: FilesToken,
    limit: number,
  ): FileChangeRow[] {
    const out: FileChangeRow[] = []
    for (const c of this.#changes) {
      if (out.length === limit) break
      if (c.token <= since || c.token > until) continue
      if ('dir' in scope && (c.op === 'acl' ? c.node : c.parent) !== scope.dir) continue
      out.push(c)
    }
    return out
  }

  trimChanges(before: FilesToken): number {
    const old = this.#changes
    this.#undo(() => (this.#changes = old))
    this.#changes = old.filter((c) => c.token >= before)
    return old.length - this.#changes.length
  }
}
