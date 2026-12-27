/**
 * The MIME the S/MIME layers need, on bytes, in the browser (no Buffer): split a message or part into its header and
 * body, read Content-Type, cut a multipart body into its parts as they are on the wire (multipart/signed signs those
 * exact bytes, RFC 8551 §3.5.3), decode bodies, and pick what to show from a decrypted entity. Header text is handled
 * as a binary string (one char per byte) so slicing it never shifts a byte.
 */

import { htmlToText } from '../format.ts'

const CRLF = '\r\n'

/** Bytes as a binary string: one char per byte, so lengths and offsets match the bytes. */
export function binary(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return out
}

/** A binary string (each char a byte) as bytes. */
export function bytesOf(s: string): Uint8Array {
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff
  return out
}

export function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

export function toBase64(bytes: Uint8Array): string {
  return btoa(binary(bytes))
}

export function fromBase64(text: string): Uint8Array {
  return bytesOf(atob(text.replace(/[^A-Za-z0-9+/]/g, '')))
}

/** Base64 in 76-char lines (RFC 2045 §6.8). */
export function base64Lines(bytes: Uint8Array): string {
  return (toBase64(bytes).match(/.{1,76}/g) ?? []).join(CRLF)
}

/** A header field as it is on the wire, folded lines and line end included. */
export interface Field {
  /** Lower-cased. */
  readonly name: string
  readonly raw: string
}

export interface Split {
  readonly fields: readonly Field[]
  /** Where the body starts, after the empty line. */
  readonly bodyStart: number
  readonly body: Uint8Array
}

/** A message or part cut into its header fields and its body (RFC 5322 §2.1); no empty line = all header. */
export function split(bytes: Uint8Array): Split {
  const text = binary(bytes)
  let headEnd = text.length
  let bodyStart = text.length
  const lead = /^\r?\n/.exec(text)
  const blank = lead === null ? /\n(\r?\n)/.exec(text) : null
  if (lead !== null) {
    headEnd = 0
    bodyStart = lead[0].length
  } else if (blank !== null) {
    headEnd = blank.index + 1
    bodyStart = blank.index + blank[0].length
  }
  const fields: Field[] = []
  for (const line of text.slice(0, headEnd).split(/(?<=\n)/)) {
    const last = fields.at(-1)
    if (/^[ \t]/.test(line) && last !== undefined) fields[fields.length - 1] = { name: last.name, raw: last.raw + line }
    else if (line !== '')
      fields.push({
        name: line
          .slice(0, Math.max(0, line.indexOf(':')))
          .trim()
          .toLowerCase(),
        raw: line,
      })
  }
  return { fields, bodyStart, body: bytes.subarray(bodyStart) }
}

/** A field's value, unfolded, without its name. */
export function value(field: Field): string {
  return field.raw
    .slice(field.raw.indexOf(':') + 1)
    .replace(/\r?\n(?=[ \t])/g, '')
    .trim()
}

export function header(fields: readonly Field[], name: string): string | undefined {
  const f = fields.find((x) => x.name === name)
  return f === undefined ? undefined : value(f)
}

export interface ContentType {
  /** `type/subtype`, lower-cased. */
  readonly type: string
  /** Lower-cased names; RFC 2231 continuations joined and decoded. */
  readonly params: ReadonlyMap<string, string>
}

/** A Content-Type or Content-Disposition value (RFC 2045 §5.1, RFC 2231). */
export function parseParams(text: string): ContentType {
  const params = new Map<string, string>()
  const parts = new Map<string, { value: string; extended: boolean }[]>()
  const re = /;\s*([^=\s;]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^;]*)/g
  const semi = text.indexOf(';')
  const type = (semi < 0 ? text : text.slice(0, semi)).trim().toLowerCase()
  for (const m of text.slice(Math.max(0, semi)).matchAll(re)) {
    const raw = (m[2] as string).trim()
    const v = raw.startsWith('"') ? raw.slice(1, -1).replace(/\\(.)/g, '$1') : raw
    const name = (m[1] as string).toLowerCase()
    const c = /^(.+?)\*(\d+)?(\*)?$/.exec(name)
    if (c === null) {
      params.set(name, v)
      continue
    }
    const list = parts.get(c[1] as string) ?? []
    parts.set(c[1] as string, list)
    list[Number(c[2] ?? 0)] = { value: v, extended: c[3] !== undefined || c[2] === undefined }
  }
  for (const [name, list] of parts) {
    let charset = 'utf-8'
    const decoded = list.map((p, i) => {
      if (p === undefined || !p.extended) return p?.value ?? ''
      let v = p.value
      if (i === 0) {
        const q = /^([^']*)'[^']*'(.*)$/.exec(v)
        if (q !== null) {
          charset = q[1] || charset
          v = q[2] as string
        }
      }
      return v.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)))
    })
    params.set(name, decodeText(bytesOf(decoded.join('')), charset))
  }
  return { type, params }
}

export function contentType(fields: readonly Field[]): ContentType {
  return parseParams(header(fields, 'content-type') ?? 'text/plain')
}

/**
 * The parts of a multipart body as on the wire, between the delimiter lines. The line end before a delimiter belongs
 * to the delimiter (RFC 2046 §5.1.1), so it is not in the part.
 */
export function parts(body: Uint8Array, boundary: string): Uint8Array[] {
  const text = binary(body)
  const delim = `--${boundary}`
  const out: Uint8Array[] = []
  let start = -1
  let at = 0
  for (;;) {
    const i = text.indexOf(delim, at)
    if (i < 0) break
    const lineStart = i === 0 || text[i - 1] === '\n'
    const after = text.slice(i + delim.length, i + delim.length + 2)
    at = i + delim.length
    if (!lineStart) continue
    if (start >= 0) {
      const end = text[i - 2] === '\r' ? i - 2 : i - 1
      out.push(body.subarray(start, Math.max(start, end)))
    }
    if (after === '--') return out
    const eol = text.indexOf('\n', at)
    if (eol < 0) break
    start = eol + 1
  }
  return out
}

