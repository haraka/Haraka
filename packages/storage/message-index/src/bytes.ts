const utf8 = new TextDecoder('utf-8', { fatal: true })
/** One char per octet (ISO-8859-1; TextDecoder's 'latin1' is windows-1252). */
export function latin1String(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('latin1')
}

/** Length of the valid UTF-8 sequence at `i`, or 0. */
function sequence(bytes: Uint8Array, i: number): number {
  const b = bytes[i] as number
  const n = b >= 0xc2 && b <= 0xdf ? 2 : b >= 0xe0 && b <= 0xef ? 3 : b >= 0xf0 && b <= 0xf4 ? 4 : 0
  if (!n || i + n > bytes.length) return 0
  try {
    utf8.decode(bytes.subarray(i, i + n))
    return n
  } catch {
    return 0
  }
}

/** Header text (RFC 6532): valid UTF-8 sequences as UTF-8, any other 8-bit octet as its Latin-1 character. */
export function headerString(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes)
  } catch {
    let out = ''
    let run = 0
    for (let i = 0; i < bytes.length; ) {
      const b = bytes[i] as number
      const n = b < 0x80 ? 1 : sequence(bytes, i)
      if (n) {
        i += n
        continue
      }
      out += utf8.decode(bytes.subarray(run, i)) + String.fromCharCode(b)
      i++
      run = i
    }
    return out + utf8.decode(bytes.subarray(run))
  }
}

export function concat(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0] as Uint8Array
  let size = 0
  for (const c of chunks) size += c.length
  const out = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.length
  }
  return out
}

export function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (bytes.length < prefix.length) return false
  for (let i = 0; i < prefix.length; i++) if (bytes[i] !== prefix[i]) return false
  return true
}

export function asciiBytes(s: string): Uint8Array {
  return Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff)
}
