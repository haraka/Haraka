import { currentLocale, formatBytes } from 'haraka/i18n'
import { displayAddress } from 'haraka/idna/display'
import type { EmailAddress } from './jmap/types.ts'

export interface DateFormatOptions {
  readonly now?: Date
  /** A BCP 47 tag; default the app's language (`localeTag`). */
  readonly locale?: string
  readonly timeZone?: string
}

/**
 * The tag dates, numbers and relative times are formatted with. The app's French is `fr-CA`. English follows the
 * browser's own English (an en-GB browser reads 24 Dec, an en-US one Dec 24), `en` when it has none, so choosing English
 * in a French browser gives English dates.
 */
export function localeTag(locale?: string): string {
  if (locale !== undefined) return locale
  if (currentLocale() === 'fr-CA') return 'fr-CA'
  return globalThis.navigator?.languages?.find((l) => l === 'en' || l.startsWith('en-')) ?? 'en'
}

export interface WeekInfo {
  readonly firstDay: number
  readonly weekend: readonly number[]
}

/**
 * The week of a locale (ISO days, 7 = Sunday). fr-CA starts on Sunday; where the browser has no `weekInfo` (Firefox)
 * the week is Monday-first with a Saturday–Sunday weekend, except fr-CA's own.
 */
export function localeWeek(tag: string): WeekInfo {
  const locale = new Intl.Locale(tag) as Intl.Locale & { getWeekInfo?: () => WeekInfo; weekInfo?: WeekInfo }
  return weekOrDefault(tag, locale.getWeekInfo?.() ?? locale.weekInfo)
}

/** What the browser knows of a week, else the default of {@link localeWeek}. */
export function weekOrDefault(tag: string, known: WeekInfo | undefined): WeekInfo {
  return known ?? { firstDay: tag.startsWith('fr') ? 7 : 1, weekend: [6, 7] }
}

const formats = new Map<string, Intl.DateTimeFormat>()

function dateFormat(locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale} ${JSON.stringify(options)}`
  let f = formats.get(key)
  if (f === undefined) {
    f = new Intl.DateTimeFormat(locale, options)
    formats.set(key, f)
  }
  return f
}

/**
 * The formatter for `options` in the app's language, one per language and options: building one costs far more than
 * formatting with it, and every list row formats a date. Call it where the text is made, never once at module load, so a
 * change of language applies.
 */
export const dateFormatter = (options: Intl.DateTimeFormatOptions, locale?: string): Intl.DateTimeFormat =>
  dateFormat(localeTag(locale), options)

/** Message-list dates, Fastmail style: a time today, day and month this year, a full date before. */
export function listDate(iso: string, opts: DateFormatOptions = {}): string {
  const date = new Date(iso)
  const now = opts.now ?? new Date()
  const base = { timeZone: opts.timeZone }
  const day = dateFormat('en-CA', { ...base, dateStyle: 'short' })
  if (day.format(date) === day.format(now))
    return dateFormatter({ ...base, hour: 'numeric', minute: '2-digit' }, opts.locale).format(date)
  const year = dateFormat('en', { ...base, year: 'numeric' })
  if (year.format(date) === year.format(now))
    return dateFormatter({ ...base, month: 'short', day: 'numeric' }, opts.locale).format(date)
  return dateFormatter({ ...base, dateStyle: 'medium' }, opts.locale).format(date)
}

/** The reader's full date line. */
export function fullDate(iso: string, opts: DateFormatOptions = {}): string {
  const tag = localeTag(opts.locale)
  // `timeStyle: 'short'` pads the hour of a 24-hour language (`09 h 05`); fr-CA writes `9 h 05` (OQLF)
  const when: Intl.DateTimeFormatOptions = tag.startsWith('fr')
    ? { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' }
    : { dateStyle: 'full', timeStyle: 'short' }
  return dateFormatter({ timeZone: opts.timeZone, ...when }, tag).format(new Date(iso))
}

const AGES: readonly (readonly [Intl.RelativeTimeFormatUnit, number])[] = [
  ['year', 365 * 86_400_000],
  ['month', 30 * 86_400_000],
  ['week', 7 * 86_400_000],
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
]

/** How long ago, in the largest whole unit ("3 days ago", "yesterday"); under a minute is "now". */
export function relativeAge(iso: string, opts: DateFormatOptions = {}): string {
  const ms = (opts.now ?? new Date()).getTime() - new Date(iso).getTime()
  const rtf = new Intl.RelativeTimeFormat(localeTag(opts.locale), { numeric: 'auto' })
  for (const [unit, size] of AGES) if (Math.abs(ms) >= size) return rtf.format(-Math.trunc(ms / size), unit)
  return rtf.format(0, 'second')
}

/** English: `1.5 KB`; fr-CA: `1,5 Ko` with a no-break space (octets). */
export function formatSize(bytes: number, locale = currentLocale()): string {
  if (locale === 'fr-CA') return formatBytes(locale, bytes)
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let v = bytes / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`
}

export function displayName(a: EmailAddress): string {
  return a.name?.trim() || displayAddress(a.email)
}

export function addressList(list: readonly EmailAddress[] | null | undefined): string {
  return (list ?? []).map(displayName).join(', ')
}

