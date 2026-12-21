import { type FileCondition, type FileFilter, type FileNodeId, type FileQuery, foldName, matchGlob } from '#files'
import type { FileNodeRow } from '../core/files-tables.ts'

/** What a filter needs to know about a node besides its row. */
export interface NodeFacts {
  readonly row: FileNodeRow
  /** Ancestors below the root: a top-level node is 0. */
  readonly depth: number
  /** Strict ancestors, the root included. */
  readonly ancestors: ReadonlySet<FileNodeId>
}

/** The one directory a filter confines a query to, which the parent index lists without a scan of the account. */
export function indexedParent(filter: FileFilter | null): FileNodeId | null {
  if (filter === null) return null
  if (!('operator' in filter)) return filter.parentId ?? (filter.isTopLevel === true ? ('root' as FileNodeId) : null)
  if (filter.operator !== 'AND') return null
  for (const c of filter.conditions) {
    const found = indexedParent(c)
    if (found !== null) return found
  }
  return null
}

/** The ids `descendantId` conditions name: the engine reads their ancestors once per query. */
export function descendantTargets(filter: FileFilter | null): FileNodeId[] {
  if (filter === null) return []
  if ('operator' in filter) return filter.conditions.flatMap(descendantTargets)
  return filter.descendantId === undefined ? [] : [filter.descendantId]
}

function matchesCondition(
  c: FileCondition,
  { row, ancestors }: NodeFacts,
  below: ReadonlyMap<FileNodeId, ReadonlySet<FileNodeId>>,
): boolean {
  const file = row.type === 'file'
  if (c.isTopLevel !== undefined && (row.parent === 'root') !== c.isTopLevel) return false
  if (c.parentId !== undefined && row.parent !== c.parentId) return false
  if (c.ancestorId !== undefined && !ancestors.has(c.ancestorId)) return false
  if (c.descendantId !== undefined && !below.get(c.descendantId)?.has(row.id)) return false
  if (c.nodeType !== undefined && row.type !== c.nodeType) return false
  if (c.role !== undefined && (file || row.role !== c.role)) return false
  if (c.hasAnyRole !== undefined && (file || (row.role !== null) !== c.hasAnyRole)) return false
  if (c.blobId !== undefined && (!file || row.blob !== c.blobId)) return false
  if (c.isExecutable !== undefined && (!file || row.executable !== c.isExecutable)) return false
  if (c.createdBefore !== undefined && !(row.created < c.createdBefore)) return false
  if (c.createdAfter !== undefined && !(row.created >= c.createdAfter)) return false
  if (c.modifiedBefore !== undefined && !(row.modified < c.modifiedBefore)) return false
  if (c.modifiedAfter !== undefined && !(row.modified >= c.modifiedAfter)) return false
  if (c.accessedBefore !== undefined && !(row.accessed < c.accessedBefore)) return false
  if (c.accessedAfter !== undefined && !(row.accessed >= c.accessedAfter)) return false
  if (c.minSize !== undefined && (!file || row.size < c.minSize)) return false
  if (c.maxSize !== undefined && (!file || row.size >= c.maxSize)) return false
  if (c.name !== undefined && row.name !== c.name) return false
  if (c.nameMatch !== undefined && !matchGlob(c.nameMatch, row.name)) return false
  if (c.mediaType !== undefined && (!file || row.mediaType !== c.mediaType)) return false
  if (c.mediaTypeMatch !== undefined && (!file || !matchGlob(c.mediaTypeMatch, row.mediaType ?? ''))) return false
  if (c.text !== undefined) {
    const needle = foldName(c.text)
    if (!foldName(row.name).includes(needle) && !foldName(row.mediaType ?? '').includes(needle)) return false
  }
  return true
}

/** RFC 8620 §5.5: `NOT` matches when none of its conditions does. */
export function matchesFilter(
  filter: FileFilter | null,
  facts: NodeFacts,
  below: ReadonlyMap<FileNodeId, ReadonlySet<FileNodeId>>,
): boolean {
  if (filter === null) return true
  if (!('operator' in filter)) return matchesCondition(filter, facts, below)
  const hit = (f: FileFilter) => matchesFilter(f, facts, below)
  switch (filter.operator) {
    case 'AND':
      return filter.conditions.every(hit)
    case 'OR':
      return filter.conditions.some(hit)
    case 'NOT':
      return !filter.conditions.some(hit)
  }
}

const encoder = new TextEncoder()

/** `i;ascii-casemap` (RFC 4790 §9.2): ASCII letters fold to upper case, the octets compare. */
export function asciiCasemapKey(name: string): Uint8Array {
  const bytes = encoder.encode(name)
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] as number
    if (b >= 0x61 && b <= 0x7a) bytes[i] = b - 0x20
  }
  return bytes
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    const d = (a[i] as number) - (b[i] as number)
    if (d !== 0) return d
  }
  return a.length - b.length
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export type SortKey = FileQuery['sort'][number]

/** A matched node with the chain of names from the top level down to it, for the `tree` sort. */
export interface Sortable {
  readonly row: FileNodeRow
  readonly path: readonly FileNodeRow[]
}

function nameOrder(collation: SortKey['collation'], a: string, b: string): number {
  return collation === 'unicode'
    ? compareText(foldName(a), foldName(b))
    : compareBytes(asciiCasemapKey(a), asciiCasemapKey(b))
}

/** The draft's rule: a node without the property sorts before one with it. */
function compareProperty(key: SortKey, a: Sortable, b: Sortable): number {
  const x = a.row
  const y = b.row
  switch (key.property) {
    case 'id':
      return compareText(x.id, y.id)
    case 'name':
      return nameOrder(key.collation, x.name, y.name)
    case 'nodeType':
      return (x.type === 'file' ? 1 : 0) - (y.type === 'file' ? 1 : 0)
    case 'size': {
      if (x.type !== y.type) return x.type === 'file' ? 1 : -1
      return x.size - y.size
    }
    case 'mediaType': {
      if ((x.mediaType === null) !== (y.mediaType === null)) return x.mediaType === null ? -1 : 1
      return compareText(x.mediaType ?? '', y.mediaType ?? '')
    }
    case 'created':
      return x.created - y.created
    case 'modified':
      return x.modified - y.modified
    case 'tree': {
      const n = Math.min(a.path.length, b.path.length)
      for (let i = 0; i < n; i++) {
        const p = a.path[i] as FileNodeRow
        const q = b.path[i] as FileNodeRow
        if (p.id === q.id) continue
        return nameOrder(key.collation, p.name, q.name)
      }
      return a.path.length - b.path.length
    }
  }
}

/** Sort keys in order, then the id: a stable order for paging. */
export function compareSortable(sort: FileQuery['sort'], a: Sortable, b: Sortable): number {
  for (const key of sort) {
    const d = compareProperty(key, a, b)
    if (d !== 0) return key.ascending ? d : -d
  }
  return compareText(a.row.id, b.row.id)
}
