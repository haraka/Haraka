import type { MailboxName } from '../ast.ts'
import type { Ctx } from './context.ts'
import { decodeMutf7 } from './mutf7.ts'
import { Fail, isUtf8, latin1, type Reader, text } from './reader.ts'

const SYSTEM_FLAGS = new Map(
  ['\\Answered', '\\Flagged', '\\Deleted', '\\Seen', '\\Draft', '\\Recent'].map((f) => [f.toUpperCase(), f]),
)

/** flag = "\" atom / atom; system flags in their RFC spelling (flags are case-insensitive). */
export function flag(r: Reader): string {
  const system = r.maybe('\\')
  const atom = r.atom()
  if (!system) return atom
  return SYSTEM_FLAGS.get(`\\${atom.toUpperCase()}`) ?? `\\${atom}`
}

/** flag-keyword = atom (RFC 9051 search-key KEYWORD). */
export function keyword(r: Reader): string {
  if (r.peek() === 0x5c) throw new Fail('Expected a keyword')
  return r.atom()
}

const STORABLE = new Set(['\\Answered', '\\Flagged', '\\Deleted', '\\Seen', '\\Draft'])

/** A flag a client may set (STORE, APPEND): a keyword or one of the five system flags; `\Recent` is server-only. */
export function storeFlag(r: Reader): string {
  const f = flag(r)
  if (f.startsWith('\\') && !STORABLE.has(f)) throw new Fail(`Invalid system flag ${f}`)
  return f
}

export function storeFlagList(r: Reader): string[] {
  return r.list(() => storeFlag(r), true)
}

function decodeName(raw: Uint8Array, ctx: Ctx): string {
  if (raw.length === 5 && latin1(raw).toUpperCase() === 'INBOX') return 'INBOX'
  if (ctx.state.utf8Accept) {
    if (!isUtf8(raw)) throw new Fail('Mailbox name is not valid UTF-8')
    return text(raw)
  }
  const name = decodeMutf7(latin1(raw))
  if (name === null) throw new Fail('Mailbox name is not valid modified UTF-7')
  return name
}

/** mailbox = "INBOX" / astring; mUTF-7 decoded, or UTF-8 once UTF8=ACCEPT or IMAP4rev2 is enabled. */
export function mailbox(r: Reader, ctx: Ctx): MailboxName {
  const raw = r.astringBytes()
  return { name: decodeName(raw, ctx), raw }
}

/**
 * list-mailbox: like `mailbox`, with `%` and `*` wildcards. A pattern that is not valid modified UTF-7 is kept as its
 * octets: it matches no valid name, so LIST answers with nothing, as Dovecot does.
 */
export function listMailbox(r: Reader, ctx: Ctx): MailboxName {
  const raw = r.listMailboxBytes()
  try {
    return { name: decodeName(raw, ctx), raw }
  } catch {
    return { name: latin1(raw), raw }
  }
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']

const pad = (n: number, w = 2) => String(n).padStart(w, '0')

function ymd(day: number, monthName: string, year: number): string {
  const month = MONTHS.indexOf(monthName.toUpperCase())
  const d = new Date(Date.UTC(year, month, day))
  if (month < 0 || d.getUTCDate() !== day || d.getUTCMonth() !== month) throw new Fail('Invalid date')
  return `${pad(year, 4)}-${pad(month + 1)}-${pad(day)}`
}

/**
 * A day as `6`, `06` or ` 6` (also in DATE_TIME below): RFC 9051 `date-day` is `1*2DIGIT` and `date-day-fixed` is
 * `SP DIGIT` / `2DIGIT`; clients send either form in either place.
 */
const DATE = /^(\d\d| \d|\d)-([A-Za-z]{3})-(\d{4})$/

/** date = date-text / DQUOTE date-text DQUOTE, as `YYYY-MM-DD`. */
export function date(r: Reader): string {
  const quoted = r.peek() === 0x22
  const raw = quoted ? latin1(r.stringBytes()) : r.atom()
  const m = DATE.exec(raw)
  if (!m) throw new Fail('Invalid date')
  return ymd(Number(m[1]), m[2] as string, Number(m[3]))
}

const DATE_TIME = /^(\d\d| \d|\d)-([A-Za-z]{3})-(\d{4}) (\d\d):(\d\d):(\d\d) ([+-])(\d\d)(\d\d)$/

/** date-time (APPEND; the caller saw its DQUOTE), as ISO 8601 with the sender's offset: `2007-07-17T02:44:25-07:00`. */
export function dateTime(r: Reader): string {
  const m = DATE_TIME.exec(latin1(r.stringBytes()))
  if (!m) throw new Fail('Invalid date-time')
  const [h, min, s, zh, zm] = [m[4], m[5], m[6], m[8], m[9]].map(Number) as [number, number, number, number, number]
  if (h > 23 || min > 59 || s > 60 || zm > 59) throw new Fail('Invalid date-time')
  return `${ymd(Number(m[1]), m[2] as string, Number(m[3]))}T${pad(h)}:${pad(min)}:${pad(s)}${m[7]}${pad(zh)}:${pad(zm)}`
}

/** charset = atom / quoted (RFC 9051), upper-cased. */
export function charset(r: Reader): string {
  return (r.peek() === 0x22 ? latin1(r.stringBytes()) : r.atom()).toUpperCase()
}
