/** RFC 3501 §5.1.3 modified UTF-7 (RFC 9051 Appendix A.1): `&` shifts to modified base64 of UTF-16, `-` back. */

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+,'

const printable = (c: number): boolean => c >= 0x20 && c <= 0x7e

export function encodeMutf7(name: string): string {
  let out = ''
  let units: number[] = []
  const flush = () => {
    if (!units.length) return
    const bytes: number[] = []
    for (const u of units) bytes.push(u >> 8, u & 0xff)
    let bits = 0
    let acc = 0
    out += '&'
    for (const b of bytes) {
      acc = (acc << 8) | b
      bits += 8
      while (bits >= 6) {
        bits -= 6
        out += B64[(acc >> bits) & 0x3f]
      }
    }
    if (bits) out += B64[(acc << (6 - bits)) & 0x3f]
    out += '-'
    units = []
  }
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i)
    if (printable(c)) {
      flush()
      out += c === 0x26 ? '&-' : name[i]
    } else {
      units.push(c)
    }
  }
  flush()
  return out
}

/**
 * Strict: returns null unless `encodeMutf7` of the result gives back `raw` exactly (no superfluous shifts, no
 * encoded printable ASCII, no bad base64, valid UTF-16), so each name has one wire form (RFC 3501 §5.1.3).
 */
export function decodeMutf7(raw: string): string | null {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i)
    if (!printable(c)) return null
    if (c !== 0x26) {
      out += raw[i]
      continue
    }
    const end = raw.indexOf('-', i + 1)
    if (end < 0) return null
    if (end === i + 1) {
      out += '&'
      i = end
      continue
    }
    let acc = 0
    let bits = 0
    const bytes: number[] = []
    for (let j = i + 1; j < end; j++) {
      const v = B64.indexOf(raw[j] as string)
      if (v < 0) return null
      acc = ((acc << 6) | v) & 0xffffff
      bits += 6
      if (bits >= 8) {
        bits -= 8
        bytes.push((acc >> bits) & 0xff)
      }
    }
    if (bytes.length % 2) return null
    for (let k = 0; k < bytes.length; k += 2)
      out += String.fromCharCode(((bytes[k] as number) << 8) | (bytes[k + 1] as number))
    i = end
  }
  // control characters are refused even when encoded (RFC 9051 §5.1: names are printable)
  return out.isWellFormed() && !hasControl(out) && encodeMutf7(out) === raw ? out : null
}

function hasControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x20 || c === 0x7f) return true
  }
  return false
}
