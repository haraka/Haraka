import { type DisplayLocale, intlTag } from './locale.ts'

/** Building an `Intl` formatter costs far more than formatting with one, and every list row formats a date. */
const formatters = new Map<string, object>()

function cached<T extends object>(kind: string, locale: DisplayLocale, options: object, make: (tag: string) => T): T {
  const key = `${kind}|${locale}|${JSON.stringify(options)}`
  let found = formatters.get(key) as T | undefined
  if (found === undefined) {
    found = make(intlTag(locale))
    formatters.set(key, found)
  }
  return found
}

export type DateInput = Date | number | string

const toDate = (when: DateInput): Date => (when instanceof Date ? when : new Date(when))

export type DateOptions = Pick<Intl.DateTimeFormatOptions, 'timeZone' | 'hour12' | 'hourCycle'>

export function formatDateWith(locale: DisplayLocale, when: DateInput, options: Intl.DateTimeFormatOptions): string {
  return cached('date', locale, options, (tag) => new Intl.DateTimeFormat(tag, options)).format(toDate(when))
}

export const formatDate = (locale: DisplayLocale, when: DateInput, extra: DateOptions = {}): string =>
  formatDateWith(locale, when, { dateStyle: 'medium', ...extra })

export const formatTime = (locale: DisplayLocale, when: DateInput, extra: DateOptions = {}): string =>
  formatDateWith(locale, when, { timeStyle: 'short', ...extra })

export const formatDateTime = (locale: DisplayLocale, when: DateInput, extra: DateOptions = {}): string =>
  formatDateWith(locale, when, { dateStyle: 'medium', timeStyle: 'short', ...extra })

export function formatNumber(locale: DisplayLocale, value: number, options: Intl.NumberFormatOptions = {}): string {
  return cached('number', locale, options, (tag) => new Intl.NumberFormat(tag, options)).format(value)
}

/** `0.256` → `26 %` (fr-CA, non-breaking space) or `26%`. */
export const formatPercent = (locale: DisplayLocale, fraction: number, fractionDigits = 0): string =>
  formatNumber(locale, fraction, {
    style: 'percent',
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  })

export type ListKind = 'conjunction' | 'disjunction' | 'unit'

/** `a, b and c` / `a, b et c`; `unit` is for measurements (`2 h 5 min`). */
export function formatList(locale: DisplayLocale, items: readonly string[], kind: ListKind = 'conjunction'): string {
  const options: Intl.ListFormatOptions = { type: kind, style: kind === 'unit' ? 'narrow' : 'long' }
  return cached('list', locale, options, (tag) => new Intl.ListFormat(tag, options)).format(items)
}

/** `-3, 'day'` → `3 days ago` / `il y a 3 jours`; `numeric: 'auto'` gives `yesterday` for `-1`. */
export function formatRelative(
  locale: DisplayLocale,
  value: number,
  unit: Intl.RelativeTimeFormatUnit,
  numeric: Intl.RelativeTimeFormatNumeric = 'auto',
): string {
  const options = { numeric }
  return cached('relative', locale, options, (tag) => new Intl.RelativeTimeFormat(tag, options)).format(value, unit)
}

const DURATION_UNITS: readonly (readonly [Intl.NumberFormatOptions['unit'], number])[] = [
  ['day', 86_400],
  ['hour', 3600],
  ['minute', 60],
  ['second', 1],
]

/** Whole seconds as `1 d 2 h 5 min` (largest unit first, zero units left out); less than a second is `0 s`. */
export function formatDuration(locale: DisplayLocale, seconds: number): string {
  let rest = Math.max(0, Math.round(seconds))
  const parts: string[] = []
  for (const [unit, size] of DURATION_UNITS) {
    const n = Math.floor(rest / size)
    rest -= n * size
    if (n > 0) parts.push(formatNumber(locale, n, { style: 'unit', unit, unitDisplay: 'short' }))
  }
  if (parts.length === 0) return formatNumber(locale, 0, { style: 'unit', unit: 'second', unitDisplay: 'short' })
  return formatList(locale, parts, 'unit')
}

export const pluralRules = (locale: DisplayLocale): Intl.PluralRules =>
  cached('plural', locale, {}, (tag) => new Intl.PluralRules(tag))

export const collator = (locale: DisplayLocale, options: Intl.CollatorOptions = {}): Intl.Collator =>
  cached('collator', locale, options, (tag) => new Intl.Collator(tag, options))

const BYTE_UNITS: Readonly<Record<'en' | 'fr-CA', readonly string[]>> = {
  en: ['B', 'KB', 'MB', 'GB', 'TB'],
  'fr-CA': ['o', 'Ko', 'Mo', 'Go', 'To'],
}

