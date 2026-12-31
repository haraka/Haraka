/** Internal to Haraka's own packages; may change in any release. Plugins import from 'haraka'. */

/**
 * Domain names for people: the U-label of an A-label, and a key that makes both forms of a name compare equal. No
 * `node:` imports, so the web apps bundle it.
 */

const BASE = 36
const T_MIN = 1
const T_MAX = 26
const SKEW = 38
const DAMP = 700
const INITIAL_BIAS = 72
const INITIAL_N = 128
const DELIMITER = '-'
const ACE_PREFIX = 'xn--'

const digit = (code: number): number => {
  if (code >= 0x30 && code <= 0x39) return code - 0x16
  if (code >= 0x61 && code <= 0x7a) return code - 0x61
  return BASE
}

function adapt(delta: number, points: number, first: boolean): number {
  let d = first ? Math.floor(delta / DAMP) : delta >> 1
  d += Math.floor(d / points)
  let k = 0
  for (; d > ((BASE - T_MIN) * T_MAX) >> 1; k += BASE) d = Math.floor(d / (BASE - T_MIN))
  return k + Math.floor(((BASE - T_MIN + 1) * d) / (d + SKEW))
}

/** RFC 3492 §6.2 on the part after `xn--`; null when it is not valid Punycode. */
export function punycodeDecode(input: string): string | null {
  const out: number[] = []
  const delimiter = input.lastIndexOf(DELIMITER)
  for (let i = 0; i < delimiter; i++) {
    const code = input.charCodeAt(i)
    if (code >= 0x80) return null
    out.push(code)
  }
  let n = INITIAL_N
  let i = 0
  let bias = INITIAL_BIAS
  for (let index = delimiter > 0 ? delimiter + 1 : 0; index < input.length; ) {
    const oldi = i
    for (let w = 1, k = BASE; ; k += BASE) {
      if (index >= input.length) return null
      const d = digit(input.charCodeAt(index++))
      if (d >= BASE || d > Math.floor((0x7fffffff - i) / w)) return null
      i += d * w
      const t = k <= bias ? T_MIN : k >= bias + T_MAX ? T_MAX : k - bias
      if (d < t) break
      w *= BASE - t
      if (w > 0x7fffffff) return null
    }
    const length = out.length + 1
    bias = adapt(i - oldi, length, oldi === 0)
    n += Math.floor(i / length)
    if (n > 0x10ffff) return null
    i %= length
    out.splice(i++, 0, n)
  }
  return out.map((c) => String.fromCodePoint(c)).join('')
}

/** The U-label an `xn--` label stands for; null when `l` has no prefix or does not decode to a non-ASCII label. */
export function decodeALabel(l: string): string | null {
  if (!l.toLowerCase().startsWith(ACE_PREFIX)) return null
  const decoded = punycodeDecode(l.slice(ACE_PREFIX.length).toLowerCase())
  return decoded !== null && /\P{ASCII}/u.test(decoded) ? decoded : null
}

const label = (l: string): string => decodeALabel(l) ?? l

/** The U-label form of `domain`: each `xn--` label that decodes is shown decoded, any other label as it is. */
export const displayDomain = (domain: string): string => domain.split('.').map(label).join('.')

/** `address` with the domain as `displayDomain` shows it. */
export function displayAddress(address: string): string {
  const at = address.lastIndexOf('@')
  return at < 0 ? address : `${address.slice(0, at)}@${displayDomain(address.slice(at + 1))}`
}

/**
 * A key under which `bücher.example`, `BÜCHER.example`, its NFD form and `xn--bcher-kva.example` are one. Where the
 * server needs the exact stored form it asks `canonicalAddress` (`haraka/idna`); this one needs no IDNA tables.
 */
export function addressKey(address: string): string {
  const at = address.lastIndexOf('@')
  const domain = displayDomain(address.slice(at + 1).replace(/\.$/, ''))
  return `${at < 0 ? '' : `${address.slice(0, at)}@`}${domain}`.normalize('NFC').toLowerCase()
}
