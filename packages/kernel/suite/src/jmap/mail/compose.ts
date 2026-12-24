import { randomBytes } from 'node:crypto'
import { isObject } from '../args.ts'
import { invalidProperties, SetError } from '../errors.ts'
import { type HeaderForm, type HeaderProperty, parseHeaderProperty } from './headers.ts'

/** Resolves a blobId the client referenced, or null when the account cannot see it. */
export type BlobSource = (blobId: string) => Promise<{ readonly size: number; bytes(): Promise<Uint8Array> } | null>

const CRLF = '\r\n'

const isAscii = (s: string) => [...s].every((ch) => ch.charCodeAt(0) < 0x80)
const hasControl = (s: string) => [...s].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)

/** RFC 2047 B-encoded words of at most 75 characters, never splitting a UTF-8 sequence. */
export function encodeWords(text: string, wordBytes = 45): string {
  const words: string[] = []
  let chunk = ''
  for (const ch of text) {
    if (Buffer.byteLength(chunk + ch) > wordBytes) {
      words.push(chunk)
      chunk = ''
    }
    chunk += ch
  }
  if (chunk) words.push(chunk)
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join(' ')
}

/** Unstructured text (Subject, Comments): plain when printable ASCII, else encoded words, which cannot hold a line break. */
export function encodeText(text: string): string {
  return isAscii(text) && !hasControl(text) && !/=\?/.test(text) ? text : encodeWords(text)
}

const ATEXT = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~ ]+$/

/** A display name as an RFC 5322 phrase: atoms, a quoted string, or encoded words. */
export function encodePhrase(name: string, wordBytes?: number): string {
  // ASCII that looks like an encoded word is encoded too, so a reader cannot decode it into something else
  if (!isAscii(name) || hasControl(name) || /=\?/.test(name)) return encodeWords(name, wordBytes)
  if (ATEXT.test(name) && !/^ | $| {2}/.test(name)) return name
  return `"${name.replace(/(["\\])/g, '\\$1')}"`
}

export interface AddressInput {
  readonly name?: string | null
  readonly email: string
}

export const formatAddress = (a: AddressInput) => (a.name ? `${encodePhrase(a.name)} <${a.email}>` : a.email)

function invalid(property: string, why: string): never {
  throw invalidProperties([property], why)
}

const ZONE = /^(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i

/** RFC 5322 §3.3 date-time from an RFC 3339 date keeping its offset. */
export function rfc5322Date(property: string, date: string): string {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?([\s\S]*)$/i.exec(date)
  const [y, mo, d, h, mi, s] = (m?.slice(1, 7) ?? []).map(Number) as number[]
  const at = new Date(Date.UTC(y as number, (mo as number) - 1, d, h, mi, s))
  if (
    !m ||
    !ZONE.test(m[7] as string) ||
    at.getUTCMonth() !== (mo as number) - 1 ||
    at.getUTCDate() !== d ||
    at.getUTCHours() !== h ||
    at.getUTCMinutes() !== mi ||
    at.getUTCSeconds() !== s
  )
    invalid(property, 'must be an RFC 3339 date-time')
  const z = m[7] as string
  const zone = z.toUpperCase() === 'Z' ? '+0000' : z.replace(':', '')
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][at.getUTCDay()]
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][at.getUTCMonth()]
  return `${day}, ${d} ${month} ${m[1]} ${m[4]}:${m[5]}:${m[6]} ${zone}`
}

/** A space before a word: folding there leaves no line of only white space (RFC 5322 §3.2.2). */
function foldPoint(rest: string, from: number, step: 1 | -1): number {
  for (let i = from; i > 0 && i < rest.length - 1; i += step)
    if (rest[i] === ' ' && rest[i + 1] !== ' ' && rest[i + 1] !== '\t') return i
  return -1
}

/** Folds a header line at whitespace so lines stay within 78 characters where possible (RFC 5322 §2.2.3). */
export function fold(line: string): string {
  if (line.length <= 78) return line
  const out: string[] = []
  let rest = line
  while (rest.length > 78) {
    let at = foldPoint(rest, 78, -1)
    if (at < 0) at = foldPoint(rest, 79, 1)
    if (at < 0) break
    out.push(rest.slice(0, at))
    rest = rest.slice(at)
  }
  out.push(rest)
  return out.join(CRLF)
}

