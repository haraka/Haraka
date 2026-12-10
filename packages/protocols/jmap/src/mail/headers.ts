import {
  decodeWords,
  type EnvelopeAddress,
  MISSING_DOMAIN,
  MISSING_MAILBOX,
  messageIds,
  parseAddresses,
  parseDate,
  SYNTAX_ERROR,
} from '@haraka/message-index'
import { MethodError } from '../errors.ts'

export type HeaderForm = 'Raw' | 'Text' | 'Addresses' | 'GroupedAddresses' | 'MessageIds' | 'Date' | 'URLs'

export interface EmailAddress {
  readonly name: string | null
  readonly email: string
}

export interface EmailAddressGroup {
  readonly name: string | null
  readonly addresses: EmailAddress[]
}

export interface HeaderProperty {
  readonly name: string
  readonly form: HeaderForm
  readonly all: boolean
}

const ADDRESS_FIELDS = [
  'from',
  'sender',
  'reply-to',
  'to',
  'cc',
  'bcc',
  'resent-from',
  'resent-sender',
  'resent-reply-to',
  'resent-to',
  'resent-cc',
  'resent-bcc',
]
const ID_FIELDS = ['message-id', 'in-reply-to', 'references', 'resent-message-id']
const DATE_FIELDS = ['date', 'resent-date']
const URL_FIELDS = ['list-help', 'list-unsubscribe', 'list-subscribe', 'list-post', 'list-owner', 'list-archive']
const TEXT_FIELDS = ['subject', 'comments', 'keywords']
/** Defined by RFC 5322 with no parsed form in RFC 8621 §4.1.2. */
const RAW_FIELDS = ['return-path', 'received']

/** RFC 8621 §4.1.2: the forms each known field may be parsed as. Unknown fields allow every form. */
export function formAllowed(name: string, form: HeaderForm): boolean {
  if (form === 'Raw') return true
  const n = name.toLowerCase()
  const known = (list: string[], forms: HeaderForm[]) => (list.includes(n) ? forms.includes(form) : null)
  return (
    known(ADDRESS_FIELDS, ['Addresses', 'GroupedAddresses']) ??
    known(ID_FIELDS, ['MessageIds']) ??
    known(DATE_FIELDS, ['Date']) ??
    known(URL_FIELDS, ['URLs']) ??
    known(TEXT_FIELDS, ['Text']) ??
    known(RAW_FIELDS, []) ??
    true
  )
}

const FORMS: readonly HeaderForm[] = ['Raw', 'Text', 'Addresses', 'GroupedAddresses', 'MessageIds', 'Date', 'URLs']

/** Parses `header:{name}[:as{Form}][:all]` (RFC 8621 §4.1.3). */
export function parseHeaderProperty(property: string): HeaderProperty {
  const parts = property.split(':')
  const name = parts[1]
  if (parts[0] !== 'header' || !name || parts.length > 4)
    throw new MethodError('invalidArguments', `bad property ${property}`)
  let rest = parts.slice(2)
  const all = rest.at(-1) === 'all'
  if (all) rest = rest.slice(0, -1)
  let form: HeaderForm = 'Raw'
  if (rest.length) {
    const f = (rest[0] as string).startsWith('as') ? ((rest[0] as string).slice(2) as HeaderForm) : null
    if (rest.length > 1 || !f || !FORMS.includes(f))
      throw new MethodError('invalidArguments', `bad property ${property}`)
    form = f
  }
  if (!formAllowed(name, form)) throw new MethodError('invalidArguments', `${name} cannot be read as ${form}`)
  return { name, form, all }
}

const unfold = (raw: string) => raw.replace(/\r?\n(?=[ \t])/g, '')

/** RFC 8621 §4.1.2.2: unfolded, leading spaces removed, encoded words decoded without control characters, NFC. */
export function asText(raw: string): string {
  return decodeText(unfold(raw).replace(/^ +/, ''))
}

const decodeText = (s: string) =>
  [...decodeWords(s)]
    .filter((ch) => ch === '\t' || (ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f))
    .join('')
    .normalize('NFC')

/** The addr-spec as written: the IMAP envelope's placeholders for a missing part (RFC 9051 §7.5.2) become nothing. */
const toAddress = (a: EnvelopeAddress): EmailAddress => {
  const mailbox = a.mailbox === MISSING_MAILBOX ? '' : (a.mailbox as string)
  return {
    // RFC 8621 §4.1.2.3: the name is unfolded and trimmed
    name: a.name === null ? null : decodeText(a.name).trim(),
    email: a.host === MISSING_DOMAIN || a.host === SYNTAX_ERROR ? mailbox : `${mailbox}@${a.host}`,
  }
}

