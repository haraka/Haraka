import type { CollectionId, CollectionKind, GroupwareQuery, ObjectId, SyncToken } from '@haraka/groupware'
import type {
  CollectionRow,
  GroupwareAccountRow,
  GroupwareChangeRow,
  GroupwareTables,
  ObjectRow,
} from '../core/groupware-tables.ts'

export const INITIAL_GROUPWARE_ACCOUNT: GroupwareAccountRow = { token: 0n, trimmedBelow: 1n, seeded: false, storage: 0 }

const byName = (a: ObjectRow, b: ObjectRow) => (a.name < b.name ? -1 : 1)

/**
 * `GroupwareTables` in plain maps, with the undo journal of `MemoryTables`: every write records its inverse and a
 * throw replays the journal backwards. Rows are immutable, so handing them out needs no copy.
 */
export class MemoryGroupwareTables implements GroupwareTables {
  #account: GroupwareAccountRow = INITIAL_GROUPWARE_ACCOUNT
  readonly #collections = new Map<CollectionId, CollectionRow>()
  /** Per collection: name → row. */
  readonly #objects = new Map<CollectionId, Map<string, ObjectRow>>()
  readonly #byId = new Map<ObjectId, ObjectRow>()
  #changes: GroupwareChangeRow[] = []
  readonly #sharing = new Map<string, string>()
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

  account(): GroupwareAccountRow {
    return this.#account
  }

  setAccount(row: GroupwareAccountRow): void {
    const old = this.#account
    this.#undo(() => (this.#account = old))
    this.#account = row
  }

  collections(kind: CollectionKind): CollectionRow[] {
    return [...this.#collections.values()].filter((c) => c.kind === kind)
  }

  collection(id: CollectionId): CollectionRow | undefined {
    return this.#collections.get(id)
  }

  collectionByName(kind: CollectionKind, name: string): CollectionRow | undefined {
    return this.collections(kind).find((c) => c.name === name)
  }

  putCollection(row: CollectionRow): void {
    this.#put(this.#collections, row.id, row)
    if (!this.#objects.has(row.id)) this.#put(this.#objects, row.id, new Map())
  }

  removeCollection(id: CollectionId): void {
    for (const row of this.#box(id).values()) this.#put(this.#byId, row.id, undefined)
    this.#put(this.#objects, id, undefined)
    this.#put(this.#collections, id, undefined)
  }

  #box(id: CollectionId): Map<string, ObjectRow> {
    return this.#objects.get(id) ?? new Map()
  }

  objects(collection: CollectionId, names: readonly string[] | null, after: string, limit: number): ObjectRow[] {
    const box = this.#box(collection)
    const rows = names === null ? [...box.values()] : names.flatMap((n) => box.get(n) ?? [])
    return [...new Set(rows)]
      .filter((r) => r.name > after)
      .sort(byName)
      .slice(0, limit)
  }

  objectsById(ids: readonly ObjectId[]): ObjectRow[] {
    return ids.flatMap((id) => this.#byId.get(id) ?? [])
  }

  objectCount(collection: CollectionId): number {
    return this.#box(collection).size
  }

  objectsByModseq(collections: readonly CollectionId[], after: SyncToken, limit: number): ObjectRow[] {
    return collections
      .flatMap((c) => [...this.#box(c).values()])
      .filter((r) => r.modseq > after)
      .sort((a, b) => (a.modseq < b.modseq ? -1 : 1))
      .slice(0, limit)
  }

  objectsByUid(collections: readonly CollectionId[], uid: string): ObjectRow[] {
    return collections.flatMap((c) => [...this.#box(c).values()].filter((r) => r.uid === uid))
  }

  putObject(row: ObjectRow): void {
    const box = this.#box(row.collection)
    const old = box.get(row.name)
    if (old && old.id !== row.id) this.#put(this.#byId, old.id, undefined)
    this.#put(box, row.name, row)
    this.#put(this.#byId, row.id, row)
  }

  removeObject(collection: CollectionId, name: string): void {
    const box = this.#box(collection)
    const row = box.get(name)
    if (!row) return
    this.#put(box, name, undefined)
    if (this.#byId.get(row.id) === row) this.#put(this.#byId, row.id, undefined)
  }

  search(q: GroupwareQuery, after: ObjectId | '', limit: number) {
    const ids = this.objectsByModseq(q.collections as CollectionId[], -1n, Number.MAX_SAFE_INTEGER)
      .map((r) => r.id)
      .filter((id) => id > after)
      .sort()
      .slice(0, limit)
    return { ids, last: ids.length < limit ? null : (ids.at(-1) as ObjectId) }
  }

  addChange(row: GroupwareChangeRow): void {
    const n = this.#changes.length
    this.#undo(() => this.#changes.splice(n))
    this.#changes.push(row)
  }

  changes(since: SyncToken, until: SyncToken, collection: CollectionId | null, limit: number): GroupwareChangeRow[] {
    const out: GroupwareChangeRow[] = []
    for (const c of this.#changes) {
      if (out.length === limit) break
      if (c.token > since && c.token <= until && (collection === null || c.collection === collection)) out.push(c)
    }
    return out
  }

  trimChanges(before: SyncToken): number {
    const old = this.#changes
    this.#undo(() => (this.#changes = old))
    this.#changes = old.filter((c) => c.token >= before)
    return old.length - this.#changes.length
  }

  sharingRows(prefix: string): { readonly key: string; readonly value: string }[] {
    return [...this.#sharing]
      .filter(([key]) => key.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, value]) => ({ key, value }))
  }

  putSharingRow(key: string, value: string | null): void {
    this.#put(this.#sharing, key, value ?? undefined)
  }
}
