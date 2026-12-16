/**
 * RFC 5965 Abuse Reporting Format: a `multipart/report; report-type=feedback-report` with a human-readable part, a
 * `message/feedback-report` part of fields, and the reported message (`message/rfc822`) or its header
 * (`text/rfc822-headers`). Written from the RFC; the feedback types are RFC 5965 §7.3 plus RFC 6591 `auth-failure`.
 */

export interface ArfReport {
  /** Lower-cased: `abuse`, `fraud`, `virus`, `other`, `not-spam`, `auth-failure`, or a newer type. */
  readonly feedbackType: string
  readonly userAgent: string | null
  readonly arrivalDate: string | null
  readonly reportingMta: string | null
  readonly sourceIp: string | null
  readonly originalMailFrom: string | null
  /**
   * Who complained: `Original-Rcpt-To` and `Removal-Recipient` fields, else the reported message's `To` when it names
   * one address. Empty when the reporter redacted them (some do).
   */
  readonly recipients: readonly string[]
  /** The reported message's `Message-ID`, without angle brackets. */
  readonly messageId: string | null
  /** The transaction id in this server's `Received` field of the reported message (`by <me> (Haraka) ... id <txn>`). */
  readonly txn: string | null
  /** The URIs of the reported message's `List-Unsubscribe` fields (RFC 2369), without angle brackets. */
  readonly unsubscribe: readonly string[]
  /** The reported message's topmost `Return-Path` (its envelope sender), when it holds an address. */
  readonly returnPath: string | null
}

/** Nesting followed to find the report: a report forwarded inside another message is found too. */
const MAX_DEPTH = 4
const MAX_PARTS = 50

interface Part {
  readonly headers: ReadonlyMap<string, readonly string[]>
  readonly body: string
}

const first = (p: Part, name: string) => p.headers.get(name)?.[0] ?? null

/**
 * Header lines read per part. A report has a few dozen fields and a reported header a few hundred; the rest of a
 * stranger's 1 MiB is not worth the work.
 */
export const MAX_HEADER_FIELDS = 1000

/** RFC 5322 §2.2.3 unfolding; field names lower-cased; the header ends at the first empty line. */
export function parsePart(text: string): Part {
  const end = /\r?\n\r?\n/.exec(text)
  const head = end === null ? text : text.slice(0, end.index)
  const body = end === null ? '' : text.slice(end.index + end[0].length)
  const headers = new Map<string, string[]>()
  const lines = head.replace(/\r?\n(?=[ \t])/g, '').split(/\r?\n/, MAX_HEADER_FIELDS)
  for (const line of lines) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    const seen = headers.get(name)
    if (seen) seen.push(value)
    else headers.set(name, [value])
  }
  return { headers, body }
}

/**
 * `s` without its quoted strings and, with `comments`, its RFC 5322 comments; `sep` splits the rest. A hand scanner:
 * the text is a stranger's, and the regex forms of these rules backtrack polynomially.
 */
function scan(s: string, sep: string, comments: boolean): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  let depth = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string
    if (c === '\\' && (quoted || depth > 0)) {
      if (quoted) cur += s[i + 1] ?? ''
      i++
    } else if (quoted) {
      if (c === '"') quoted = false
      else cur += c
    } else if (depth > 0) {
      if (c === '(') depth++
      else if (c === ')') depth--
    } else if (c === '"') quoted = true
    else if (c === '(' && comments) depth++
    else if (c === sep) {
      out.push(cur)
      cur = ''
    } else cur += c
  }
  out.push(cur)
  return out
}

/** `type/subtype` lower-cased and the parameters (names lower-cased, quotes removed). */
function contentType(p: Part): { type: string; params: Map<string, string> } {
  const [type = '', ...rest] = scan(first(p, 'content-type') ?? 'text/plain', ';', false)
  const params = new Map<string, string>()
  for (const param of rest) {
    const eq = param.indexOf('=')
    if (eq > 0) params.set(param.slice(0, eq).trim().toLowerCase(), param.slice(eq + 1).trim())
  }
  return { type: type.trim().toLowerCase(), params }
}

const decodeQp = (s: string) =>
  Buffer.from(
    s
      .replace(/=\r?\n/g, '')
      .replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(Number.parseInt(h, 16))),
    'latin1',
  ).toString('utf8')

function decoded(p: Part): string {
  const cte = (first(p, 'content-transfer-encoding') ?? '').toLowerCase()
  if (cte === 'base64') return Buffer.from(p.body.replace(/\s+/g, ''), 'base64').toString('utf8')
  if (cte === 'quoted-printable') return decodeQp(p.body)
  return p.body
}

