import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

/** RFC 4648 §6 base32, unpadded: the form authenticator apps take. */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff
    bits += 8
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  return bits > 0 ? out + ALPHABET[(value << (5 - bits)) & 31] : out
}

export function base32Decode(text: string): Buffer | null {
  const clean = text.replace(/[\s=-]/g, '').toUpperCase()
  const out: number[] = []
  let bits = 0
  let value = 0
  for (const ch of clean) {
    const v = ALPHABET.indexOf(ch)
    if (v < 0) return null
    value = ((value << 5) | v) & 0xffff
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

export interface TotpOptions {
  readonly digits?: number
  readonly periodSeconds?: number
  /** Steps either side of now still accepted, for clock drift (RFC 6238 §5.2). */
  readonly window?: number
}

/** 160 bits, as RFC 4226 §4 recommends for HMAC-SHA1. */
export const newTotpSecret = () => base32Encode(randomBytes(20))

/** RFC 4226 HOTP with RFC 6238's time counter (HMAC-SHA1, the algorithm every authenticator app supports). */
export function hotp(secret: Uint8Array, counter: number, digits = 6): string {
  const msg = Buffer.alloc(8)
  msg.writeBigUInt64BE(BigInt(counter))
  const mac = createHmac('sha1', secret).update(msg).digest()
  const offset = (mac[19] as number) & 0xf
  const code = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits
  return code.toString().padStart(digits, '0')
}

export const totpStep = (nowMs: number, periodSeconds = 30) => Math.floor(nowMs / 1000 / periodSeconds)

/** The time step the code matches within the window, or null. The caller must refuse a step already used. */
export function verifyTotp(secret: string, code: string, nowMs: number, options: TotpOptions = {}): number | null {
  const key = base32Decode(secret)
  const digits = options.digits ?? 6
  if (!key || !new RegExp(`^\\d{${digits}}$`).test(code)) return null
  const now = totpStep(nowMs, options.periodSeconds)
  const window = options.window ?? 1
  for (let d = -window; d <= window; d++) {
    const expected = Buffer.from(hotp(key, now + d, digits))
    if (timingSafeEqual(expected, Buffer.from(code))) return now + d
  }
  return null
}

/** The `otpauth://` URI authenticator apps scan (Google Authenticator Key Uri Format). */
export function totpUri(secret: string, account: string, issuer: string): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`
}