const NO_BREAK_SPACE = '\u00a0'

/**
 * A size in binary steps of 1024 (the units are the usual `KB`/`Ko` names): whole bytes below 1 KB, one decimal below
 * ten, whole numbers above. fr-CA writes octets (`Ko`, `Mo`, `Go`) with a decimal comma and a non-breaking space.
 */
export function formatBytes(locale: DisplayLocale, bytes: number): string {
  const names = BYTE_UNITS[locale === 'fr-CA' ? 'fr-CA' : 'en']
  const space = locale === 'fr-CA' ? NO_BREAK_SPACE : ' '
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < names.length - 1) {
    value /= 1024
    unit++
  }
  const digits = unit > 0 && value < 10 ? 1 : 0
  const number = formatNumber(locale, digits === 0 ? Math.round(value) : value, {
    useGrouping: false,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })
  return `${number}${space}${names[unit]}`
}

const isSpace = (c: string) => c === ' ' || c === '\u00a0' || c === '\u202f' || c === '\u2009'

/** The index of the decimal separator in digits made of `,` and `.`: -1 when every separator groups digits, null when two decimals compete. */
function decimalIndex(locale: DisplayLocale, digits: string): number | null {
  const comma = digits.lastIndexOf(',')
  const dot = digits.lastIndexOf('.')
  const commas = digits.split(',').length - 1
  const dots = digits.split('.').length - 1
  if (comma >= 0 && dot >= 0) return comma > dot ? (commas === 1 ? comma : null) : dots === 1 ? dot : null
  const at = Math.max(comma, dot)
  if (at < 0 || commas > 1 || dots > 1) return -1
  const threeAfter = digits.length - at - 1 === 3
  return comma >= 0 && threeAfter && locale !== 'fr-CA' ? -1 : at
}

/**
 * A number a person typed. A decimal comma and a decimal point both work; spaces (also non-breaking), apostrophes and
 * a separator that repeats are digit groups. When one comma stands before exactly three digits (`1,234`) the locale
 * decides: a decimal comma in fr-CA, a group separator in en. Anything else is `NaN`.
 */
export function parseNumber(locale: DisplayLocale, text: string): number {
  let digits = ''
  let negative = false
  let signed = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string
    if (isSpace(c) || c === "'" || c === '\u2019') continue
    if ((c === '-' || c === '\u2212' || c === '+') && digits === '' && !signed) {
      negative = c !== '+'
      signed = true
    } else if ((c >= '0' && c <= '9') || c === ',' || c === '.') digits += c
    else return Number.NaN
  }
  const decimalAt = decimalIndex(locale, digits)
  if (decimalAt === null) return Number.NaN
  const groups = (decimalAt < 0 ? digits : digits.slice(0, decimalAt)).replaceAll(',', '.').split('.')
  for (let i = 0; i < groups.length && groups.length > 1; i++) {
    const size = (groups[i] as string).length
    if (i === 0 ? size < 1 || size > 3 : size !== 3) return Number.NaN
  }
  let normalized = ''
  for (let i = 0; i < digits.length; i++) {
    const c = digits[i] as string
    if (c !== ',' && c !== '.') normalized += c
    else if (i === decimalAt) normalized += '.'
  }
  if (normalized === '' || normalized === '.') return Number.NaN
  return Number(negative ? `-${normalized}` : normalized)
}

const BYTE_FACTORS = new Map<string, number>([
  ['', 1],
  ['b', 1],
  ['o', 1],
])
for (const [prefix, power] of [
  ['k', 1],
  ['m', 2],
  ['g', 3],
  ['t', 4],
] as const)
  for (const suffix of ['', 'b', 'o', 'ib', 'io']) BYTE_FACTORS.set(`${prefix}${suffix}`, 1024 ** power)

const isLetter = (c: string) => c.toLowerCase() !== c.toUpperCase()

/**
 * A size a person typed, in bytes: `500`, `1,5 Mo`, `2 GB`, `3 Gio`; `K`, `Ko`, `KB`, `KiB` and `Kio` name one unit.
 * Blank is `null`; anything unreadable is `NaN`.
 */
export function parseBytes(locale: DisplayLocale, text: string): number | null {
  const input = text.trim().toLowerCase()
  if (input === '') return null
  let end = 0
  while (end < input.length && !isLetter(input[end] as string)) end++
  const factor = BYTE_FACTORS.get(input.slice(end).trim())
  return factor === undefined ? Number.NaN : Math.round(parseNumber(locale, input.slice(0, end)) * factor)
}