/** A body without its Content-Transfer-Encoding (RFC 2045 §6). */
export function decodeBody(body: Uint8Array, encoding: string | undefined): Uint8Array {
  const cte = (encoding ?? '').trim().toLowerCase()
  if (cte === 'base64') return fromBase64(binary(body))
  if (cte === 'quoted-printable')
    return bytesOf(
      binary(body)
        .replace(/=\r?\n/g, '')
        .replace(/=([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16))),
    )
  return body
}

/** Text in its charset; an unknown charset reads as UTF-8 with replacement characters. */
export function decodeText(bytes: Uint8Array, charset: string | undefined): string {
  try {
    return new TextDecoder(charset || 'utf-8').decode(bytes)
  } catch {
    return new TextDecoder().decode(bytes)
  }
}

/** RFC 2047 encoded words in a header value; raw 8-bit text reads as UTF-8 (RFC 6532). */
export function decodeWords(text: string): string {
  return decodeText(bytesOf(text), 'utf-8').replace(
    /=\?([^?]+)\?([bq])\?([^?]*)\?=(\s+(?==\?))?/gi,
    (_, cs: string, enc: string, data: string) => {
      const bytes =
        enc.toLowerCase() === 'b'
          ? fromBase64(data)
          : bytesOf(
              data
                .replaceAll('_', ' ')
                .replace(/=([0-9A-Fa-f]{2})/g, (__, h: string) => String.fromCharCode(Number.parseInt(h, 16))),
            )
      return decodeText(bytes, cs.split('*')[0])
    },
  )
}

/** One MIME entity, parsed, with its body decoded. */
export interface Part {
  readonly type: string
  readonly params: ReadonlyMap<string, string>
  readonly disposition: string | null
  readonly name: string | null
  /** Content-ID without its angle brackets. */
  readonly cid: string | null
  /** The decoded body; empty for multiparts. */
  readonly body: Uint8Array
  readonly parts: readonly Part[]
}

/** Nesting deeper than this is shown as an attachment: a hostile message cannot exhaust the stack. */
const MAX_DEPTH = 20

export function parseEntity(bytes: Uint8Array, depth = 0): Part {
  const { fields, body } = split(bytes)
  const ct = contentType(fields)
  const disp = parseParams(header(fields, 'content-disposition') ?? '')
  const rawName = disp.params.get('filename') ?? ct.params.get('name')
  const cid = header(fields, 'content-id')
  const boundary = ct.params.get('boundary')
  const multipart = ct.type.startsWith('multipart/') && boundary !== undefined && depth < MAX_DEPTH
  return {
    type: ct.type,
    params: ct.params,
    disposition: disp.type === '' ? null : disp.type,
    name: rawName === undefined ? null : decodeWords(rawName),
    cid: cid === undefined ? null : cid.replace(/^<|>$/g, ''),
    body: multipart ? new Uint8Array(0) : decodeBody(body, header(fields, 'content-transfer-encoding')),
    parts: multipart ? parts(body, boundary).map((p) => parseEntity(p, depth + 1)) : [],
  }
}

export interface Readable {
  /** Null when the entity has no HTML part. */
  readonly html: string | null
  readonly text: string
  /** Every leaf that is not shown as the body, inline (`cid:`) parts included. */
  readonly attachments: readonly Part[]
}

/**
 * What a reader shows of an entity, the way RFC 8621 §4.1.4 picks htmlBody and textBody: in an alternative the HTML
 * or the plain text, in related its first part (the rest are inline parts), in mixed each inline text part in turn.
 */
export function readable(root: Part): Readable {
  const attachments: Part[] = []
  const html = hasHtml(root) ? bodyOf(root, 'html', attachments).join('<hr>') : null
  const text = bodyOf(root, 'text', html === null ? attachments : null).join('\n')
  return { html, text, attachments }
}

/** The text a reply quotes: the plain text, else the HTML as text (as `bodyText` does for an unencrypted message). */
export const quotable = (r: Readable): string => r.text || (r.html === null ? '' : htmlToText(r.html))

function bodyOf(p: Part, mode: 'html' | 'text', attachments: Part[] | null): string[] {
  if (p.type === 'multipart/alternative' && p.parts.length > 0) {
    const want = mode === 'html' ? 'text/html' : 'text/plain'
    return bodyOf(p.parts.findLast((x) => x.type === want) ?? (p.parts.at(-1) as Part), mode, attachments)
  }
  if (p.type === 'multipart/related' && p.parts.length > 0) {
    attachments?.push(...p.parts.slice(1).flatMap(leaves))
    return bodyOf(p.parts[0] as Part, mode, attachments)
  }
  if (p.parts.length > 0) return p.parts.flatMap((x) => bodyOf(x, mode, attachments))
  const inline = p.disposition !== 'attachment' && p.name === null
  const text = () => decodeText(p.body, p.params.get('charset'))
  if (inline && p.type === 'text/html') return mode === 'html' ? [text()] : []
  if (inline && p.type === 'text/plain') return [mode === 'html' ? `<pre>${escapeHtml(text())}</pre>` : text()]
  attachments?.push(p)
  return []
}

function leaves(p: Part): Part[] {
  return p.parts.length === 0 ? [p] : p.parts.flatMap(leaves)
}

function hasHtml(p: Part): boolean {
  return p.type === 'text/html' || p.parts.some(hasHtml)
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => `&${{ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot' }[c]};`)
}
