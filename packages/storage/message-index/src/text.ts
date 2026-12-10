import { decodeCharset } from './charset.ts'

const utf8 = new TextDecoder('utf-8', { fatal: true })

/** Body text in its declared charset; us-ascii (the default) that is really UTF-8 is read as UTF-8. */
export function decodeText(bytes: Uint8Array, charset: string | undefined): string {
  const label = (charset ?? 'us-ascii').toLowerCase()
  if (label === 'us-ascii' || label === 'ascii') {
    try {
      return utf8.decode(bytes)
    } catch {
      return decodeCharset(bytes, 'windows-1252')
    }
  }
  return decodeCharset(bytes, label)
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

function entity(name: string): string {
  if (name[0] === '#') {
    const code = name[1] === 'x' || name[1] === 'X' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1))
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : `&${name};`
  }
  return ENTITIES[name.toLowerCase()] ?? `&${name};`
}

const BLOCK = /^(?:p|div|br|li|tr|h\d)$/
const HIDDEN = new Set(['head', 'script', 'style'])

/** Offset after the `</name>` closing `from`'s element (`\s*` before `>`), or the end of `lower`. */
function closeOf(lower: string, name: string, from: number): number {
  for (let at = lower.indexOf(`</${name}`, from); at >= 0; at = lower.indexOf(`</${name}`, at + 2)) {
    let j = at + 2 + name.length
    while (j < lower.length && /\s/.test(lower[j] as string)) j++
    if (lower[j] === '>') return j + 1
  }
  return lower.length
}

/**
 * HTML to plain text for search and preview: drops head, script, style and comments, tags become spaces (block tags
 * line breaks). One forward scan: every search starts after the previous one, so unclosed tags cost linear time.
 */
export function htmlToText(html: string): string {
  // ASCII only, so offsets in `lower` are offsets in `html`
  const lower = html.replace(/[A-Z]+/g, (s) => s.toLowerCase())
  let out = ''
  let i = 0
  while (i < html.length) {
    const lt = html.indexOf('<', i)
    if (lt < 0) break
    if (html.startsWith('<!--', lt)) {
      out += `${html.slice(i, lt)} `
      const end = html.indexOf('-->', lt + 4)
      i = end < 0 ? html.length : end + 3
      continue
    }
    const gt = html.indexOf('>', lt + 1)
    if (gt < 0) break
    out += html.slice(i, lt)
    const name = (/^\/?([a-z][a-z0-9]*)/.exec(lower.slice(lt + 1, Math.min(gt, lt + 16)))?.[1] ?? '') as string
    const closing = lower[lt + 1] === '/'
    if (!closing && HIDDEN.has(name)) {
      out += ' '
      i = closeOf(lower, name, gt + 1)
      continue
    }
    out += BLOCK.test(name) ? '\n' : ' '
    i = gt + 1
  }
  out += html.slice(i)
  return out.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (_, n: string) => entity(n))
}

const PREVIEW_LIMIT = 256
const WS = /\s/

/** RFC 8970 PREVIEW: whitespace collapsed, at most 256 characters. */
export function preview(text: string): string {
  let out = ''
  let count = 0
  let pendingSpace = false
  for (const ch of text) {
    if (WS.test(ch)) {
      if (count > 0) pendingSpace = true
      continue
    }
    if (pendingSpace) {
      out += ' '
      count++
      pendingSpace = false
      if (count === PREVIEW_LIMIT) break
    }
    out += ch
    count++
    if (count === PREVIEW_LIMIT) break
  }
  return out
}
