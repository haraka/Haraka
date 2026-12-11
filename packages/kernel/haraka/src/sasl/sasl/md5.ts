/**
 * MD5 (RFC 1321) with an exportable state, for CRAM-MD5 (RFC 2195). node:crypto cannot resume a hash, and CRAM-MD5
 * without the plaintext needs the HMAC-MD5 inner and outer states after the key block (RFC 2104 §4, the precomputation
 * note), so the directory stores those instead of the password.
 */

const S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4,
  11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]
const K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0)
export const MD5_INIT: readonly number[] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]

/** One 64-byte block into the four-word state (RFC 1321 §3.4). */
export function md5Block(state: readonly number[], block: Uint8Array): number[] {
  const m = new Uint32Array(16)
  for (let i = 0; i < 16; i++) {
    m[i] =
      ((block[i * 4] as number) |
        ((block[i * 4 + 1] as number) << 8) |
        ((block[i * 4 + 2] as number) << 16) |
        ((block[i * 4 + 3] as number) << 24)) >>>
      0
  }
  let [a, b, c, d] = state as [number, number, number, number]
  for (let i = 0; i < 64; i++) {
    let f: number
    let g: number
    if (i < 16) {
      f = (b & c) | (~b & d)
      g = i
    } else if (i < 32) {
      f = (d & b) | (~d & c)
      g = (5 * i + 1) % 16
    } else if (i < 48) {
      f = b ^ c ^ d
      g = (3 * i + 5) % 16
    } else {
      f = c ^ (b | ~d)
      g = (7 * i) % 16
    }
    const sum = (a + f + (K[i] as number) + (m[g] as number)) >>> 0
    const s = S[i] as number
    a = d
    d = c
    c = b
    b = (b + ((sum << s) | (sum >>> (32 - s)))) >>> 0
  }
  return [(state[0] as number) + a, (state[1] as number) + b, (state[2] as number) + c, (state[3] as number) + d].map(
    (x) => x >>> 0,
  )
}

/** Finishes a hash whose first `prefixBytes` (a multiple of 64) are already in `state`. */
export function md5Finish(state: readonly number[], message: Uint8Array, prefixBytes: number): Buffer {
  const total = prefixBytes + message.length
  const padded = new Uint8Array(Math.ceil((message.length + 9) / 64) * 64)
  padded.set(message)
  padded[message.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, (total * 8) >>> 0, true)
  view.setUint32(padded.length - 4, Math.floor((total * 8) / 2 ** 32), true)
  let h = [...state]
  for (let off = 0; off < padded.length; off += 64) h = md5Block(h, padded.subarray(off, off + 64))
  const out = Buffer.alloc(16)
  for (const [i, word] of h.entries()) out.writeUInt32LE(word, i * 4)
  return out
}

const stateHex = (s: readonly number[]) => s.map((w) => w.toString(16).padStart(8, '0')).join('')
const stateOf = (hex: string) => Array.from({ length: 4 }, (_, i) => Number.parseInt(hex.slice(i * 8, i * 8 + 8), 16))

/** HMAC-MD5 inner and outer states for `secret`, as 64 hex digits (inner, then outer). */
export function cramMd5Contexts(secret: Uint8Array): string {
  const key = new Uint8Array(64)
  key.set(secret.length > 64 ? md5Finish(MD5_INIT, secret, 0) : secret)
  const pad = (x: number) => key.map((b) => b ^ x)
  return stateHex(md5Block(MD5_INIT, pad(0x36))) + stateHex(md5Block(MD5_INIT, pad(0x5c)))
}

/** HMAC-MD5(secret, message) from the stored contexts. */
export function cramMd5Digest(contexts: string, message: Uint8Array): Buffer {
  const inner = md5Finish(stateOf(contexts.slice(0, 32)), message, 64)
  return md5Finish(stateOf(contexts.slice(32, 64)), inner, 64)
}
