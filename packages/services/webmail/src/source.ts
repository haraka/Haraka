/** What the source viewer shows: more than this freezes a tab, and v4 accepts messages of any size. */
export const SOURCE_LIMIT = 1024 * 1024

const utf8 = new TextDecoder('utf-8', { fatal: true })
const latin1 = new TextDecoder('latin1')

/**
 * The first `limit` bytes of a message as text, line by line: UTF-8 where a line is valid UTF-8, else each byte as
 * one character, so raw 8-bit headers (RFC 6532 or legacy charsets) show their bytes instead of U+FFFD.
 */
export async function sourceText(blob: Blob, limit = SOURCE_LIMIT): Promise<{ text: string; truncated: boolean }> {
  const bytes = new Uint8Array(await blob.slice(0, limit).arrayBuffer())
  let text = ''
  for (let start = 0; start < bytes.length; ) {
    const nl = bytes.indexOf(0x0a, start)
    const end = nl < 0 ? bytes.length : nl + 1
    const line = bytes.subarray(start, end)
    try {
      text += utf8.decode(line)
    } catch {
      text += latin1.decode(line)
    }
    start = end
  }
  return { text, truncated: blob.size > limit }
}
