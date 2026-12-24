import { parseAddresses } from '@haraka/message-index'
import { hasControl } from '@haraka/smtp/protocol'

/**
 * RFC 2047 encoded words for header values Sieve writes (editheader, vacation, notify). ASCII values are kept;
 * any other value becomes UTF-8 B-encoded words folded onto continuation lines.
 */
export function encodeHeaderValue(value: string, used = 0): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a header value carries no control characters
  const clean = value.replace(/[\u0000-\u0008\u000a-\u001f\u007f]+/g, ' ')
  if (/^[\x20-\x7e\t]*$/.test(clean) && used + clean.length <= 998) return clean
  const words: string[] = []
  let chunk = ''
  // 45 bytes of UTF-8 make 60 base64 characters, within RFC 2047's 75-character word
  for (const ch of clean) {
    if (Buffer.byteLength(chunk + ch) > 45) {
      words.push(chunk)
      chunk = ''
    }
    chunk += ch
  }
  if (chunk) words.push(chunk)
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join('\r\n ')
}

/**
 * An address header value (From, To): only a display name is encoded, never the address, which RFC 2047 §5 keeps out
 * of encoded words. A value that is not a list of mailboxes is encoded whole.
 */
export function encodeAddressValue(value: string, used = 0): string {
  if (/^[\x20-\x7e\t]*$/.test(value)) return encodeHeaderValue(value, used)
  const parsed = parseAddresses(value)
  if (
    !parsed.length ||
    parsed.some((a) => a.mailbox === null || a.host === null || hasControl(`${a.mailbox}${a.host}`))
  )
    return encodeHeaderValue(value, used)
  return parsed
    .map((a) => {
      const address = `${a.mailbox}@${a.host}`
      if (!a.name) return address
      const name = encodeHeaderValue(a.name)
      return `${name === a.name ? `"${name.replace(/["\\]/g, '\\$&')}"` : name} <${address}>`
    })
    .join(', ')
}
