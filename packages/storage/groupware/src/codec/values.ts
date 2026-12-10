import type { JCalValue } from '../content-line.ts'

/** RFC 5545 §3.3.11 / RFC 6350 §3.4. An unknown escape keeps its backslash, so `C:\dir` survives. */
export function unescapeText(s: string): string {
  if (!s.includes('\\')) return s
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string
    if (c !== '\\' || i === s.length - 1) {
      out += c
      continue
    }
    const n = s[++i] as string
    out += n === 'n' || n === 'N' ? '\n' : n === '\\' || n === ';' || n === ',' ? n : `\\${n}`
  }
  return out
}

export const escapeText = (s: string): string =>
  s.replace(/[\\;,\n]|\r\n?/g, (c) => (c === '\\' ? '\\\\' : c === ';' ? '\\;' : c === ',' ? '\\,' : '\\n'))

/** Splits at every `sep` not preceded by an escaping backslash; parts stay escaped. */
export function splitEscaped(s: string, sep: ';' | ','): string[] {
  const out: string[] = []
  let start = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\\') i++
    else if (c === sep) {
      out.push(s.slice(start, i))
      start = i + 1
    }
  }
  out.push(s.slice(start))
  return out
}

const D8 = /^(\d{4})(\d{2})(\d{2})$/
const DATE_EXT = /^(\d{4})-(\d{2})-(\d{2})$/
const DT = /^(\d{4})-?(\d{2})-?(\d{2})[Tt](\d{2}):?(\d{2}):?(\d{2})([Zz]?)$/

const validDate = (y: string, m: string, d: string) => {
  const mm = Number(m)
  const dd = Number(d)
  return mm >= 1 && mm <= 12 && dd >= 1 && dd <= new Date(Date.UTC(Number(y), mm, 0)).getUTCDate()
}
const validTime = (h: string, mi: string, s: string) => Number(h) < 24 && Number(mi) < 60 && Number(s) <= 60

/** RFC 5545 DATE (`YYYYMMDD`; the extended form is tolerated) → jCal `YYYY-MM-DD`; null when invalid. */
export function parseDate(raw: string): string | null {
  const m = D8.exec(raw) ?? DATE_EXT.exec(raw)
  if (!m) return null
  const [, y, mo, d] = m as unknown as [string, string, string, string]
  return validDate(y, mo, d) ? `${y}-${mo}-${d}` : null
}

/** RFC 5545 DATE-TIME → jCal `YYYY-MM-DDThh:mm:ss[Z]`; null when invalid. */
export function parseDateTime(raw: string): string | null {
  const m = DT.exec(raw)
  if (!m) return null
  const [, y, mo, d, h, mi, s, z] = m as unknown as [string, string, string, string, string, string, string, string]
  if (!validDate(y, mo, d) || !validTime(h, mi, s)) return null
  return `${y}-${mo}-${d}T${h}:${mi}:${s}${z ? 'Z' : ''}`
}

export const formatDate = (v: string): string => v.replaceAll('-', '')
export const formatDateTime = (v: string): string => v.replaceAll('-', '').replaceAll(':', '')

const DURATION = /^[+-]?P(?:\d+W|(?=\d|T\d)(?:\d+D)?(?:T(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+S)?)?)$/

/** RFC 5545 §3.3.6; upper-cased. Null when invalid. */
export function parseDuration(raw: string): string | null {
  const v = raw.toUpperCase()
  return DURATION.test(v) ? v : null
}

/** `+hhmm[ss]` → `+hh:mm[:ss]`; the extended form is tolerated. */
export function parseUtcOffset(raw: string): string | null {
  const m = /^([+-])(\d{2}):?(\d{2})(?::?(\d{2}))?$/.exec(raw)
  if (!m) return null
  return `${m[1]}${m[2]}:${m[3]}${m[4] ? `:${m[4]}` : ''}`
}
export const formatUtcOffset = (v: string): string => v.replaceAll(':', '')

