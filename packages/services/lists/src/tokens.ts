import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * An 80-bit HMAC of `parts`, hex: it fits a local part (VERP, `+unsubscribe-…`) and a URL, and only this server can
 * make one, so a forged bounce, unsubscribe or approval names nobody.
 */
export const listMac = (secret: string, ...parts: readonly string[]): string =>
  createHmac('sha256', secret).update(parts.join('\0')).digest('hex').slice(0, 20)

export function macMatches(secret: string, mac: string, ...parts: readonly string[]): boolean {
  const want = Buffer.from(listMac(secret, ...parts))
  const got = Buffer.from(mac.toLowerCase())
  return got.length === want.length && timingSafeEqual(got, want)
}