const addressList = (property: string, v: unknown): AddressInput[] => {
  if (!Array.isArray(v) || !v.every((a) => isObject(a) && typeof a.email === 'string'))
    invalid(property, 'must be a list of EmailAddress')
  for (const a of v as AddressInput[])
    if (/[\r\n<>]/.test(a.email) || (a.name !== undefined && a.name !== null && !/^[^\r\n]*$/.test(String(a.name))))
      invalid(property, 'bad address')
  return v as AddressInput[]
}

/** The header value (after `Name:`) of a typed form (RFC 8621 §4.1.2). */
export function formatForm(property: string, form: HeaderForm, value: unknown): string {
  switch (form) {
    case 'Raw':
      if (typeof value !== 'string' || /\r\n(?![ \t])|\r(?!\n)|(?<!\r)\n/.test(value))
        invalid(property, 'bad raw value')
      return value
    case 'Text':
      if (typeof value !== 'string' || /[\r\n]/.test(value)) invalid(property, 'must be a string')
      return ` ${encodeText(value)}`
    case 'Addresses':
      return ` ${addressList(property, value).map(formatAddress).join(', ')}`
    case 'GroupedAddresses': {
      if (
        !Array.isArray(value) ||
        !value.every((g) => isObject(g) && (g.name === null || (typeof g.name === 'string' && !/[\r\n]/.test(g.name))))
      )
        invalid(property, 'must be a list of EmailAddressGroup')
      return ` ${(value as { name: string | null; addresses: unknown }[])
        .map((g) => {
          const list = addressList(property, g.addresses).map(formatAddress).join(', ')
          return g.name === null ? list : `${encodePhrase(g.name)}: ${list};`
        })
        .join(', ')}`
    }
    case 'MessageIds':
      if (!Array.isArray(value) || !value.every((id) => typeof id === 'string' && /^[^<>\s]+$/.test(id)))
        invalid(property, 'must be a list of message ids')
      return ` ${(value as string[]).map((id) => `<${id}>`).join(' ')}`
    case 'Date':
      if (typeof value !== 'string') invalid(property, 'must be a Date')
      return ` ${rfc5322Date(property, value)}`
    case 'URLs':
      if (!Array.isArray(value) || !value.every((u) => typeof u === 'string' && !/[\s<>]/.test(u)))
        invalid(property, 'must be a list of URLs')
      return ` ${(value as string[]).map((u) => `<${u}>`).join(', ')}`
  }
}

const CONVENIENCE: Readonly<Record<string, [string, HeaderForm]>> = {
  from: ['From', 'Addresses'],
  sender: ['Sender', 'Addresses'],
  replyTo: ['Reply-To', 'Addresses'],
  to: ['To', 'Addresses'],
  cc: ['Cc', 'Addresses'],
  bcc: ['Bcc', 'Addresses'],
  subject: ['Subject', 'Text'],
  sentAt: ['Date', 'Date'],
  messageId: ['Message-ID', 'MessageIds'],
  inReplyTo: ['In-Reply-To', 'MessageIds'],
  references: ['References', 'MessageIds'],
}

/** One header field a client property asked for. */
interface Field {
  readonly property: string
  readonly name: string
  readonly line: string
}

const at = (path: string, key: string) => (path ? `${path}/${key}` : key)

/** RFC 5322 §3.6.3: an address field names at least one address (Bcc may be empty, but says nothing then). */
const noAddresses = (form: HeaderForm, value: unknown) =>
  (form === 'Addresses' || form === 'GroupedAddresses') && Array.isArray(value) && value.length === 0

function headerProperty(property: string): HeaderProperty {
  try {
    return parseHeaderProperty(property.slice(property.lastIndexOf('/') + 1))
  } catch (err) {
    invalid(property, (err as Error).message)
  }
}

/**
 * The fields of an object's `header:*` and (for the top level) convenience properties. RFC 8621 §4.6: no `headers`
 * property, and no two properties for one field.
 */
