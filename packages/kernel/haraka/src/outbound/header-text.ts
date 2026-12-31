/** Internal to Haraka's own packages; may change in any release. Plugins import from 'haraka'. */
import { isAscii } from 'node:buffer'
import { encodePhrase, encodeText } from '../bulk-inject/mime.ts'

/** Where the header block of a message ends: the index of the blank line's start; -1 without one. */
export function headerEnd(message: Uint8Array): number {
  const text = Buffer.from(message.buffer, message.byteOffset, message.byteLength)
  if (text[0] === 0x0a || (text[0] === 0x0d && text[1] === 0x0a)) return 0
  const crlf = text.indexOf('\r\n\r\n')
  const lf = text.indexOf('\n\n')
  if (crlf < 0 && lf < 0) return -1
  return crlf >= 0 && (lf < 0 || crlf + 2 <= lf + 1) ? crlf + 2 : lf + 1
}

/** The index of the first `char` outside quoted strings, comments and angle brackets; -1 without one. */
export function topLevel(text: string, char: string): number {
  let quoted = false
  let comment = 0
  let angle = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string
    if (c === '\\' && (quoted || comment > 0)) i++
    else if (quoted) quoted = c !== '"'
    else if (comment > 0) comment += c === '(' ? 1 : c === ')' ? -1 : 0
    else if (c === '"') quoted = true
    else if (c === '(') comment++
    else if (angle) angle = c !== '>'
    else if (c === char) return i
    else if (c === '<') angle = true
  }
  return -1
}

export function splitList(value: string): string[] {
  const items: string[] = []
  for (let rest = value; ; ) {
    const comma = topLevel(rest, ',')
    if (comma < 0) return [...items, rest]
    items.push(rest.slice(0, comma))
    rest = rest.slice(comma + 1)
  }
}

/** The index after the quoted string or the comment (nesting allowed) that starts at `start`. */
export function spanEnd(text: string, start: number): number {
  const quoted = text[start] === '"'
  let depth = 0
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') i++
    else if (quoted) {
      if (i > start && c === '"') return i + 1
    } else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return i + 1
  }
  return text.length
}

/** `text` with each comment (parentheses included) replaced by `replace` of its content; quoted strings are skipped. */
export function mapComments(text: string, replace: (inner: string) => string): string {
  let out = ''
  for (let i = 0; i < text.length; ) {
    const c = text[i] as string
    if (c !== '"' && c !== '(') {
      out += c
      i++
      continue
    }
    const end = spanEnd(text, i)
    out += c === '"' ? text.slice(i, end) : replace(text.slice(i + 1, end - (text[end - 1] === ')' ? 1 : 0)))
    i = end
  }
  return out
}

/** A quoted-string phrase without its quotes and escapes. */
export const dequote = (phrase: string): string =>
  /^"(?:[^"\\]|\\.)*"$/.test(phrase) ? phrase.slice(1, -1).replace(/\\(.)/g, '$1') : phrase

/** The UTF-8 text of `head`; null when it is not valid UTF-8. */
export function decodeUtf8(head: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(head)
  } catch {
    return null
  }
}

/** The fields of a header block as written, each with its folded continuation lines, and the block's line ending. */
export function splitFields(text: string): { fields: string[]; eol: string } {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const fields: string[] = []
  for (const line of text.split(/\r?\n/)) {
    if (line === '') continue
    if (/^[ \t]/.test(line) && fields.length > 0) fields[fields.length - 1] += `${eol}${line}`
    else fields.push(line)
  }
  return { fields, eol }
}

/** Each comment with non-ASCII text becomes an encoded word (RFC 2047 §5 (1)). */
export const encodeComments = (text: string): string =>
  mapComments(text, (inner) => `(${encodeText('comment', inner)})`)

/** One mailbox with its display name and comments as RFC 2047 text and its address replaced by `address(text)`. */
export function encodeMailbox(item: string, address: (text: string) => string): string {
  if (isAscii(Buffer.from(item))) return item
  const open = topLevel(item, '<')
  if (open < 0) {
    const comments: string[] = []
    const bare = mapComments(item, (inner) => {
      comments.push(`(${encodeText('comment', inner)})`)
      return ''
    })
    return [address(bare.trim()), ...comments].join(' ')
  }
  const close = item.lastIndexOf('>')
  const phrase = encodeComments(item.slice(0, open)).trim()
  const name = isAscii(Buffer.from(phrase)) ? phrase : encodePhrase(dequote(phrase))
  return `${name ? `${name} ` : ''}<${address(item.slice(open + 1, close).trim())}>${encodeComments(item.slice(close + 1))}`
}
