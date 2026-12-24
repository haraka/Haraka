import { currentLocale, formatNumber, parseBytes } from 'haraka/i18n'
import type { Quota } from './directory.ts'
import { adminFormat } from './format.i18n.ts'

/** Form input checks and parsers; each returns a value or null (or a message for the problem). */

/** RFC 1035 §2.3.1 LDH labels (plus RFC 5890 A-labels), at least two labels, an alphabetic or `xn--` TLD. */
export function domainName(input: string): string | null {
  const d = input.trim().toLowerCase().replace(/\.$/, '')
  if (d.length === 0 || d.length > 253) return null
  const labels = d.split('.')
  if (labels.length < 2) return null
  if (!labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return null
  const tld = labels.at(-1) as string
  return /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(tld) ? d : null
}

/** `local@domain` with a valid domain; the domain is lower-cased, the local part kept. */
export function emailAddress(input: string): string | null {
  const s = input.trim()
  const at = s.lastIndexOf('@')
  if (at < 1 || at > 64) return null
  const local = s.slice(0, at)
  if (/[\s<>(),;:"\\[\]]/.test(local) || local.startsWith('.') || local.endsWith('.') || local.includes('..'))
    return null
  const domain = domainName(s.slice(at + 1))
  return domain === null ? null : `${local}@${domain}`
}

/** Addresses separated by commas, semicolons, spaces or new lines; duplicates dropped. */
export function addressList(input: string): { readonly ok: string[]; readonly bad: string[] } {
  const ok: string[] = []
  const bad: string[] = []
  for (const part of input.split(/[\s,;]+/)) {
    if (part === '') continue
    const a = emailAddress(part)
    if (a === null) bad.push(part)
    else if (!ok.includes(a)) ok.push(a)
  }
  return { ok, bad }
}

/** `500M`, `2 GB`, `1,5 Go`, `1.5GiB`, `1048576` → bytes (binary units). Blank → null (unlimited); unreadable → NaN. */
export function parseSize(input: string): number | null {
  const bytes = parseBytes(currentLocale(), input)
  return bytes !== null && bytes < 0 ? Number.NaN : bytes
}

const SIZE_UNITS = ['size.b', 'size.kb', 'size.mb', 'size.gb', 'size.tb'] as const

/** `512 B`, `1.5 KB`, `2 GB` (fr-CA: `512 o`, `1,5 Ko`, `2 Go`); null is unlimited. */
export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return adminFormat.t('size.unlimited')
  let v = n
  let i = 0
  while (v >= 1024 && i < SIZE_UNITS.length - 1) {
    v /= 1024
    i++
  }
  const digits = Number.isInteger(v) ? 0 : 1
  const value = formatNumber(currentLocale(), v, {
    useGrouping: false,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })
  return adminFormat.t(SIZE_UNITS[i] as (typeof SIZE_UNITS)[number], { value })
}

/** A whole number ≥ 0, or blank → null; anything else NaN. */
export function parseCount(input: string): number | null {
  const s = input.trim()
  if (s === '') return null
  return /^\d+$/.test(s) ? Number(s) : Number.NaN
}

const SECONDS: Readonly<Record<string, number>> = {
  s: 1,
  m: 60,
  min: 60,
  h: 3600,
  d: 86_400,
  j: 86_400,
  w: 604_800,
  sem: 604_800,
}

/** `90`, `15m`, `2h`, `7d`, `1w` → seconds; null when unreadable or zero. fr-CA also writes `min`, `j` and `sem`. */
export function parseDuration(input: string): number | null {
  const m = /^(\d+)\s*(min|sem|[smhdjw]?)$/i.exec(input.trim())
  if (!m) return null
  const n = Number(m[1]) * (SECONDS[(m[2] || 's').toLowerCase()] as number)
  return n > 0 ? n : null
}

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/

function ipv6(s: string): boolean {
  if (!/^[0-9a-f:.]+$/i.test(s) || !s.includes(':')) return false
  const halves = s.split('::')
  if (halves.length > 2) return false
  const groups = halves.flatMap((h) => (h === '' ? [] : h.split(':')))
  const last = groups.at(-1) ?? ''
  const v4 = last.includes('.')
  if (v4 && !IPV4.test(last)) return false
  const hex = v4 ? groups.slice(0, -1) : groups
  if (!hex.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return false
  const count = hex.length + (v4 ? 2 : 0)
  return halves.length === 2 ? count < 8 : count === 8
}

/** An IPv4/IPv6 address or CIDR range, as the ban API takes it. */
export function banTarget(input: string): string | null {
  const s = input.trim()
  const [addr = '', bits, extra] = s.split('/')
  if (extra !== undefined) return null
  const v4 = IPV4.test(addr)
  if (!v4 && !ipv6(addr)) return null
  if (bits === undefined) return s.toLowerCase()
  if (!/^\d{1,3}$/.test(bits) || Number(bits) > (v4 ? 32 : 128)) return null
  return s.toLowerCase()
}

/** Why the new password is refused, or null. s-auth's own minimum is `[web] min_password_length` (default 8). */
export function passwordProblem(password: string, confirm: string, min = 8): string | null {
  if ([...password].length < min) return adminFormat.t('password.short', { count: min })
  if (password !== confirm) return adminFormat.t('password.mismatch')
  return null
}

/** Six digits, spaces ignored (authenticator apps show `123 456`). */
export function totpCode(input: string): string | null {
  const s = input.replace(/\s+/g, '')
  return /^\d{6}$/.test(s) ? s : null
}

/** The quota fields of a form → a Quota, or a message for the field that is wrong. */
export function quotaFrom(f: Readonly<Record<string, string>>): Quota | string {
  const storage = parseSize(f.storage ?? '')
  const messages = parseCount(f.messages ?? '')
  const mailboxes = parseCount(f.mailboxes ?? '')
  if (Number.isNaN(storage)) return adminFormat.t('quota.storage')
  if (Number.isNaN(messages) || Number.isNaN(mailboxes)) return adminFormat.t('quota.counts')
  return { storage, messages, mailboxes }
}