function headerFields(obj: Readonly<Record<string, unknown>>, path: string, convenience: boolean): Field[] {
  if (obj.headers !== undefined && obj.headers !== null)
    invalid(at(path, 'headers'), 'set each header field as a header: property')
  const out: Field[] = []
  const claimed = new Map<string, string>()
  const add = (property: string, name: string, value: string, raw: boolean) => {
    const lower = name.toLowerCase()
    const other = claimed.get(lower)
    if (other !== undefined && other !== property) invalid(property, `${name} is also set by ${other}`)
    claimed.set(lower, property)
    // a Raw value is sent as given; folding would change it
    out.push({ property, name, line: raw ? `${name}:${value}` : fold(`${name}:${value}`) })
  }
  for (const [key, value] of Object.entries(obj)) {
    if (!key.startsWith('header:') || value === undefined || value === null) continue
    const property = at(path, key)
    const prop = headerProperty(property)
    if (!/^[\x21-\x39\x3b-\x7e]+$/.test(prop.name)) invalid(property, `bad header name ${prop.name}`)
    if (prop.name.toLowerCase() === 'content-transfer-encoding')
      invalid(property, 'Content-Transfer-Encoding is set by the server')
    const values = prop.all ? (Array.isArray(value) ? value : invalid(property, 'must be a list')) : [value]
    for (const v of values)
      if (!noAddresses(prop.form, v)) add(property, prop.name, formatForm(property, prop.form, v), prop.form === 'Raw')
  }
  if (convenience)
    for (const [property, [name, form]] of Object.entries(CONVENIENCE)) {
      const value = obj[property]
      if (value === undefined || value === null || noAddresses(form, value)) continue
      add(property, name, formatForm(property, form, value), false)
    }
  return out
}

export interface PartInput {
  readonly partId?: string | null
  readonly blobId?: string | null
  readonly type?: string | null
  readonly charset?: string | null
  readonly disposition?: string | null
  readonly cid?: string | null
  readonly language?: readonly string[] | null
  readonly location?: string | null
  readonly name?: string | null
  readonly size?: number | null
  readonly subParts?: readonly PartInput[] | null
  readonly [property: string]: unknown
}

const PART_PROPERTIES = new Set([
  'partId',
  'blobId',
  'size',
  'headers',
  'name',
  'type',
  'charset',
  'disposition',
  'cid',
  'language',
  'location',
  'subParts',
])

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

