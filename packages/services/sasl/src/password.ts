import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const scrypt = promisify(scryptCb) as (
  password: string | Uint8Array,
  salt: Uint8Array,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>

export interface ScryptParams {
  /** log2 of the CPU/memory cost N. */
  readonly ln: number
  readonly r: number
  readonly p: number
}

/** 2^15 × r=8 is 32 MiB and ~50 ms per hash: a login-heavy mail server's budget. */
export const DEFAULT_SCRYPT: ScryptParams = { ln: 15, r: 8, p: 1 }

const KEY_LENGTH = 32
const PHC = /^\$scrypt\$ln=(\d+),r=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/

/**
 * RFC 8265 OpaqueString, the PRECIS successor of SASLprep (RFC 4013): non-ASCII spaces become U+0020, then NFC.
 * Every password path (hash, SCRAM keys, verify) uses it, so a client typing the same characters always matches.
 */
export function preparePassword(password: string): string {
  return password.replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, ' ').normalize('NFC')
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64').replace(/=+$/, '')

const derive = (password: string, salt: Uint8Array, params: ScryptParams) =>
  scrypt(preparePassword(password), salt, KEY_LENGTH, {
    N: 2 ** params.ln,
    r: params.r,
    p: params.p,
    maxmem: 256 * 2 ** params.ln * params.r + 1024 * 1024,
  })

/** PHC string format, as passlib writes scrypt: `$scrypt$ln=15,r=8,p=1$<salt>$<hash>` (unpadded base64). */
export async function hashPassword(password: string, params: ScryptParams = DEFAULT_SCRYPT): Promise<string> {
  const salt = randomBytes(16)
  const hash = await derive(password, salt, params)
  return `$scrypt$ln=${params.ln},r=${params.r},p=${params.p}$${b64(salt)}$${b64(hash)}`
}

export function parsePasswordHash(encoded: string): (ScryptParams & { salt: Buffer; hash: Buffer }) | null {
  const m = PHC.exec(encoded)
  if (!m) return null
  const [, ln, r, p, salt, hash] = m as unknown as [string, string, string, string, string, string]
  const params = { ln: Number(ln), r: Number(r), p: Number(p) }
  if (params.ln < 1 || params.ln > 24 || params.r < 1 || params.p < 1 || params.r * params.p >= 2 ** 30) return null
  return { ...params, salt: Buffer.from(salt, 'base64'), hash: Buffer.from(hash, 'base64') }
}

/** False for a wrong password and for an unparsable hash; never throws on bad input. */
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parsed = parsePasswordHash(encoded)
  if (!parsed) return false
  const hash = await derive(password, parsed.salt, parsed)
  return hash.length === parsed.hash.length && timingSafeEqual(hash, parsed.hash)
}

/** True when the hash was made with other parameters than `params`: rehash on the next successful login. */
export function needsRehash(encoded: string, params: ScryptParams = DEFAULT_SCRYPT): boolean {
  const parsed = parsePasswordHash(encoded)
  return !parsed || parsed.ln !== params.ln || parsed.r !== params.r || parsed.p !== params.p
}
