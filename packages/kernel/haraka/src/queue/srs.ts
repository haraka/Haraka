import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Sender Rewriting Scheme (the Shevek/Mail::SRS convention): a forwarded message's envelope sender becomes an address
 * in our domain that SPF accepts and that maps bounces back to the original sender.
 *   SRS0=HHHH=TT=domain=local@forwarder        (first hop)
 *   SRS1=HHHH=srs-host==HHHH=TT=domain=local@forwarder   (an already rewritten sender)
 */
export interface SrsOptions {
  readonly secret: string
  /** The domain rewritten senders use. */
  readonly domain: string
  /** Days a rewritten address stays valid for bounces. Default 21. */
  readonly maxAgeDays?: number
  readonly now?: () => number
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const DAY_MS = 86_400_000

function stamp(now: number): string {
  const days = Math.floor(now / DAY_MS) % 1024
  return `${BASE32[days >> 5]}${BASE32[days & 31]}`
}

function stampAge(tt: string, now: number): number | null {
  if (tt.length !== 2) return null
  const hi = BASE32.indexOf((tt[0] as string).toUpperCase())
  const lo = BASE32.indexOf((tt[1] as string).toUpperCase())
  if (hi < 0 || lo < 0) return null
  const then = (hi << 5) | lo
  return (Math.floor(now / DAY_MS) - then + 1024) % 1024
}

/**
 * The HMAC key: a sender that was not verified gets addresses under a derived key, so a bounce to
 * one can be told apart and refused without keeping state. The address format stays the same.
 */
const keyOf = (secret: string, verified: boolean) => (verified ? secret : `${secret}\0unverified`)

function hash(secret: string, ...parts: string[]): string {
  return createHmac('sha1', secret).update(parts.join('').toLowerCase()).digest('base64').slice(0, 4)
}

/** Byte lengths, not string lengths: a non-ASCII hash field differs in bytes, and timingSafeEqual throws on that. */
function same(a: string, b: string): boolean {
  const x = Buffer.from(a.toLowerCase())
  const y = Buffer.from(b.toLowerCase())
  return x.length === y.length && timingSafeEqual(x, y)
}

/** `verified`: whether the forwarded message's envelope sender was verified; bounces to it are relayed only then. */
export function srsForward(sender: string, opts: SrsOptions, verified = true): string {
  if (!sender) return sender
  const secret = keyOf(opts.secret, verified)
  const at = sender.lastIndexOf('@')
  if (at < 0) return sender
  const local = sender.slice(0, at)
  const domain = sender.slice(at + 1)
  if (domain.toLowerCase() === opts.domain.toLowerCase() && /^SRS[01][=+-]/i.test(local)) return sender
  const m0 = /^SRS0([=+-])(.*)$/i.exec(local)
  if (m0) {
    const rest = m0[2] as string
    return `SRS1=${hash(secret, domain, rest)}=${domain}==${rest}@${opts.domain}`
  }
  const m1 = /^SRS1[=+-][^=]{4}=([^=]+)==(.*)$/i.exec(local)
  if (m1) {
    const [, host, rest] = m1 as unknown as [string, string, string]
    return `SRS1=${hash(secret, host, rest)}=${host}==${rest}@${opts.domain}`
  }
  const tt = stamp((opts.now ?? Date.now)())
  return `SRS0=${hash(secret, tt, domain, local)}=${tt}=${domain}=${local}@${opts.domain}`
}

/** The address a bounce to a rewritten sender goes to; null when it is not ours, forged or expired. */
export function srsReverse(address: string, opts: SrsOptions): string | null {
  return srsLookup(address, opts)?.address ?? null
}

/** `srsReverse` plus whether the original sender was verified when the message was forwarded. */
export function srsLookup(
  address: string,
  opts: SrsOptions,
): { readonly address: string; readonly verified: boolean } | null {
  const at = address.lastIndexOf('@')
  if (at < 0 || address.slice(at + 1).toLowerCase() !== opts.domain.toLowerCase()) return null
  const local = address.slice(0, at)
  const now = (opts.now ?? Date.now)()
  const signedBy = (h: string, ...parts: string[]): boolean | null =>
    same(h, hash(opts.secret, ...parts)) ? true : same(h, hash(keyOf(opts.secret, false), ...parts)) ? false : null
  const m1 = /^SRS1[=+-]([^=]{4})=([^=]+)==(.*)$/i.exec(local)
  if (m1) {
    const [, h, host, rest] = m1 as unknown as [string, string, string, string]
    const verified = signedBy(h, host, rest)
    return verified === null ? null : { address: `SRS0=${rest}@${host}`, verified }
  }
  const m0 = /^SRS0[=+-]([^=]{4})=([^=]{2})=([^=]+)=(.+)$/i.exec(local)
  if (!m0) return null
  const [, h, tt, domain, user] = m0 as unknown as [string, string, string, string, string]
  const verified = signedBy(h, tt, domain, user)
  if (verified === null) return null
  const age = stampAge(tt, now)
  if (age === null || age > (opts.maxAgeDays ?? 21)) return null
  return { address: `${user}@${domain}`, verified }
}
