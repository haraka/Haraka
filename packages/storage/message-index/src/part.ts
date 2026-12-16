import { first, type HeaderField } from './header.ts'
import type { MimePart } from './mime.ts'
import { parseStructured, stripComments } from './params.ts'
import type { Node } from './parser.ts'

function record(params: readonly (readonly [string, string])[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of params) {
    const key = name.toLowerCase()
    if (!(key in out)) out[key] = value
  }
  return out
}

export function fieldValue(fields: readonly HeaderField[], name: string): string | null {
  return first(fields, name)?.value ?? null
}

/** Content-Language as a list of tags, comments removed (RFC 3282). */
export function languages(fields: readonly HeaderField[]): string[] | null {
  const value = fieldValue(fields, 'content-language')
  if (value === null) return null
  const tags = stripComments(value)
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
  return tags.length ? tags : null
}

export function dispositionOf(fields: readonly HeaderField[]) {
  const value = fieldValue(fields, 'content-disposition')
  if (value === null) return null
  const parsed = parseStructured(value, false)
  return parsed.type ? parsed : null
}

/** Freezes a parser node into the `MimePart`. */
export function toMimePart(node: Node): MimePart {
  const [type, subtype] = node.mediaType.split('/') as [string, string]
  const disposition = dispositionOf(node.mimeFields)
  const textual = type === 'text' || node.mediaType === 'message/rfc822' || node.mediaType === 'message/global'
  return {
    section: node.section,
    header: { start: node.header.start, end: node.header.end },
    body: { start: node.body.start, end: node.body.end },
    contentType: { type, subtype, params: record(node.contentType?.params ?? []) },
    transferEncoding: node.encoding,
    disposition: disposition && { type: disposition.type.toLowerCase(), params: record(disposition.params) },
    id: fieldValue(node.mimeFields, 'content-id'),
    description: fieldValue(node.mimeFields, 'content-description'),
    language: languages(node.mimeFields),
    location: fieldValue(node.mimeFields, 'content-location'),
    md5: fieldValue(node.mimeFields, 'content-md5'),
    size: node.body.end - node.body.start,
    lines: textual ? node.lines : null,
    children: node.children.map(toMimePart),
    message: node.message && toMimePart(node.message),
    problems: [...node.problems],
    ...(node.headersTruncated && { headersTruncated: true as const }),
  }
}
