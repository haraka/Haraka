import { base32Decode, hotp, totpStep } from '@haraka/auth'

/** The RFC 6238 code an authenticator app would show for this base32 secret at `now`, `offset` steps on. */
export function totpNow(secret: string, offset = 0, now = Date.now()): string {
  return hotp(base32Decode(secret) as Uint8Array, totpStep(now) + offset)
}
