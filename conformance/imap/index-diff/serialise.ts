import type { BodyStructure, Envelope, EnvelopeAddress } from '../../../packages/storage/message-index/src/index.ts'

/** A string as IMAP text: quoted when it is plain 7-bit, otherwise a literal of its UTF-8 bytes (RFC 9051 §4.3). */
export function imapString(s: string | null): string {
  if (s === null) return 'NIL'
  if (/^[\x20-\x7e]*$/.test(s) && !/["\\]/.test(s)) return `"${s}"`
  const bytes = Buffer.from(s, 'utf8')
  return `{${bytes.length}}\r\n${bytes.toString('latin1')}`
}

function list(items: readonly string[]): string {
  return `(${items.join(' ')})`
}

function params(p: readonly (readonly [string, string])[]): string {
  return p.length ? list(p.flatMap(([k, v]) => [imapString(k), imapString(v)])) : 'NIL'
}

function addresses(a: readonly EnvelopeAddress[] | null): string {
  return a === null
    ? 'NIL'
    : `(${a.map((x) => `(${[x.name, x.adl, x.mailbox, x.host].map(imapString).join(' ')})`).join('')})`
}

/** ENVELOPE as text; byte strings are latin1 characters, as conformance/clients/imap-raw.ts returns them. */
export function envelopeText(e: Envelope): string {
  return list([
    imapString(e.date),
    imapString(e.subject),
    addresses(e.from),
    addresses(e.sender),
    addresses(e.replyTo),
    addresses(e.to),
    addresses(e.cc),
    addresses(e.bcc),
    imapString(e.inReplyTo),
    imapString(e.messageId),
  ])
}

export function bodyStructureText(b: BodyStructure, extensible = true): string {
  const d = b.ext.disposition
  const lang = b.ext.language
  const ext = [
    d ? list([imapString(d.type), params(d.params)]) : 'NIL',
    lang === null ? 'NIL' : list(lang.map(imapString)),
    imapString(b.ext.location),
  ]
  if (b.kind === 'multipart') {
    const head = `(${b.parts.map((p) => bodyStructureText(p, extensible)).join('')} ${imapString(b.subtype)}`
    return extensible ? `${head} ${[params(b.ext.params), ...ext].join(' ')})` : `${head})`
  }
  const fields = [
    imapString(b.type),
    imapString(b.subtype),
    params(b.params),
    imapString(b.id),
    imapString(b.description),
    imapString(b.encoding),
    String(b.size),
  ]
  if (b.message) fields.push(envelopeText(b.message.envelope), bodyStructureText(b.message.body, extensible))
  if (b.lines !== null) fields.push(String(b.lines))
  if (extensible) fields.push(imapString(b.ext.md5), ...ext)
  return list(fields)
}

export type ImapValue = string | null | ImapValue[]

/** Parses IMAP response data (atoms, numbers, NIL, quoted strings, literals, lists) into values. */
export function parseValues(text: string): ImapValue[] {
  let i = 0
  const value = (): ImapValue => {
    const c = text[i]
    if (c === '(') {
      i++
      const out: ImapValue[] = []
      for (;;) {
        while (text[i] === ' ') i++
        if (text[i] === ')' || i >= text.length) {
          i++
          return out
        }
        out.push(value())
      }
    }
    if (c === '"') {
      let s = ''
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\') i++
        s += text[i]
      }
      i++
      return s
    }
    const literal = /^\{(\d+)\+?\}\r\n/.exec(text.slice(i, i + 24))
    if (literal) {
      const start = i + literal[0].length
      i = start + Number(literal[1])
      return text.slice(start, i)
    }
    const atom = /^[^ ()[\]]+(\[[^\]]*\](<\d+>)?)?/.exec(text.slice(i))
    const a = atom ? atom[0] : (text[i] as string)
    i += a.length
    return a.toUpperCase() === 'NIL' ? null : a
  }
  const out: ImapValue[] = []
  while (i < text.length) {
    while (text[i] === ' ') i++
    if (i < text.length) out.push(value())
  }
  return out
}
