import type { Attachment } from './mime.ts'

export type Dialect = 'handlebars' | 'static'

export interface InjectRecipient {
  readonly email: string
  readonly name: string | null
  readonly substitutions: Readonly<Record<string, unknown>>
}

export interface StructuredContent {
  readonly kind: 'structured'
  readonly from: { readonly email: string; readonly name: string | null }
  readonly replyTo: { readonly email: string; readonly name: string | null } | null
  readonly subject: string
  readonly text: string | null
  readonly html: string | null
  readonly headers: readonly (readonly [name: string, value: string])[]
  readonly attachments: readonly Attachment[]
}

export type InjectContent = { readonly kind: 'raw'; readonly raw: string } | StructuredContent

/** `POST /api/v1/inject`, validated. */
export interface InjectRequest {
  readonly envelopeFrom: string
  readonly content: InjectContent
  readonly recipients: readonly InjectRecipient[]
  /** Shared by every recipient; a recipient's own substitutions win key by key. */
  readonly substitutions: Readonly<Record<string, unknown>>
  readonly campaign: string | null
  readonly pool: string | null
  readonly dialect: Dialect
  readonly idempotencyKey: string | null
  /** An HTTPS URL (a template), or the suppression list's own one-click URL. */
  readonly unsubscribe: { readonly url: string } | { readonly builtin: true } | null
}

/** The request body is not a valid injection request: the whole request is refused with 400. */
export class RequestError extends Error {}