export function initials(a: EmailAddress): string {
  const words = displayName(a)
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
  const first = words[0]?.[0] ?? '?'
  const last = words.length > 1 ? (words.at(-1) as string)[0] : ''
  return (first + last).toUpperCase()
}

/** A stable hue (0–359) per address, for avatars. */
export function hue(email: string): number {
  let h = 0
  for (const c of email.toLowerCase()) h = (h * 31 + (c.codePointAt(0) as number)) % 360
  return h
}

export type TextSegment = { readonly text: string } | { readonly url: string; readonly text: string }

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"']+|(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/gi

/** `decodeURIComponent` for text from a message or a link: malformed percent-encoding stays as it is, never throws. */
export function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/** What a typed link address points to: `www.` and a bare address get their scheme; only http(s) and mailto links are allowed. */
export function linkTarget(typed: string): string | null {
  const raw = typed.trim()
  if (/^(?:https?:|mailto:)/i.test(raw)) return raw
  if (/^www\./i.test(raw)) return `https://${raw}`
  return /^[^\s@/:]+@[^\s@/:]+$/.test(raw) ? `mailto:${raw}` : null
}

/** Splits plain text into text and link segments; trailing punctuation stays outside a link. */
export function linkify(text: string): TextSegment[] {
  const out: TextSegment[] = []
  let last = 0
  for (const m of text.matchAll(URL_RE)) {
    let raw = m[0]
    const trail = /(?<![.,;:!?)\]}])[.,;:!?)\]}]+$/.exec(raw)
    if (trail !== null && !(trail[0].startsWith(')') && raw.includes('('))) raw = raw.slice(0, -trail[0].length)
    const start = m.index
    if (start > last) out.push({ text: text.slice(last, start) })
    out.push({ url: linkTarget(raw) ?? raw, text: raw })
    last = start + raw.length
  }
  if (last < text.length) out.push({ text: text.slice(last) })
  return out
}

export interface QuoteBlock {
  readonly level: number
  readonly text: string
}

/** Groups `>`-quoted lines (RFC 3676 §4.5) into blocks by depth, so the reader can fold quotes. */
export function quoteBlocks(text: string): QuoteBlock[] {
  const blocks: { level: number; lines: string[] }[] = []
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const m = /^((?:>[ \t]?)*)([\s\S]*)$/.exec(line) as RegExpExecArray
    const level = ((m[1] as string).match(/>/g) ?? []).length
    const last = blocks.at(-1)
    if (last?.level === level) last.lines.push(m[2] as string)
    else blocks.push({ level, lines: [m[2] as string] })
  }
  return blocks.map((b) => ({ level: b.level, text: b.lines.join('\n') }))
}

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

const HIDDEN = new Set(['script', 'style', 'head'])
const BREAK_OPEN = /^(?:br|p|div|tr|h[1-6]|blockquote|ul|ol)$/
const BREAK_CLOSE = /^(?:p|div|tr|h[1-6]|li|blockquote)$/

/** What a tag becomes in text. */
function tagText(name: string, closing: boolean): string {
  if (closing) return BREAK_CLOSE.test(name) ? '\n' : ''
  if (name === 'li') return '• '
  return BREAK_OPEN.test(name) ? '\n' : ''
}

/**
 * A plain-text rendering of HTML for quoting and previews; not a sanitiser. One forward scan, so unclosed tags in a
 * hostile message cost linear time.
 */
export function htmlToText(html: string): string {
  // ASCII only, so offsets in `lower` are offsets in `html`
  const lower = html.replace(/[A-Z]+/g, (s) => s.toLowerCase())
  let out = ''
  let i = 0
  while (i < html.length) {
    const lt = html.indexOf('<', i)
    const gt = lt < 0 ? -1 : html.indexOf('>', lt + 1)
    if (gt < 0) break
    out += html.slice(i, lt)
    const closing = html[lt + 1] === '/'
    const name = /^[a-z][a-z0-9]*/.exec(lower.slice(lt + (closing ? 2 : 1), Math.min(gt, lt + 16)))?.[0] ?? ''
    i = gt + 1
    if (!closing && HIDDEN.has(name)) {
      const end = lower.indexOf(`</${name}>`, i)
      if (end >= 0) i = end + name.length + 3
      continue
    }
    out += tagText(name, closing)
  }
  out += html.slice(i)
  return out
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, e: string) => {
      if (e[0] === '#') {
        const code = e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1))
        return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole
      }
      return ENTITIES[e.toLowerCase()] ?? whole
    })
    .replace(/(?<![ \t])[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export interface Highlighted {
  readonly text: string
  readonly mark: boolean
}

const SNIPPET_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'",
  apos: "'",
}

/**
 * A SearchSnippet (RFC 8621 §5) is HTML-escaped text with `<mark>` around matches. Read it as text segments so it can
 * be shown without inserting server HTML; any other markup stays literal text.
 */
export function snippetSegments(snippet: string): Highlighted[] {
  const out: Highlighted[] = []
  let mark = false
  for (const piece of snippet.split(/(<\/?mark>)/i)) {
    if (/^<mark>$/i.test(piece)) mark = true
    else if (/^<\/mark>$/i.test(piece)) mark = false
    else if (piece !== '')
      out.push({
        text: piece.replace(/&(amp|lt|gt|quot|#39|apos);/g, (_, e: string) => SNIPPET_ENTITIES[e] as string),
        mark,
      })
  }
  return out
}
