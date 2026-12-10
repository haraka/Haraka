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
