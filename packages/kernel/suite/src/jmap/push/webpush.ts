import type { BlockList } from 'node:net'
import { type LookupAll, publicFetch } from 'haraka/core/public-net'
import { fromBase64url } from './base64url.ts'
import { encryptWebPush } from './ece.ts'
import { type VapidKeys, vapidHeader } from './vapid.ts'

/** Mirrors RFC 8620 §7.2 PushSubscription `url` and `keys`. */
export interface PushTarget {
  url: string
  keys?: { p256dh: string; auth: string }
}

export type Urgency = 'very-low' | 'low' | 'normal' | 'high'

export interface PushOptions {
  vapid?: VapidKeys & { subject: string }
  /** Seconds the push service may hold the message (RFC 8030 §5.2). */
  ttl?: number
  urgency?: Urgency
  /** Replaces a pending message with the same topic (RFC 8030 §5.4). */
  topic?: string
  /** Seam for the HTTP call; default `publicFetch`, which reaches only public addresses and those in `allow`. */
  fetch?: typeof fetch
  /** Non-public addresses a push service may still have (an operator's own relay). */
  allow?: BlockList
  /** Resolves push service host names for the `publicFetch` check; default `dns.lookup`. */
  lookup?: LookupAll
  signal?: AbortSignal
  now?: () => number
}

export interface PushResult {
  status: number
  ok: boolean
  /** 404 or 410: the subscription is gone and should be destroyed (RFC 8030 §7.3). */
  gone: boolean
  /** Seconds from `Retry-After`, when the push service sent one. */
  retryAfter?: number
}

const DEFAULT_TTL = 43200
/** Default outbound HTTP timeout for Web Push delivery so a slow endpoint cannot stall notifications. */
const DEFAULT_PUSH_TIMEOUT_MS = 10_000
const TOPIC = /^[A-Za-z0-9_-]{1,32}$/

function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (value === null) return undefined
  if (/^\d+$/.test(value.trim())) return Number(value.trim())
  const date = Date.parse(value)
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - now) / 1000))
}

/**
 * Delivers one push message (RFC 8030 §5). With `keys` the payload is encrypted per RFC 8291; without them RFC 8620
 * §7.2 allows plain JSON. A rejected fetch (network error, abort) propagates.
 */
export async function sendPush(
  target: PushTarget,
  payload: Uint8Array | string,
  opts: PushOptions = {},
): Promise<PushResult> {
  const ttl = opts.ttl ?? DEFAULT_TTL
  if (!Number.isInteger(ttl) || ttl < 0) throw new RangeError('TTL must be a non-negative integer')
  if (opts.topic !== undefined && !TOPIC.test(opts.topic))
    throw new RangeError('topic must be 1-32 base64url characters')
  const now = opts.now ?? Date.now
  const bytes = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload
  const headers: Record<string, string> = { TTL: String(ttl) }
  if (opts.urgency) headers.Urgency = opts.urgency
  if (opts.topic) headers.Topic = opts.topic
  if (opts.vapid) headers.Authorization = vapidHeader(target.url, opts.vapid, { subject: opts.vapid.subject, now })

  let body: Uint8Array
  if (target.keys) {
    body = encryptWebPush(bytes, { p256dh: fromBase64url(target.keys.p256dh), auth: fromBase64url(target.keys.auth) })
    headers['Content-Encoding'] = 'aes128gcm'
    headers['Content-Type'] = 'application/octet-stream'
  } else {
    body = bytes
    headers['Content-Type'] = 'application/json; charset=utf-8'
  }

  const signal = opts.signal ?? AbortSignal.timeout(DEFAULT_PUSH_TIMEOUT_MS)
  // the DOM lib (the webmail's e2e typecheck) types a fetch body as ArrayBuffer-backed views only; fetch takes any
  const init: RequestInit = {
    method: 'POST',
    headers,
    body: body as Uint8Array<ArrayBuffer>,
    redirect: 'error',
    signal,
  }
  const res = await (opts.fetch
    ? opts.fetch(target.url, init)
    : publicFetch(target.url, { method: 'POST', headers, body, signal }, { allow: opts.allow, lookup: opts.lookup }))
  await res.body?.cancel()
  const result: PushResult = { status: res.status, ok: res.ok, gone: res.status === 404 || res.status === 410 }
  const retryAfter = parseRetryAfter(res.headers.get('retry-after'), now())
  if (retryAfter !== undefined) result.retryAfter = retryAfter
  return result
}
