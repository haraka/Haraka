import { randomBytes } from 'node:crypto'
import { decodeWords, parseAddresses } from '@haraka/message-index'
import { encodePhrase } from '../jmap/mail/compose.ts'
import { buildMail } from '../mail-builder.ts'

interface Field {
  readonly name: string
  /** The field as written, folding and line break included (latin1, so 8-bit bytes come back unchanged). */
  readonly raw: string
}

const decoder = new TextDecoder('utf-8', { fatal: true })

/** Header text as UTF-8 when it is, else Latin-1 (RFC 6532 allows UTF-8; older mail may carry 8-bit junk). */
function text(latin1: string): string {
  const bytes = Buffer.from(latin1, 'latin1')
  try {
    return decoder.decode(bytes)
  } catch {
    return latin1
  }
}

const fieldValue = (f: Field) =>
  text(f.raw.slice(f.raw.indexOf(':') + 1))
    .replace(/\r?\n/g, '')
    .trim()

/**
 * A message whose header block a list rewrites; the body bytes are never touched (signatures over it stay valid).
 */
export class ListMessage {
  readonly #eol: string
  #fields: Field[]
  readonly #body: Uint8Array

  constructor(bytes: Uint8Array) {
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const crlf = buf.indexOf('\r\n\r\n')
    const lf = buf.indexOf('\n\n')
    // the blank line ends the header block; a message without one is all header
    const [end, eol] =
      crlf >= 0 && (lf < 0 || crlf < lf) ? [crlf + 2, '\r\n'] : lf >= 0 ? [lf + 1, '\n'] : [buf.length, '\r\n']
    this.#eol = eol
    this.#body = bytes.subarray(end)
    this.#fields = []
    for (const line of buf
      .subarray(0, end)
      .toString('latin1')
      .split(/(?<=\n)/)) {
      const last = this.#fields.at(-1)
      if ((line[0] === ' ' || line[0] === '\t') && last) {
        this.#fields[this.#fields.length - 1] = { name: last.name, raw: last.raw + line }
        continue
      }
      const colon = line.indexOf(':')
      if (colon > 0) this.#fields.push({ name: line.slice(0, colon).trim().toLowerCase(), raw: line })
    }
  }

  /** The first field's value, unfolded and trimmed. */
  get(name: string): string | undefined {
    const f = this.#fields.find((x) => x.name === name.toLowerCase())
    return f && fieldValue(f)
  }

  /** Every field's value, top to bottom, unfolded and trimmed. */
  all(name: string): string[] {
    const lower = name.toLowerCase()
    return this.#fields.filter((f) => f.name === lower).map((f) => fieldValue(f))
  }

  remove(...names: readonly string[]): this {
    const lower = names.map((n) => n.toLowerCase())
    this.#fields = this.#fields.filter((f) => !lower.includes(f.name))
    return this
  }

  /** Appends a field: ASCII the list made (settings refuse CR and LF), or a value `get` read (UTF-8 again). */
  add(name: string, value: string): this {
    this.#fields.push(this.#field(name, value))
    return this
  }

  #field(name: string, value: string): Field {
    return { name: name.toLowerCase(), raw: Buffer.from(`${name}: ${value}${this.#eol}`).toString('latin1') }
  }

  /** Replaces every `name` field with one, where the first was (or at the end). */
  set(name: string, value: string): this {
    const lower = name.toLowerCase()
    const at = this.#fields.findIndex((f) => f.name === lower)
    const field = this.#field(name, value)
    this.#fields = this.#fields.filter((f) => f.name !== lower)
    if (at < 0) this.#fields.push(field)
    else this.#fields.splice(at, 0, field)
    return this
  }

  /** The message with `top` (header lines written with CRLF) above its header block. */
  bytes(top = ''): Uint8Array {
    const head = top.replaceAll('\r\n', this.#eol) + this.#fields.map((f) => f.raw).join('')
    return Buffer.concat([Buffer.from(head, 'latin1'), this.#body])
  }
}

/** The first mailbox of a From (or Reply-To) value, its display name decoded. */
export function mailbox(value: string | undefined): { name: string | null; address: string } | null {
  for (const a of parseAddresses(value ?? '')) {
    if (a.mailbox && a.host)
      return { name: a.name ? decodeWords(a.name) : null, address: `${a.mailbox}@${a.host}`.toLowerCase() }
  }
  return null
}

/** An RFC 5322 phrase for `text`: as is, quoted, or folded RFC 2047 encoded words. */
export function phrase(text: string): string {
  return text && encodePhrase(text, 42)
}

export interface NoticeInput {
  readonly title: string
  /** The address the notice comes from and replies go to. */
  readonly from: string
  readonly listId: string
  readonly domain: string
  readonly to: string
  readonly subject: string
  readonly text: string
  readonly now: number
  readonly auto: 'auto-replied' | 'auto-generated'
  readonly replyTo?: string
  readonly language?: string
}

/** A mail from the list itself to one person (RFC 3834 `Auto-Submitted`), listed under the list's own List-Id. */
export function noticeMail(o: NoticeInput): Uint8Array {
  return buildMail({
    from: { name: o.title, email: o.from },
    to: o.to,
    subject: o.subject,
    now: o.now,
    messageId: `<${randomBytes(12).toString('hex')}@${o.domain}>`,
    auto: o.auto,
    ...(o.language && { language: o.language }),
    headers: [
      ...(o.replyTo ? [['Reply-To', `<${o.replyTo}>`] as const] : []),
      ['List-Id', `${phrase(o.title)} <${o.listId}>`],
    ],
    text: o.text,
  })
}

/** The Subject with the list's prefix, once (a reply keeps the one it has). */
export function prefixSubject(subject: string | undefined, prefix: string): string | undefined {
  if (!prefix) return subject
  const s = subject ?? ''
  if (s.toLowerCase().includes(prefix.toLowerCase()) || decodeWords(s).toLowerCase().includes(prefix.toLowerCase()))
    return s
  return s ? `${prefix} ${s}` : prefix
}