/** The string part properties that reach header fields; each is checked so it cannot inject a line. */
const PART_STRINGS: Readonly<Record<string, RegExp>> = {
  partId: /^.+$/,
  blobId: /^.+$/,
  type: /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+\/[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/,
  charset: TOKEN,
  disposition: TOKEN,
  cid: /^[^\s<>]+$/,
  location: /^[\x21-\x7e]+$/,
}

function checkPart(part: PartInput, path: string): void {
  const unknown = Object.keys(part).filter((k) => !PART_PROPERTIES.has(k) && !k.startsWith('header:'))
  if (unknown.length) invalid(at(path, unknown[0] as string), 'unknown property')
  for (const [key, re] of Object.entries(PART_STRINGS)) {
    const v = part[key]
    if (v !== undefined && v !== null && (typeof v !== 'string' || !re.test(v))) invalid(at(path, key), 'bad value')
  }
  if (part.name !== undefined && part.name !== null && (typeof part.name !== 'string' || hasControl(part.name)))
    invalid(at(path, 'name'), 'bad value')
  const lang = part.language
  if (lang !== undefined && lang !== null && !(Array.isArray(lang) && lang.every((l) => /^[A-Za-z0-9-]+$/.test(l))))
    invalid(at(path, 'language'), 'must be a list of language tags')
}

/** RFC 2045 §6.7 quoted-printable of UTF-8 text with CRLF line ends, lines of at most 76 characters. */
export function qpEncode(text: string): string {
  const out: string[] = []
  for (const line of text.split(/\r?\n/)) {
    let encoded = ''
    for (const byte of Buffer.from(line)) {
      const c = String.fromCharCode(byte)
      encoded +=
        byte === 0x3d || byte > 0x7e || (byte < 0x20 && byte !== 0x09)
          ? `=${byte.toString(16).toUpperCase().padStart(2, '0')}`
          : c
    }
    encoded = encoded.replace(/[ \t]$/, (c) => `=${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)
    const soft: string[] = []
    while (encoded.length > 76) {
      let at = 75
      while (encoded[at - 1] === '=' || encoded[at - 2] === '=') at--
      soft.push(`${encoded.slice(0, at)}=`)
      encoded = encoded.slice(at)
    }
    soft.push(encoded)
    out.push(soft.join(CRLF))
  }
  return out.join(CRLF)
}

/** RFC 2045 §6.8 base64 in lines of 76 characters, written straight into one buffer. */
export function base64Lines(bytes: Uint8Array): Buffer {
  const lineBytes = 57
  // whole lines per block, so each block's base64 splits into full 76-character lines
  const block = lineBytes * 1024
  const lines = Math.ceil(bytes.length / lineBytes)
  const out = Buffer.allocUnsafe(Math.ceil(bytes.length / 3) * 4 + Math.max(lines - 1, 0) * CRLF.length)
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let at = 0
  for (let i = 0; i < bytes.length; i += block) {
    const encoded = Buffer.from(input.subarray(i, i + block).toString('base64'), 'latin1')
    for (let j = 0; j < encoded.length; j += 76) {
      if (at) at += out.write(CRLF, at, 'latin1')
      at += encoded.copy(out, at, j, j + 76)
    }
  }
  return out
}

/** Short enough that `filename*0*=utf-8''` plus a segment fits a folded line. */
const PARAM_SEGMENT = 50

/** A MIME parameter: a token, a quoted string, or RFC 2231 extended value split into continuations when long. */
function paramValue(name: string, value: string): string {
  if (value.length <= PARAM_SEGMENT && TOKEN.test(value)) return `${name}=${value}`
  if (value.length <= PARAM_SEGMENT && isAscii(value)) return `${name}="${value.replace(/(["\\])/g, '\\$1')}"`
  const encoded = encodeURIComponent(value).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  if (encoded.length <= PARAM_SEGMENT) return `${name}*=utf-8''${encoded}`
  const pieces: string[] = []
  let piece = ''
  for (const [t] of encoded.matchAll(/%[0-9A-F]{2}|[^%]/g)) {
    if (piece.length + t.length > PARAM_SEGMENT) {
      pieces.push(piece)
      piece = ''
    }
    piece += t
  }
  pieces.push(piece)
  return pieces.map((p, i) => `${name}*${i}*=${i ? '' : "utf-8''"}${p}`).join('; ')
}

/** A built part: its lines (a message/rfc822 body is kept as its bytes), media type, and client header fields. */
interface Built {
  readonly type: string
  readonly lines: (string | Uint8Array)[]
  readonly custom: readonly Field[]
}

/** Content-Disposition, -ID, -Language and -Location from a part's properties. */
function contentLines(part: PartInput): string[] {
  const lines: string[] = []
  if (part.disposition || part.name) {
    const d = [part.disposition ?? 'attachment']
    if (part.name) d.push(paramValue('filename', part.name))
    lines.push(fold(`Content-Disposition: ${d.join('; ')}`))
  }
  if (part.cid) lines.push(`Content-ID: <${part.cid}>`)
  if (part.language?.length) lines.push(`Content-Language: ${part.language.join(', ')}`)
  if (part.location) lines.push(`Content-Location: ${part.location}`)
  return lines
}

/** The part's own header fields; one the server writes from the part's properties may not be given again. */
function customFields(part: PartInput, path: string, generated: readonly string[]): Field[] {
  const names = new Set(generated.map((l) => l.slice(0, l.indexOf(':')).toLowerCase()))
  const fields = headerFields(part, path, false)
  for (const f of fields)
    if (names.has(f.name.toLowerCase())) invalid(f.property, `${f.name} is set from the part's properties`)
  return fields
}

