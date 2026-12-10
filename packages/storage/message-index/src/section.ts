import type { ByteRange, MimePart } from './mime.ts'

/** The parts numbered directly under `part` (RFC 9051 §6.4.5): a multipart's children, or a message's body parts. */
function subparts(part: MimePart, top: boolean): readonly MimePart[] {
  if (part.children.length) return part.children
  const inner = top ? part : part.message
  if (!inner) return []
  return inner.children.length ? inner.children : [inner]
}

/**
 * Resolves an IMAP section spec (`''`, `HEADER`, `TEXT`, `1.2`, `1.2.MIME`, `3.HEADER`, `3.TEXT`) to the byte range
 * it names. HEADER.FIELDS[.NOT] resolve to the header range, which the caller filters. Null for a part that does not
 * exist or a suffix the part cannot have.
 */
export function sectionRange(root: MimePart, spec: string): ByteRange | null {
  const items = spec ? spec.split('.') : []
  let part = root
  let top = true
  let i = 0
  for (; i < items.length && /^[1-9]\d*$/.test(items[i] as string); i++) {
    const next = subparts(part, top)[Number(items[i]) - 1]
    if (!next) return null
    top = false
    part = next
  }
  const suffix = items.slice(i).join('.').toUpperCase()
  const message = i === 0 ? root : part.message
  if (suffix === '') return i === 0 ? { start: root.header.start, end: root.body.end } : part.body
  if (suffix === 'MIME') return i === 0 ? null : part.header
  if (/^HEADER(\.FIELDS(\.NOT)?)?$/.test(suffix)) return message ? message.header : null
  if (suffix === 'TEXT') return message ? message.body : null
  return null
}
