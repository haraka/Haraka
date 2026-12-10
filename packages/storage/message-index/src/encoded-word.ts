import { decodeCharset } from './charset.ts'

const WORD = /=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g

function wordBytes(encoding: string, text: string): Uint8Array {
  if (encoding === 'b' || encoding === 'B') return Uint8Array.from(Buffer.from(text, 'base64'))
  const out: number[] = []
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string
    const hex = c === '=' ? text.slice(i + 1, i + 3) : ''
    if (/^[0-9a-fA-F]{2}$/.test(hex)) {
      out.push(Number.parseInt(hex, 16))
      i += 2
    } else out.push(c === '_' ? 0x20 : c.charCodeAt(0) & 0xff)
  }
  return Uint8Array.from(out)
}

/**
 * RFC 2047 decoding. Whitespace between adjacent encoded words is dropped (§6.2); adjacent words in one charset are
 * joined before decoding so a multi-byte character split across words survives. The RFC 2231 `*lang` suffix is ignored.
 */
export function decodeWords(text: string): string {
  if (!text.includes('=?')) return text
  let out = ''
  let at = 0
  let pending: { charset: string; bytes: Uint8Array[] } | null = null
  const flush = () => {
    if (!pending) return
    // a header value is one line: a decoded CR, LF or NUL would end it early wherever it is written again
    out += decodeCharset(Buffer.concat(pending.bytes), pending.charset).replace(/[\r\n\0]/g, ' ')
    pending = null
  }
  for (const m of text.matchAll(WORD)) {
    const between = text.slice(at, m.index)
    const charset = (m[1] as string).replace(/\*[\s\S]*$/, '').toLowerCase()
    const bytes = wordBytes(m[2] as string, m[3] as string)
    if (pending && /^[ \t\r\n]*$/.test(between)) {
      if (pending.charset === charset) pending.bytes.push(bytes)
      else {
        flush()
        pending = { charset, bytes: [bytes] }
      }
    } else {
      flush()
      out += between
      pending = { charset, bytes: [bytes] }
    }
    at = m.index + m[0].length
  }
  flush()
  return out + text.slice(at)
}