/** Builds the RFC 5322 message for Email/set create (RFC 8621 §4.6). */
export async function composeEmail(
  email: Readonly<Record<string, unknown>>,
  blob: BlobSource,
  opts: { readonly hostname: string; readonly now: () => number; readonly maxAttachmentBytes: number },
): Promise<Uint8Array> {
  for (const p of ['id', 'blobId', 'threadId', 'size', 'hasAttachment', 'preview'])
    if (p in email) invalid(p, `${p} is set by the server`)
  const bodyValues = (email.bodyValues ?? {}) as Record<
    string,
    { value?: unknown; isTruncated?: unknown; isEncodingProblem?: unknown }
  >
  if (!isObject(bodyValues)) invalid('bodyValues', 'must be an object')
  for (const [id, v] of Object.entries(bodyValues)) {
    if (!isObject(v) || typeof v.value !== 'string') invalid(`bodyValues/${id}`, 'must be an EmailBodyValue')
    const flagged = (['isTruncated', 'isEncodingProblem'] as const).filter((f) => v[f] === true)
    if (flagged.length)
      throw invalidProperties(
        flagged.map((f) => `bodyValues/${id}/${f}`),
        'a body value to store cannot be truncated or have an encoding problem',
      )
  }
  const usedValues = new Set<string>()
  let attached = 0

  const leaf = async (part: PartInput, path: string, defaultType: string): Promise<Built> => {
    const type = (part.type ?? defaultType).toLowerCase()
    let body: string | Uint8Array
    let cte: string
    let charset: string | null = null
    if (part.partId !== undefined && part.partId !== null) {
      if (part.blobId) invalid(at(path, 'blobId'), 'partId and blobId are exclusive')
      if (part.charset !== undefined && part.charset !== null) invalid(at(path, 'charset'), 'not allowed with partId')
      if (part.size !== undefined && part.size !== null) invalid(at(path, 'size'), 'not allowed with partId')
      const value = bodyValues[part.partId]?.value
      if (typeof value !== 'string') invalid(at(path, 'partId'), `no bodyValue ${part.partId}`)
      if (!type.startsWith('text/')) invalid(at(path, 'type'), 'a partId part must be text')
      usedValues.add(part.partId)
      charset = 'utf-8'
      const lines = value.split(/\r?\n/)
      if (lines.every((l) => isAscii(l) && !hasControl(l.replaceAll('\t', '')) && l.length <= 998)) {
        cte = '7bit'
        body = value.replace(/\r?\n/g, CRLF)
      } else {
        cte = 'quoted-printable'
        body = qpEncode(value)
      }
    } else if (part.blobId) {
      const source = await blob(part.blobId)
      if (!source) throw new SetError('blobNotFound', `blob ${part.blobId} not found`, { notFound: [part.blobId] })
      attached += source.size
      if (attached > opts.maxAttachmentBytes)
        throw new SetError('tooLarge', `the attachments are over ${opts.maxAttachmentBytes} bytes`)
      const bytes = await source.bytes()
      if (type === 'message/rfc822' || type === 'message/global') {
        cte = bytes.every((b) => b < 0x80) ? '7bit' : '8bit'
        body = bytes
      } else {
        cte = 'base64'
        body = base64Lines(bytes)
      }
      if (type.startsWith('text/')) charset = part.charset ?? null
    } else invalid(path, 'a part needs partId or blobId')
    const params = [type]
    if (charset) params.push(`charset=${charset}`)
    if (part.name && !part.disposition) params.push(paramValue('name', part.name))
    const generated = [fold(`Content-Type: ${params.join('; ')}`), ...contentLines(part)]
    const custom = customFields(part, path, generated)
    return {
      type,
      custom,
      lines: [...generated, `Content-Transfer-Encoding: ${cte}`, ...custom.map((f) => f.line), '', body],
    }
  }

  const multipart = (subtype: string, parts: readonly Built[], extra: readonly string[] = [], custom: Field[] = []) => {
    const boundary = `=_${randomBytes(12).toString('hex')}`
    // RFC 2387 §3.1: multipart/related names the media type of its root
    const root = subtype === 'related' && parts[0] ? `; type="${parts[0].type}"` : ''
    const lines: (string | Uint8Array)[] = [
      fold(`Content-Type: multipart/${subtype}; boundary="${boundary}"${root}`),
      ...extra,
      ...custom.map((f) => f.line),
      '',
    ]
    for (const p of parts) lines.push(`--${boundary}`, ...p.lines)
    lines.push(`--${boundary}--`, '')
    return { type: `multipart/${subtype}`, lines, custom }
  }

  const structure = async (part: PartInput, path: string): Promise<Built> => {
    if (!isObject(part)) invalid(path, 'must be an EmailBodyPart')
    checkPart(part, path)
    const type = (part.type ?? '').toLowerCase()
    if (!type.startsWith('multipart/') && (part.subParts === undefined || part.subParts === null))
      return leaf(part, path, 'text/plain')
    if (!Array.isArray(part.subParts) || !type.startsWith('multipart/'))
      invalid(at(path, 'subParts'), 'multipart parts need a multipart type and subParts')
    for (const p of ['partId', 'blobId', 'charset'])
      if (part[p] !== undefined && part[p] !== null) invalid(at(path, p), 'not allowed on a multipart part')
    const subs: Built[] = []
    for (const [i, s] of part.subParts.entries()) subs.push(await structure(s, `${path}/subParts/${i}`))
    const extra = contentLines(part)
    return multipart(
      type.slice('multipart/'.length),
      subs,
      extra,
      customFields(part, path, ['Content-Type:', ...extra]),
    )
  }

  let body: Built
  if (email.bodyStructure !== undefined && email.bodyStructure !== null) {
    const both = ['textBody', 'htmlBody', 'attachments'].filter((p) => email[p] !== undefined && email[p] !== null)
    if (both.length) throw invalidProperties(both, 'not allowed with bodyStructure')
    body = await structure(email.bodyStructure as PartInput, 'bodyStructure')
  } else {
    const list = (name: string) => {
      const v = email[name]
      if (v === undefined || v === null) return []
      if (!Array.isArray(v) || !v.every(isObject)) invalid(name, 'must be a list of EmailBodyPart')
      for (const [i, p] of v.entries()) checkPart(p, `${name}/${i}`)
      return v as PartInput[]
    }
    const text = list('textBody')
    const html = list('htmlBody')
    const attachments = list('attachments')
    if (text.length > 1 || (text[0] && (text[0].type ?? 'text/plain').toLowerCase() !== 'text/plain'))
      invalid('textBody', 'must be one text/plain part')
    if (html.length > 1 || (html[0] && (html[0].type ?? 'text/html').toLowerCase() !== 'text/html'))
      invalid('htmlBody', 'must be one text/html part')
    const textPart = text[0] ? await leaf(text[0], 'textBody/0', 'text/plain') : null
    const htmlPart = html[0] ? await leaf(html[0], 'htmlBody/0', 'text/html') : null
    let main: Built =
      textPart && htmlPart
        ? multipart('alternative', [textPart, htmlPart])
        : (textPart ??
          htmlPart ?? { type: 'text/plain', lines: ['Content-Type: text/plain; charset=utf-8', '', ''], custom: [] })
    const inline: Built[] = []
    const files: Built[] = []
    for (const [i, a] of attachments.entries()) {
      const built = await structure(a, `attachments/${i}`)
      if (htmlPart && a.cid && a.disposition !== 'attachment') inline.push(built)
      else files.push(built)
    }
    if (inline.length) main = multipart('related', [main, ...inline])
    body = files.length ? multipart('mixed', [main, ...files]) : main
  }
  const unused = Object.keys(bodyValues).filter((id) => !usedValues.has(id))
  if (unused.length) invalid(`bodyValues/${unused[0]}`, 'unreferenced body value')

  const headers = headerFields(email, '', true)
  const names = new Set(headers.map((h) => h.name.toLowerCase()))
  for (const h of headers) if (/^content-/i.test(h.name)) invalid(h.property, 'Content-* fields belong on body parts')
  // the root part's fields are the message's: RFC 8621 §4.6 forbids giving one on both
  for (const f of body.custom)
    if (names.has(f.name.toLowerCase())) invalid(f.property, `${f.name} is also set on the Email`)
  const top: string[] = headers.map((h) => h.line)
  if (!names.has('date'))
    top.push(`Date: ${rfc5322Date('sentAt', new Date(opts.now()).toISOString().replace(/\.\d+Z$/, 'Z'))}`)
  if (!names.has('message-id')) top.push(`Message-ID: <${randomBytes(12).toString('hex')}@${opts.hostname}>`)
  top.push('MIME-Version: 1.0')
  const chunks: Uint8Array[] = []
  for (const [i, line] of [...top, ...body.lines].entries()) {
    if (i) chunks.push(Buffer.from(CRLF))
    chunks.push(typeof line === 'string' ? Buffer.from(line) : line)
  }
  return new Uint8Array(Buffer.concat(chunks))
}
