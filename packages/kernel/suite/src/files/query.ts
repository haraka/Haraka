import type { BlobId } from 'haraka/core'
import type { FileNodeId, NodeRole, NodeType } from './model.ts'
import { foldName } from './names.ts'

/** draft-ietf-jmap-filenode-22 §3.6.1 FilterCondition with dates in ms. Every given key must match. `body` is not supported. */
export interface FileCondition {
  readonly isTopLevel?: boolean
  readonly parentId?: FileNodeId
  readonly ancestorId?: FileNodeId
  readonly descendantId?: FileNodeId
  readonly nodeType?: NodeType
  /** Directories only. */
  readonly role?: NodeRole
  readonly hasAnyRole?: boolean
  readonly blobId?: BlobId
  readonly isExecutable?: boolean
  /** Exclusive. */
  readonly createdBefore?: number
  /** Inclusive. */
  readonly createdAfter?: number
  readonly modifiedBefore?: number
  readonly modifiedAfter?: number
  readonly accessedBefore?: number
  readonly accessedAfter?: number
  /** Inclusive. */
  readonly minSize?: number
  /** Exclusive, as the draft words it. */
  readonly maxSize?: number
  readonly name?: string
  /** `*` any run, `?` one code point, case-insensitive (`matchGlob`). */
  readonly nameMatch?: string
  readonly mediaType?: string
  readonly mediaTypeMatch?: string
  /** `name` or `mediaType` contains it, case-insensitively; the draft's content half is dropped. */
  readonly text?: string
}

export type FileFilter =
  | FileCondition
  | { readonly operator: 'AND' | 'OR' | 'NOT'; readonly conditions: readonly FileFilter[] }

export type FileSortProperty = 'id' | 'name' | 'mediaType' | 'size' | 'created' | 'modified' | 'nodeType' | 'tree'

export interface FileQuery {
  readonly filter: FileFilter | null
  /** `tree` puts each directory before its descendants; `nodeType` puts directories first (draft §3.6.2). Ties end by id. */
  readonly sort: readonly {
    readonly property: FileSortProperty
    readonly ascending: boolean
    /** `name` only: `ascii` (default) is `i;ascii-casemap`, `unicode` folds with `foldName`. */
    readonly collation?: 'ascii' | 'unicode'
  }[]
  /** Draft §3.6 `depth`: top-level nodes are depth 0; null = no limit. Counted from the top level, never from a filter's node. */
  readonly depth: number | null
  /** Set by `FilesView`, never by an adapter: the subtrees the actor may see, as the nodes they start at. */
  readonly scope?: readonly FileNodeId[]
  /** Set by `FilesView`: single nodes the actor may see besides the `scope` subtrees (the ancestors of its shares). */
  readonly scopeNodes?: readonly FileNodeId[]
}

/**
 * Glob match for `nameMatch` and `mediaTypeMatch`: `*` matches any run, `?` one code point, everything else is
 * literal. Case-insensitive by name folding. Iterative with one backtrack point; no regular expression is built from
 * user text.
 */
export function matchGlob(pattern: string, text: string, fold: (s: string) => string = foldName): boolean {
  const p = [...fold(pattern)]
  const t = [...fold(text)]
  let pi = 0
  let ti = 0
  let star = -1
  let resume = 0
  while (ti < t.length) {
    if (p[pi] === '*') {
      star = pi++
      resume = ti
    } else if (p[pi] === '?' || p[pi] === t[ti]) {
      pi++
      ti++
    } else if (star >= 0) {
      pi = star + 1
      ti = ++resume
    } else return false
  }
  while (p[pi] === '*') pi++
  return pi === p.length
}
