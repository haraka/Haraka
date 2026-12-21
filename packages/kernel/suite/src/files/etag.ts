import type { FileNode } from './model.ts'

/**
 * The validator both protocols share (draft-ietf-jmap-filenode-22 §5.1): a file's blob id, so equal bytes give equal
 * tags across WebDAV `If-Match` and JMAP direct writes; a directory's `D<modseq>`. Renames, moves and time changes keep
 * a file's tag.
 */
export function fileEtag(node: Pick<FileNode, 'type' | 'blob' | 'modseq'>): string {
  return node.type === 'file' ? (node.blob as string) : `D${node.modseq}`
}

/** The header form: strong, quoted. */
export const quoteEtag = (etag: string): string => `"${etag}"`

export interface ParsedEtag {
  readonly weak: boolean
  readonly value: string
}

/** One entity-tag of an `If-Match`, `If-None-Match`, `If-Range` or WebDAV `If` header (RFC 9110 §8.8.3); null if malformed. */
export function parseEtag(text: string): ParsedEtag | null {
  const t = text.trim()
  const weak = t.startsWith('W/')
  const quoted = weak ? t.slice(2) : t
  if (quoted.length < 2 || !quoted.startsWith('"') || !quoted.endsWith('"')) return null
  const value = quoted.slice(1, -1)
  return value.includes('"') ? null : { weak, value }
}

/** `If-Match` and `If-Range` compare strongly (RFC 9110 §8.8.3.2): a weak tag never matches. */
export function strongMatch(header: string, etag: string): boolean {
  const parsed = parseEtag(header)
  return parsed !== null && !parsed.weak && parsed.value === etag
}

/**
 * An `If-Match` or `If-None-Match` list: `*`, or comma-separated entity tags. A malformed member makes the list
 * malformed (null). Splits on commas outside quotes, so a tag may contain one.
 */
export function parseEtagList(header: string): '*' | readonly ParsedEtag[] | null {
  if (header.trim() === '*') return '*'
  const tags: ParsedEtag[] = []
  let start = 0
  let quoted = false
  for (let i = 0; i <= header.length; i++) {
    const ch = header[i]
    if (ch === '"') quoted = !quoted
    if (i < header.length && (ch !== ',' || quoted)) continue
    const tag = parseEtag(header.slice(start, i))
    if (tag === null) return null
    tags.push(tag)
    start = i + 1
  }
  return tags
}