const isEmpty = (a: EnvelopeAddress) => a.name === null && a.mailbox === MISSING_MAILBOX && a.host === MISSING_DOMAIN

export function asGroupedAddresses(raw: string): EmailAddressGroup[] {
  const out: EmailAddressGroup[] = []
  let group: EmailAddressGroup | null = null
  for (const a of parseAddresses(unfold(raw))) {
    if (a.host === null && a.mailbox !== null) {
      group = { name: decodeText(a.mailbox).trim(), addresses: [] }
      out.push(group)
    } else if (a.host === null && a.mailbox === null) group = null
    else if (isEmpty(a)) continue
    else if (group) group.addresses.push(toAddress(a))
    else {
      const last = out.at(-1)
      if (last && last.name === null) last.addresses.push(toAddress(a))
      else out.push({ name: null, addresses: [toAddress(a)] })
    }
  }
  return out
}

export function asAddresses(raw: string): EmailAddress[] {
  return asGroupedAddresses(raw).flatMap((g) => g.addresses)
}

export function asMessageIds(raw: string): string[] | null {
  const ids = messageIds(unfold(raw)).map((id) => id.slice(1, -1))
  return ids.length ? ids : null
}

const ZONES: Readonly<Record<string, number>> = {
  UT: 0,
  GMT: 0,
  Z: 0,
  EST: -300,
  EDT: -240,
  CST: -360,
  CDT: -300,
  MST: -420,
  MDT: -360,
  PST: -480,
  PDT: -420,
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')

/** RFC 8620 §1.4 UTCDate; fractional seconds only when non-zero. */
export function utcDate(ms: number): string {
  const iso = new Date(ms).toISOString()
  return iso.endsWith('.000Z') ? `${iso.slice(0, -5)}Z` : iso
}

/** RFC 3339 date-time in the given offset. */
export function offsetDate(ms: number, offsetMinutes: number): string {
  const local = new Date(ms + offsetMinutes * 60_000)
  const sign = offsetMinutes < 0 ? '-' : '+'
  const abs = Math.abs(offsetMinutes)
  const zone = offsetMinutes === 0 ? 'Z' : `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  return `${local.toISOString().slice(0, 19)}${zone}`
}

/** RFC 8621 §4.1.2.4 asDate: the RFC 5322 date with its own zone offset kept. */
export function asDate(raw: string): string | null {
  const text = unfold(raw)
    .replace(/\([^()]*\)/g, ' ')
    .trim()
  const ms = parseDate(text)
  if (ms === null) return null
  const zone = /([+-])(\d\d)(\d\d)\s*$/.exec(text)
  const named = /\b([A-Z]{1,3})\s*$/i.exec(text)
  const offset = zone
    ? (zone[1] === '-' ? -1 : 1) * (Number(zone[2]) * 60 + Number(zone[3]))
    : (ZONES[named?.[1]?.toUpperCase() ?? 'UT'] ?? 0)
  return offsetDate(ms, offset)
}

/** RFC 8621 §4.1.2.7 asURLs: the `<...>` items of an RFC 2369 list header. */
export function asURLs(raw: string): string[] | null {
  const urls = [...unfold(raw).matchAll(/<([^<>]*)>/g)].map((m) => (m[1] as string).replace(/\s/g, ''))
  return urls.length ? urls : null
}

export function parseForm(raw: string, form: HeaderForm): unknown {
  switch (form) {
    case 'Raw':
      return raw
    case 'Text':
      return asText(raw)
    case 'Addresses':
      return asAddresses(raw)
    case 'GroupedAddresses':
      return asGroupedAddresses(raw)
    case 'MessageIds':
      return asMessageIds(raw)
    case 'Date':
      return asDate(raw)
    case 'URLs':
      return asURLs(raw)
  }
}

/** The value of one `header:` property over a part's header fields (last instance unless `:all`). */
export function headerValue(
  headers: readonly { readonly name: string; readonly value: string }[],
  prop: HeaderProperty,
): unknown {
  const lower = prop.name.toLowerCase()
  const values = headers.filter((h) => h.name.toLowerCase() === lower).map((h) => parseForm(h.value, prop.form))
  if (prop.all) return values
  return values.length ? values.at(-1) : null
}