export function parsePeriod(raw: string): [string, string] | null {
  const [a, b, extra] = raw.split('/')
  if (a === undefined || b === undefined || extra !== undefined) return null
  const start = parseDateTime(a)
  const end = parseDateTime(b) ?? parseDuration(b)
  return start && end ? [start, end] : null
}
export const formatPeriod = (v: readonly JCalValue[]): string =>
  `${formatDateTime(String(v[0]))}/${/^[+-]?P/.test(String(v[1])) ? String(v[1]) : formatDateTime(String(v[1]))}`

const RECUR_NUMERIC = new Set([
  'count',
  'interval',
  'bysecond',
  'byminute',
  'byhour',
  'bymonthday',
  'byyearday',
  'byweekno',
  'bysetpos',
])
const RECUR_LIST = new Set(['byday', 'bymonth', ...RECUR_NUMERIC])
const BYDAY = /^[+-]?\d{0,2}(?:MO|TU|WE|TH|FR|SA|SU)$/i

/**
 * RFC 5545 §3.3.10 → the jCal recur object (RFC 7265 §3.6.10): lower-case keys, numbers for numeric parts, arrays only
 * for several values. BYMONTH stays numeric unless an RFC 7529 leap month (`3L`) makes it a string.
 */
export function parseRecur(raw: string): Record<string, JCalValue> | null {
  const out: Record<string, JCalValue> = {}
  for (const part of raw.split(';')) {
    if (part === '') continue
    const eq = part.indexOf('=')
    if (eq <= 0) return null
    const key = part.slice(0, eq).toLowerCase()
    const val = part.slice(eq + 1)
    if (key in out) return null
    if (key === 'until') {
      const u = parseDateTime(val) ?? parseDate(val)
      if (!u) return null
      out.until = u
    } else if (RECUR_LIST.has(key)) {
      const items: JCalValue[] = []
      for (const item of val.split(',')) {
        if (key === 'byday') {
          if (!BYDAY.test(item)) return null
          items.push(item.toUpperCase())
        } else if (key === 'bymonth' && /^\d{1,2}L$/i.test(item)) items.push(item.toUpperCase())
        else {
          if (!/^[+-]?\d+$/.test(item)) return null
          items.push(Number(item))
        }
      }
      if ((key === 'count' || key === 'interval') && items.length !== 1) return null
      out[key] = items.length === 1 ? (items[0] as JCalValue) : items
    } else out[key] = key === 'freq' || key === 'wkst' ? val.toUpperCase() : val
  }
  return typeof out.freq === 'string' ? out : null
}

const listOf = (v: JCalValue): readonly JCalValue[] => (Array.isArray(v) ? v : [v as JCalValue])

export function formatRecur(v: { readonly [part: string]: JCalValue }): string {
  const keys = Object.keys(v).sort((a, b) => (a === 'freq' ? -1 : b === 'freq' ? 1 : 0))
  return keys
    .map((k) => {
      const val = v[k] as JCalValue
      const text =
        k === 'until'
          ? String(val).includes('T')
            ? formatDateTime(String(val))
            : formatDate(String(val))
          : listOf(val).map(String).join(',')
      return `${k.toUpperCase()}=${text}`
    })
    .join(';')
}

export function parseBoolean(raw: string): boolean | null {
  const v = raw.toUpperCase()
  return v === 'TRUE' ? true : v === 'FALSE' ? false : null
}

export function parseInteger(raw: string): number | null {
  return /^[+-]?\d+$/.test(raw.trim()) ? Number(raw.trim()) : null
}

export function parseFloatValue(raw: string): number | null {
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw.trim()) ? Number(raw.trim()) : null
}

/** No exponent: RFC 5545 §3.3.7 and RFC 6350 §4.6 FLOAT have none. */
export const formatFloat = (n: number): string => {
  const s = String(n)
  return s.includes('e') ? n.toFixed(20).replace(/\.?0+$/, '') : s
}

export const formatInteger = (n: number): string => String(Math.trunc(n))
