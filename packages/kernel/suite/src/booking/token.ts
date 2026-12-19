import { createHmac, timingSafeEqual } from 'node:crypto'

/** The MAC of a booking or meeting token: 16 bytes of HMAC-SHA-256 over `parts`, as 22 base64url characters. */
export function tokenMac(key: Uint8Array, ...parts: readonly string[]): string {
  return createHmac('sha256', key).update(parts.join('\u0000')).digest().subarray(0, 16).toString('base64url')
}

export function macMatches(key: Uint8Array, mac: string, ...parts: readonly string[]): boolean {
  const given = Buffer.from(mac)
  const expected = Buffer.from(tokenMac(key, ...parts))
  return given.length === expected.length && timingSafeEqual(given, expected)
}