const fail = (message: string): never => {
  throw new RequestError(message)
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const known = (o: Record<string, unknown>, keys: readonly string[], where: string) => {
  for (const k of Object.keys(o)) if (!keys.includes(k)) fail(`${where}: unknown field ${JSON.stringify(k)}`)
}

const str = (v: unknown, where: string): string => (typeof v === 'string' ? v : fail(`${where} must be a string`))
const optStr = (v: unknown, where: string): string | null => (v === undefined || v === null ? null : str(v, where))

/** Campaign and pool names: they end up in queue notes, a delivered header and metrics labels. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const name = (v: unknown, where: string): string | null => {
  const s = optStr(v, where)
  if (s !== null && !NAME.test(s)) fail(`${where} must be 1-64 letters, digits, '.', '_' or '-'`)
  return s
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]/
const plainText = (v: unknown, where: string, max: number): string => {
  const s = str(v, where)
  if (CONTROL.test(s) || s.length > max) fail(`${where} must be at most ${max} characters with no control characters`)
  return s
}

/** RFC 5322 §3.6.8 field-name. */
const FIELD_NAME = /^[!-9;-~]{1,76}$/

/** Header fields the request may not set: the builder writes them, or a second one would change the message. */
const RESERVED = new Set([
  'from',
  'to',
  'cc',
  'bcc',
  'subject',
  'date',
  'message-id',
  'reply-to',
  'sender',
  'mime-version',
  'content-type',
  'content-transfer-encoding',
  'content-disposition',
  'dkim-signature',
  'list-unsubscribe',
  'list-unsubscribe-post',
  'received',
  'return-path',
])

function mailbox(v: unknown, where: string): { email: string; name: string | null } {
  if (typeof v === 'string') return { email: v, name: null }
  if (!isObject(v)) return fail(`${where} must be an address or { email, name }`)
  known(v, ['email', 'name'], where)
  const n = v.name === undefined || v.name === null ? null : plainText(v.name, `${where}.name`, 256)
  return { email: str(v.email, `${where}.email`), name: n }
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

function attachment(v: unknown, i: number): Attachment {
  const where = `content.attachments[${i}]`
  if (!isObject(v)) return fail(`${where} must be an object`)
  known(v, ['filename', 'content_type', 'content', 'content_id'], where)
  const data = str(v.content, `${where}.content`).replace(/\s+/g, '')
  if (!BASE64.test(data) || data.length % 4 !== 0) fail(`${where}.content must be base64`)
  const contentType =
    v.content_type === undefined ? 'application/octet-stream' : str(v.content_type, `${where}.content_type`)
  if (!/^[\w.+-]+\/[\w.+-]+$/.test(contentType)) fail(`${where}.content_type must be type/subtype`)
  const contentId = optStr(v.content_id, `${where}.content_id`)
  if (contentId !== null && !/^[!#-;=?-~]{1,250}$/.test(contentId))
    fail(`${where}.content_id must be printable ASCII without <, > or "`)
  return {
    filename: plainText(v.filename, `${where}.filename`, 255),
    contentType,
    data: Buffer.from(data, 'base64'),
    contentId,
  }
}

function content(v: unknown): InjectContent {
  if (!isObject(v)) return fail('content must be an object')
  if (v.raw !== undefined) {
    known(v, ['raw'], 'content')
    return { kind: 'raw', raw: str(v.raw, 'content.raw') }
  }
  known(v, ['from', 'reply_to', 'subject', 'text', 'html', 'headers', 'attachments'], 'content')
  const text = optStr(v.text, 'content.text')
  const html = optStr(v.html, 'content.html')
  if (text === null && html === null) fail('content needs raw, or text or html')
  const headers: [string, string][] = []
  if (v.headers !== undefined) {
    if (!isObject(v.headers)) fail('content.headers must be an object')
    for (const [k, value] of Object.entries(v.headers as Record<string, unknown>)) {
      if (!FIELD_NAME.test(k)) fail(`content.headers: ${JSON.stringify(k)} is not a header field name`)
      if (RESERVED.has(k.toLowerCase())) fail(`content.headers: ${k} is set by the injector`)
      headers.push([k, str(value, `content.headers.${k}`)])
    }
  }
  const attachments = v.attachments === undefined ? [] : v.attachments
  if (!Array.isArray(attachments)) fail('content.attachments must be a list')
  return {
    kind: 'structured',
    from: mailbox(v.from, 'content.from'),
    replyTo: v.reply_to === undefined || v.reply_to === null ? null : mailbox(v.reply_to, 'content.reply_to'),
    subject: str(v.subject, 'content.subject'),
    text,
    html,
    headers,
    attachments: (attachments as unknown[]).map(attachment),
  }
}

function substitutions(v: unknown, where: string): Readonly<Record<string, unknown>> {
  if (v === undefined || v === null) return {}
  return isObject(v) ? v : fail(`${where} must be an object`)
}

function recipient(v: unknown, i: number): InjectRecipient {
  const where = `recipients[${i}]`
  if (typeof v === 'string') return { email: v, name: null, substitutions: {} }
  if (!isObject(v)) return fail(`${where} must be an address or an object`)
  known(v, ['email', 'name', 'substitutions'], where)
  return {
    email: str(v.email, `${where}.email`),
    name: v.name === undefined || v.name === null ? null : plainText(v.name, `${where}.name`, 256),
    substitutions: substitutions(v.substitutions, `${where}.substitutions`),
  }
}

/**
 * Validates a parsed JSON body. A recipient's address is checked later, per recipient (an `invalid` result), so one
 * bad address does not refuse the batch; the shape of every field is checked here.
 */
export function parseInjectRequest(body: unknown, maxRecipients: number, headerKey: string | null): InjectRequest {
  if (!isObject(body)) return fail('the body must be a JSON object')
  known(
    body,
    [
      'envelope_from',
      'content',
      'recipients',
      'substitutions',
      'campaign',
      'pool',
      'template_dialect',
      'idempotency_key',
      'unsubscribe',
    ],
    'request',
  )
  const recipients = body.recipients
  if (!Array.isArray(recipients) || recipients.length === 0) fail('recipients must be a non-empty list')
  if ((recipients as unknown[]).length > maxRecipients) fail(`at most ${maxRecipients} recipients per request`)
  const dialect = body.template_dialect ?? 'handlebars'
  if (dialect !== 'handlebars' && dialect !== 'static') return fail('template_dialect must be handlebars or static')
  const bodyKey = optStr(body.idempotency_key, 'idempotency_key')
  if (bodyKey !== null && headerKey !== null && bodyKey !== headerKey)
    fail('idempotency_key and the Idempotency-Key header differ')
  const idempotencyKey = bodyKey ?? headerKey
  if (idempotencyKey !== null && !/^[\x21-\x7e]{1,255}$/.test(idempotencyKey))
    fail('idempotency_key must be 1-255 printable ASCII characters')
  let unsubscribe: InjectRequest['unsubscribe'] = null
  if (body.unsubscribe !== undefined && body.unsubscribe !== null) {
    const u = body.unsubscribe
    if (!isObject(u)) return fail('unsubscribe must be { url } or { builtin: true }')
    known(u, ['url', 'builtin'], 'unsubscribe')
    if (u.builtin === true && u.url === undefined) unsubscribe = { builtin: true }
    else if (u.builtin === undefined) unsubscribe = { url: str(u.url, 'unsubscribe.url') }
    else fail('unsubscribe must be { url } or { builtin: true }')
  }
  return {
    envelopeFrom: str(body.envelope_from, 'envelope_from'),
    content: content(body.content),
    recipients: (recipients as unknown[]).map(recipient),
    substitutions: substitutions(body.substitutions, 'substitutions'),
    campaign: name(body.campaign, 'campaign'),
    pool: name(body.pool, 'pool'),
    dialect,
    idempotencyKey,
    unsubscribe,
  }
}
