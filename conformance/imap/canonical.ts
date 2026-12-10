import { type Token, Tokenizer } from './tokens.ts'

/**
 * A canonical form of one response line for comparing an RFC example with our encoding of it. Equal forms differ
 * only where RFC 9051 allows a choice: atom, quoted string or literal for the same string; the case of keywords; and
 * trailing NILs, which BODYSTRUCTURE extension data may omit (RFC 9051 §7.5.2); the zone of a date-time (the same
 * instant); and ESEARCH ADDTO/REMOVEFROM pairs split over repeated items (RFC 5267 §4.3). Status text is compared
 * exactly.
 */
export function canonical(input: Uint8Array | string): unknown {
  const bytes = typeof input === 'string' ? Buffer.from(input) : input
  const t = new Tokenizer(bytes)
  const tag = t.word()
  t.sp()
  if (tag === '+') return ['+', Buffer.from(t.rest()).toString().trim()]
  const status = t.word().toUpperCase()
  if (tag !== '*' || ['OK', 'NO', 'BAD', 'PREAUTH', 'BYE'].includes(status)) {
    t.sp()
    let code: unknown = null
    if (t.peek() === 0x5b) {
      const start = t.pos
      let depth = 0
      for (; t.pos < bytes.length; t.pos++) {
        const c = t.peek()
        if (c === 0x28 || c === 0x5b) depth++
        else if ((c === 0x29 || c === 0x5d) && --depth === 0) break
      }
      t.pos++
      code = new Tokenizer(bytes.subarray(start + 1, t.pos - 1)).all().map(norm)
      t.sp()
    }
    return [tag, status, code, Buffer.from(t.rest()).toString().trim()]
  }
  t.sp()
  const tokens = t.all().map(norm)
  return [tag, status, ...(status === 'ESEARCH' ? mergeContext(tokens) : tokens)]
}

function mergeContext(tokens: unknown[]): unknown[] {
  const out: unknown[] = []
  const merged = new Map<unknown, unknown[]>()
  for (let i = 0; i < tokens.length; i++) {
    const k = tokens[i]
    if ((k === 'ADDTO' || k === 'REMOVEFROM') && Array.isArray(tokens[i + 1])) {
      const pairs = merged.get(k)
      if (pairs) pairs.push(...(tokens[++i] as unknown[]))
      else {
        const list = [...(tokens[++i] as unknown[])]
        merged.set(k, list)
        out.push(k, list)
      }
    } else {
      out.push(k)
    }
  }
  return out
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const DATE_TIME = /^ ?(\d{1,2})-([A-Z]{3})-(\d{4}) (\d\d):(\d\d):(\d\d) ([+-])(\d\d)(\d\d)$/

function instant(s: string): string {
  const m = DATE_TIME.exec(s)
  if (!m || !MONTHS.includes(m[2] as string)) return s
  const zone = (m[7] === '-' ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9]))
  const ms = Date.UTC(
    Number(m[3]),
    MONTHS.indexOf(m[2] as string),
    Number(m[1]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
  )
  return `@${ms - zone * 60_000}`
}

function norm(t: Token): unknown {
  if (t.t === 'nil') return null
  if (t.t === 'atom') return t.v.toUpperCase()
  if (t.t === 'string') return instant(Buffer.from(t.v).toString('latin1').toUpperCase())
  const items = t.items.map(norm)
  while (items.length && items[items.length - 1] === null) items.pop()
  return items
}
