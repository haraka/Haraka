import type { BlobId } from 'haraka/core'
import type { FileCondition, FileFilter, FileNodeId, FileQuery, FileSortProperty } from '#files'
import { type Args, isObject } from '../args.ts'
import { MethodError } from '../errors.ts'
import { FILENODE_SORT_PROPERTIES } from './capability.ts'
import { parseUtcDate } from './props.ts'

const bad = (message: string) => new MethodError('invalidArguments', message)

const ID = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || v === '') throw bad(`${name} must be an Id`)
  return v
}
const BOOL = (v: unknown, name: string): boolean => {
  if (typeof v !== 'boolean') throw bad(`${name} must be a boolean`)
  return v
}
const STR = (v: unknown, name: string): string => {
  if (typeof v !== 'string') throw bad(`${name} must be a string`)
  return v
}
const UINT = (v: unknown, name: string): number => {
  if (!Number.isSafeInteger(v) || (v as number) < 0) throw bad(`${name} must be an UnsignedInt`)
  return v as number
}
const DATE = (v: unknown, name: string): number => {
  const ms = parseUtcDate(v)
  if (ms === null) throw bad(`${name} must be a UTCDate`)
  return ms
}

/** A condition no node satisfies: an empty condition matches everything, so its negation matches nothing. */
const NOTHING: FileFilter = { operator: 'NOT', conditions: [{}] }

type Reader = (v: unknown, name: string, resolveId: (id: string) => string) => Partial<FileCondition> | typeof NOTHING

/** One reader per FilterCondition member (D22 §3.6.1). `body` is deliberately absent: there is no content search. */
const CONDITIONS: Readonly<Record<string, Reader>> = {
  isTopLevel: (v, n) => ({ isTopLevel: BOOL(v, n) }),
  parentId: (v, n, r) => ({ parentId: r(ID(v, n)) as FileNodeId }),
  ancestorId: (v, n, r) => ({ ancestorId: r(ID(v, n)) as FileNodeId }),
  descendantId: (v, n, r) => ({ descendantId: r(ID(v, n)) as FileNodeId }),
  nodeType: (v, n) => {
    const t = STR(v, n)
    return t === 'File' ? { nodeType: 'file' } : t === 'Directory' ? { nodeType: 'directory' } : NOTHING
  },
  role: (v, n) => (STR(v, n) === 'trash' ? { role: 'trash' } : NOTHING),
  hasAnyRole: (v, n) => ({ hasAnyRole: BOOL(v, n) }),
  blobId: (v, n) => ({ blobId: ID(v, n) as BlobId }),
  isExecutable: (v, n) => ({ isExecutable: BOOL(v, n) }),
  createdBefore: (v, n) => ({ createdBefore: DATE(v, n) }),
  createdAfter: (v, n) => ({ createdAfter: DATE(v, n) }),
  modifiedBefore: (v, n) => ({ modifiedBefore: DATE(v, n) }),
  modifiedAfter: (v, n) => ({ modifiedAfter: DATE(v, n) }),
  accessedBefore: (v, n) => ({ accessedBefore: DATE(v, n) }),
  accessedAfter: (v, n) => ({ accessedAfter: DATE(v, n) }),
  minSize: (v, n) => ({ minSize: UINT(v, n) }),
  maxSize: (v, n) => ({ maxSize: UINT(v, n) }),
  name: (v, n) => ({ name: STR(v, n) }),
  nameMatch: (v, n) => ({ nameMatch: STR(v, n) }),
  mediaType: (v, n) => ({ mediaType: STR(v, n) }),
  mediaTypeMatch: (v, n) => ({ mediaTypeMatch: STR(v, n) }),
  text: (v, n) => ({ text: STR(v, n) }),
}

/** The conditions that make `/queryChanges` impossible: a move changes the membership of a whole subtree. */
const SUBTREE_CONDITIONS = ['ancestorId', 'descendantId']

function parseCondition(f: Record<string, unknown>, resolveId: (id: string) => string): FileFilter {
  const out: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(f)) {
    const read = Object.hasOwn(CONDITIONS, name) ? CONDITIONS[name] : undefined
    if (!read) throw new MethodError('unsupportedFilter', `unsupported condition ${name}`)
    const part = read(value, name, resolveId)
    if (part === NOTHING) return NOTHING
    Object.assign(out, part)
  }
  return out as FileCondition
}

export function parseFilter(filter: unknown, resolveId: (id: string) => string): FileFilter | null {
  if (filter === undefined || filter === null) return null
  if (!isObject(filter)) throw bad('filter must be an object')
  if (!('operator' in filter)) return parseCondition(filter, resolveId)
  const { operator, conditions } = filter
  if (operator !== 'AND' && operator !== 'OR' && operator !== 'NOT')
    throw new MethodError('unsupportedFilter', `unknown operator ${String(operator)}`)
  if (!Array.isArray(conditions)) throw bad('conditions must be a list')
  return {
    operator,
    conditions: conditions.map((c) => {
      if (!isObject(c)) throw bad('a filter condition must be an object')
      return parseFilter(c, resolveId) as FileFilter
    }),
  }
}

const COLLATION = { 'i;ascii-casemap': 'ascii', 'i;unicode-casemap': 'unicode' } as const

export function parseSort(sort: unknown): FileQuery['sort'] {
  if (sort === undefined || sort === null) return []
  if (!Array.isArray(sort)) throw bad('sort must be a list')
  return sort.map((c) => {
    if (!isObject(c) || typeof c.property !== 'string') throw bad('a comparator needs a property')
    if (!(FILENODE_SORT_PROPERTIES as readonly string[]).includes(c.property))
      throw new MethodError('unsupportedSort', `cannot sort by ${c.property}`)
    if (c.isAscending !== undefined && typeof c.isAscending !== 'boolean') throw bad('isAscending must be a boolean')
    if (c.collation !== undefined && c.collation !== null) {
      if (typeof c.collation !== 'string' || !Object.hasOwn(COLLATION, c.collation))
        throw new MethodError('unsupportedSort', `unknown collation ${String(c.collation)}`)
    }
    const collation = typeof c.collation === 'string' ? COLLATION[c.collation as keyof typeof COLLATION] : undefined
    return {
      property: c.property as FileSortProperty,
      ascending: c.isAscending !== false,
      ...(collation ? { collation } : {}),
    }
  })
}

export interface ParsedQuery {
  readonly query: FileQuery
  /** `/queryChanges` can follow this query (no subtree-dependent condition, `depth` or `tree` sort). */
  readonly canCalculateChanges: boolean
}

const usesSubtree = (f: FileFilter | null): boolean => {
  if (f === null) return false
  if ('operator' in f) return f.conditions.some(usesSubtree)
  return SUBTREE_CONDITIONS.some((k) => k in f)
}

export function parseQuery(args: Args, resolveId: (id: string) => string): ParsedQuery {
  const filter = parseFilter(args.filter, resolveId)
  const sort = parseSort(args.sort)
  const depth = args.depth
  if (depth !== undefined && depth !== null && (!Number.isSafeInteger(depth) || (depth as number) < 0))
    throw bad('depth must be an UnsignedInt or null')
  const query: FileQuery = { filter, sort, depth: (depth as number | undefined | null) ?? null }
  return {
    query,
    canCalculateChanges: !usesSubtree(filter) && query.depth === null && !sort.some((c) => c.property === 'tree'),
  }
}
