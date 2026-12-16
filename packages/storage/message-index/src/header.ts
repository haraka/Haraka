import { headerString, latin1String } from './bytes.ts'

/** One header field. `value` is unfolded (CRLFs removed) with leading whitespace of the first line stripped. */
export interface HeaderField {
  /** As written, without trailing whitespace. */
  readonly name: string
  readonly value: string
  /** Everything after the colon, folding kept (RFC 8621 raw form). */
  readonly raw: string
}

export interface ParsedHeader {
  readonly fields: readonly HeaderField[]
  /** A line that was neither a field nor a continuation. */
  readonly junk: boolean
  /** Fields were left out by the `max` of `parseHeader`. */
  readonly dropped: boolean
}

/**
 * Splits a header block into fields. Lines without a colon are skipped, as Dovecot does. Each field is decoded on its
 * own, so one field's 8-bit Latin-1 does not turn another field's UTF-8 into mojibake. The first field of each
 * lower-cased name in `keep` is always taken; `max` bounds the others.
 */
export function parseHeader(
  bytes: Uint8Array,
  max = Number.POSITIVE_INFINITY,
  keep: ReadonlySet<string> = new Set(),
): ParsedHeader {
  const text = latin1String(bytes)
  const fields: HeaderField[] = []
  const taken = new Set<string>()
  let others = 0
  let junk = false
  let dropped = false
  let name: string | null = null
  let raw = ''
  const flush = () => {
    if (name === null) return
    const lower = name.toLowerCase()
    const kept = keep.has(lower) && !taken.has(lower)
    if (kept || others < max) {
      const decoded = headerString(Buffer.from(raw, 'latin1'))
      fields.push({ name, raw: decoded, value: decoded.replace(/^[ \t]+/, '').replace(/\r?\n/g, '') })
      if (kept) taken.add(lower)
      else others++
    } else dropped = true
    name = null
  }
  for (const line of text.split(/(?<=\n)/)) {
    if (line === '\r\n' || line === '\n') break
    if (line[0] === ' ' || line[0] === '\t') {
      if (name === null) junk = true
      else raw += line
      continue
    }
    flush()
    const colon = line.indexOf(':')
    const fieldName = colon > 0 ? line.slice(0, colon).replace(/(?<![ \t])[ \t]+$/, '') : ''
    if (!fieldName || [...fieldName].some((c) => c <= ' ' || c === '\x7f')) {
      junk = true
      continue
    }
    name = fieldName
    raw = line.slice(colon + 1)
  }
  flush()
  return { fields, junk, dropped }
}

/** The raw value without its trailing line break. */
export function rawValue(field: HeaderField): string {
  return field.raw.replace(/\r?\n$/, '')
}

export function first(fields: readonly HeaderField[], name: string): HeaderField | undefined {
  const lower = name.toLowerCase()
  return fields.find((f) => f.name.toLowerCase() === lower)
}

export function last(fields: readonly HeaderField[], name: string): HeaderField | undefined {
  const lower = name.toLowerCase()
  return fields.findLast((f) => f.name.toLowerCase() === lower)
}

export function all(fields: readonly HeaderField[], name: string): HeaderField[] {
  const lower = name.toLowerCase()
  return fields.filter((f) => f.name.toLowerCase() === lower)
}