function children(p: Part, boundary: string): Part[] {
  const delimiter = `--${boundary}`
  const out: Part[] = []
  const sections = p.body.split(new RegExp(`\\r?\\n?${delimiter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  // sections[0] is the preamble; a section starting with `--` is the close delimiter's epilogue
  for (const s of sections.slice(1, MAX_PARTS + 1)) {
    if (s.startsWith('--')) break
    out.push(parsePart(s.replace(/^[ \t]*\r?\n/, '')))
  }
  return out
}

/** The `multipart/report; report-type=feedback-report` part in `p`, looking through multiparts and attached messages. */
function findReport(p: Part, depth: number): Part[] | null {
  if (depth > MAX_DEPTH) return null
  const ct = contentType(p)
  const boundary = ct.params.get('boundary')
  if (ct.type.startsWith('multipart/') && boundary !== undefined) {
    const parts = children(p, boundary)
    if (ct.type === 'multipart/report' && ct.params.get('report-type')?.toLowerCase() === 'feedback-report')
      return parts
    for (const c of parts) {
      const found = findReport(c, depth + 1)
      if (found) return found
    }
    return null
  }
  if (ct.type === 'message/rfc822') return findReport(parsePart(decoded(p)), depth + 1)
  return null
}

const NOT_IN_ADDRESS = /[\s<>,;:"()]/

/** `a@b` with something on both sides of one `@`, else null. */
function bareAddress(s: string): string | null {
  const at = s.indexOf('@')
  return at > 0 && at < s.length - 1 && s.indexOf('@', at + 1) === -1 && !NOT_IN_ADDRESS.test(s) ? s : null
}

/** The address of one mailbox: the part in angle brackets, else the whole. */
function mailbox(s: string): string | null {
  const open = s.indexOf('<')
  const close = s.indexOf('>', open)
  return bareAddress((open === -1 ? s : close === -1 ? '' : s.slice(open + 1, close)).trim())
}

/** An addr-spec from `<a@b>`, `rfc822; a@b` or a bare `a@b`; null without one. */
export function addrSpec(value: string): string | null {
  const v = value.trim()
  return mailbox(v.toLowerCase().startsWith('rfc822') ? v.slice(v.indexOf(';') + 1) : v)
}

/** The one address a `To` field names; null for none, several, or a group. */
function onlyAddress(field: string | null): string | null {
  if (field === null) return null
  const found = new Set<string>()
  for (const part of scan(field, ',', true)) {
    const a = mailbox(part)
    if (a !== null) found.add(a.toLowerCase())
  }
  return found.size === 1 ? ([...found][0] as string) : null
}

/** A message has one or two (HTTPS and mailto); the rest of a stranger's list is not checked. */
const MAX_UNSUBSCRIBE_URIS = 10

function unsubscribeUris(original: Part): string[] {
  const out: string[] = []
  for (const field of original.headers.get('list-unsubscribe') ?? [])
    for (const item of scan(field, ',', true)) {
      const uri = /^\s*<([^<>]*)>\s*$/.exec(item)?.[1]
      if (uri !== undefined && out.length < MAX_UNSUBSCRIBE_URIS) out.push(uri.trim())
    }
  return out
}

const TXN = /\(Haraka\) with \S+ id ([0-9A-Fa-f-]{36}\.\d+)/

/** The topmost `Received` field `me` added, and the transaction id in it. */
function ourTxn(original: Part, me: string | null): string | null {
  for (const field of original.headers.get('received') ?? []) {
    const by = /\bby\s+(\S+)/i.exec(field)?.[1]?.toLowerCase()
    const id = TXN.exec(field)?.[1]
    if (id !== undefined && (me === null || by === me.toLowerCase())) return id
  }
  return null
}

/** The report in a message (raw RFC 5322 text); null when it holds no RFC 5965 report with a `Feedback-Type`. */
export function parseArf(message: string, me: string | null = null): ArfReport | null {
  const parts = findReport(parsePart(message), 0)
  if (parts === null) return null
  const fieldsPart = parts.find((p) => contentType(p).type === 'message/feedback-report')
  if (fieldsPart === undefined) return null
  // the fields are header-shaped and sit in the part's body
  const fields = parsePart(`${decoded(fieldsPart).replace(/^\s+/, '')}\r\n\r\n`)
  const feedbackType = first(fields, 'feedback-type')?.toLowerCase()
  if (!feedbackType) return null
  const originalPart = parts.find((p) => ['message/rfc822', 'text/rfc822-headers'].includes(contentType(p).type))
  const original = originalPart === undefined ? null : parsePart(decoded(originalPart))
  const named = [...(fields.headers.get('original-rcpt-to') ?? []), ...(fields.headers.get('removal-recipient') ?? [])]
    .map(addrSpec)
    .filter((a) => a !== null)
    .map((a) => a.toLowerCase())
  const to = original === null ? null : onlyAddress(first(original, 'to'))
  const recipients = named.length > 0 ? [...new Set(named)] : to === null ? [] : [to]
  const mailFrom = first(fields, 'original-mail-from')
  const messageId = original === null ? null : first(original, 'message-id')
  return {
    feedbackType,
    userAgent: first(fields, 'user-agent'),
    arrivalDate: first(fields, 'arrival-date') ?? first(fields, 'received-date'),
    reportingMta: first(fields, 'reporting-mta'),
    sourceIp: first(fields, 'source-ip'),
    originalMailFrom: mailFrom === null ? null : (addrSpec(mailFrom) ?? (/<>/.test(mailFrom) ? '' : null)),
    recipients,
    messageId: messageId?.replace(/^\s*<|>\s*$/g, '') || null,
    txn: original === null ? null : ourTxn(original, me),
    unsubscribe: original === null ? [] : unsubscribeUris(original),
    returnPath: original === null ? null : addrSpec(first(original, 'return-path') ?? ''),
  }
}
