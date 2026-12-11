/**
 * A minimal ASN.1 DER writer (X.690 §8, §10): enough for a PKCS#10 request (RFC 2986) and an X.509 TBSCertificate
 * (RFC 5280). Every function returns the complete TLV.
 */

export const TAG = {
  BOOLEAN: 0x01,
  INTEGER: 0x02,
  BIT_STRING: 0x03,
  OCTET_STRING: 0x04,
  NULL: 0x05,
  OID: 0x06,
  UTF8_STRING: 0x0c,
  UTC_TIME: 0x17,
  GENERALIZED_TIME: 0x18,
  SEQUENCE: 0x30,
  SET: 0x31,
} as const

function length(n: number): Uint8Array {
  if (n < 0x80) return Uint8Array.of(n)
  const bytes: number[] = []
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v % 256)
  return Uint8Array.of(0x80 | bytes.length, ...bytes)
}

export function tlv(tag: number, ...content: readonly Uint8Array[]): Uint8Array {
  const body = Buffer.concat(content)
  return Buffer.concat([Uint8Array.of(tag), length(body.length), body])
}

export const sequence = (...items: readonly Uint8Array[]): Uint8Array => tlv(TAG.SEQUENCE, ...items)

/** X.690 §11.6: a SET OF is sorted by its encodings. */
export const set = (...items: readonly Uint8Array[]): Uint8Array =>
  tlv(TAG.SET, ...[...items].sort((a, b) => Buffer.compare(a, b)))

/** A non-negative INTEGER, minimal, with a leading zero when the high bit is set (X.690 §8.3). */
export function integer(value: bigint | number | Uint8Array): Uint8Array {
  let bytes: Uint8Array
  if (value instanceof Uint8Array) {
    let start = 0
    while (start < value.length - 1 && value[start] === 0) start++
    bytes = value.subarray(start)
    if (bytes.length === 0) bytes = Uint8Array.of(0)
  } else {
    let hex = BigInt(value).toString(16)
    if (hex.length % 2) hex = `0${hex}`
    bytes = Buffer.from(hex, 'hex')
  }
  return (bytes[0] as number) & 0x80 ? tlv(TAG.INTEGER, Uint8Array.of(0), bytes) : tlv(TAG.INTEGER, bytes)
}

export const boolean = (value: boolean): Uint8Array => tlv(TAG.BOOLEAN, Uint8Array.of(value ? 0xff : 0))

export const nul = (): Uint8Array => tlv(TAG.NULL)

/** Dotted OID → X.690 §8.19: 40 * first + second, then base-128 arcs. */
export function oid(dotted: string): Uint8Array {
  const arcs = dotted.split('.').map(BigInt)
  const [first = 0n, second = 0n, ...rest] = arcs
  const out: number[] = []
  for (const arc of [first * 40n + second, ...rest]) {
    const group: number[] = [Number(arc & 0x7fn)]
    for (let v = arc >> 7n; v > 0n; v >>= 7n) group.unshift(Number(v & 0x7fn) | 0x80)
    out.push(...group)
  }
  return tlv(TAG.OID, Uint8Array.from(out))
}

/** `unusedBits` trailing bits of the last byte are padding (a named-bit list such as keyUsage, X.690 §11.2.2). */
export const bitString = (bytes: Uint8Array, unusedBits = 0): Uint8Array =>
  tlv(TAG.BIT_STRING, Uint8Array.of(unusedBits), bytes)

export const octetString = (bytes: Uint8Array): Uint8Array => tlv(TAG.OCTET_STRING, bytes)

export const utf8String = (s: string): Uint8Array => tlv(TAG.UTF8_STRING, Buffer.from(s, 'utf8'))

/** RFC 5280 §4.1.2.5: UTCTime through 2049, GeneralizedTime from 2050, both in seconds with `Z`. */
export function time(ms: number): Uint8Array {
  const iso = new Date(ms).toISOString()
  const digits = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`
  const year = new Date(ms).getUTCFullYear()
  return year < 2050
    ? tlv(TAG.UTC_TIME, Buffer.from(digits.slice(2), 'ascii'))
    : tlv(TAG.GENERALIZED_TIME, Buffer.from(digits, 'ascii'))
}

/** `[n]` constructed: EXPLICIT tagging, or IMPLICIT over a SET/SEQUENCE. */
export const contextConstructed = (n: number, ...content: readonly Uint8Array[]): Uint8Array =>
  tlv(0xa0 | n, ...content)

/** `[n]` primitive: IMPLICIT over a primitive type (a GeneralName's dNSName is `[2] IA5String`). */
export const contextPrimitive = (n: number, content: Uint8Array): Uint8Array => tlv(0x80 | n, content)
