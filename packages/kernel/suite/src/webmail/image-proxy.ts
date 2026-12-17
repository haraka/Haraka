import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type net from 'node:net'
import path from 'node:path'
import { type Cancellable, createServiceRef } from 'haraka/core'
import { type LookupAll, publicFetch } from 'haraka/core/public-net'

/**
 * The remote images of a message, fetched by the server (07 §8): the sender's server sees this server's address, a
 * fixed user agent and no cookies or referrer, instead of the reader's. Only URLs this server signed are fetched
 * (`sign`, for a signed-in user through JMAP `ImageProxy/sign`), so it is no open proxy; only public addresses are
 * reached (`publicFetch`), and only raster images up to `maxBytes` are returned.
 */
export interface ImageProxy {
  /** The proxy path for a remote image URL; null for a URL it never fetches. */
  sign(url: string): string | null
  /** `ip`: the client, whose fetches count against `perIpPerMinute`. */
  handle(request: Request, signal?: Cancellable, ip?: string): Promise<Response>
}

export const imageProxyRef = createServiceRef<ImageProxy>('webmail.image-proxy')

export interface ImageProxyOptions {
  readonly key: Uint8Array
  /** Where the proxy answers: `<webmail prefix>/image`. */
  readonly path: string
  /** Addresses reachable although not public (`webmail.ini [images] allow`), read per request. */
  readonly allow?: () => net.BlockList | undefined
  /** Resolves host names; default `dns.lookup`. */
  readonly lookup?: LookupAll
  /** Default 5 MiB. */
  readonly maxBytes?: number
  /** Per fetch, redirects included; default 10 s. */
  readonly timeoutMs?: number
  /** Image requests one client address may make a minute; default 1200 (a few long newsletters). */
  readonly perIpPerMinute?: number
  readonly now?: () => number
}

/** Raster types only: an SVG can carry script and links, which an image served from this origin must not. */
const IMAGE_TYPES = new Set([
  'image/avif',
  'image/bmp',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/vnd.microsoft.icon',
  'image/webp',
  'image/x-icon',
])

const MAX_URL = 4096
const MAX_REDIRECTS = 3
/** One user agent for every reader. */
const USER_AGENT = 'Mozilla/5.0 (compatible; HarakaImageProxy/1.0)'

const text = (status: number, body: string, extra: Record<string, string> = {}) =>
  new Response(`${body}\n`, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      ...extra,
    },
  })

/** Keys seen in the current minutes; past this many, ended windows are dropped. */
const SWEEP_AT = 10_000

/**
 * A fixed one-minute window per key, in this process. Returns the milliseconds until the key may go on, 0 while it is
 * under `limit`.
 */
export function minuteLimiter(limit: number, now: () => number = Date.now): (key: string, cost?: number) => number {
  const windows = new Map<string, { start: number; count: number }>()
  return (key, cost = 1) => {
    const t = now()
    let w = windows.get(key)
    if (w === undefined || t - w.start >= 60_000) {
      if (windows.size >= SWEEP_AT) for (const [k, v] of windows) if (t - v.start >= 60_000) windows.delete(k)
      w = { start: t, count: 0 }
      windows.set(key, w)
    }
    if (w.count + cost > limit) return w.start + 60_000 - t
    w.count += cost
    return 0
  }
}

async function readLimited(body: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array | null> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return Buffer.concat(chunks)
    size += value.byteLength
    if (size > max) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
}

export function createImageProxy(opts: ImageProxyOptions): ImageProxy {
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024
  const timeoutMs = opts.timeoutMs ?? 10_000
  const limited = minuteLimiter(opts.perIpPerMinute ?? 1200, opts.now)
  const mac = (url: string) => createHmac('sha256', opts.key).update(url).digest().subarray(0, 16)

  function verified(macText: string, encoded: string): string | null {
    const url = Buffer.from(encoded, 'base64url').toString('utf8')
    const got = Buffer.from(macText, 'base64url')
    const want = mac(url)
    return got.length === want.length && timingSafeEqual(got, want) ? url : null
  }

  async function fetchImage(url: string, signal: AbortSignal): Promise<Response> {
    let at = url
    for (let hop = 0; ; hop++) {
      const res = await publicFetch(
        at,
        { headers: { accept: 'image/*', 'user-agent': USER_AGENT }, signal },
        { allow: opts.allow?.(), ...(opts.lookup && { lookup: opts.lookup }) },
      )
      const location = res.headers.get('location')
      if (res.status < 300 || res.status > 399 || location === null || hop === MAX_REDIRECTS) return res
      await res.body?.cancel()
      at = new URL(location, at).href
    }
  }

  return {
    sign(url) {
      if (url.length > MAX_URL || !/^https?:\/\//i.test(url) || !URL.canParse(url)) return null
      return `${opts.path}/${mac(url).toString('base64url')}/${Buffer.from(url).toString('base64url')}`
    },

    async handle(request, signal, ip) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return text(405, 'method not allowed')
      const wait = ip === undefined ? 0 : limited(ip)
      if (wait > 0) return text(429, 'too many image requests', { 'retry-after': String(Math.ceil(wait / 1000)) })
      const [macText = '', encoded = '', ...extra] = new URL(request.url).pathname
        .slice(opts.path.length + 1)
        .split('/')
      const url = extra.length === 0 ? verified(macText, encoded) : null
      if (url === null) return text(403, 'not a signed image URL')
      const timeout = AbortSignal.timeout(timeoutMs)
      let res: Response
      try {
        res = await fetchImage(url, signal ? AbortSignal.any([signal, timeout]) : timeout)
      } catch {
        return text(502, 'the image could not be fetched')
      }
      const body = res.body
      const type = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
      const refuse = (status: number, why: string) => {
        body?.cancel().catch(() => undefined)
        return text(status, why)
      }
      if (!res.ok || body === null) return refuse(502, `the image server answered ${res.status}`)
      if (!IMAGE_TYPES.has(type)) return refuse(415, 'not an image')
      if (Number(res.headers.get('content-length') ?? 0) > maxBytes) return refuse(413, 'the image is too large')
      let bytes: Uint8Array | null
      try {
        bytes = await readLimited(body, maxBytes)
      } catch {
        return text(502, 'the image could not be fetched')
      }
      if (bytes === null) return text(413, 'the image is too large')
      return new Response(request.method === 'HEAD' ? null : (bytes as Uint8Array<ArrayBuffer>), {
        status: 200,
        headers: {
          'content-type': type,
          'content-length': String(bytes.byteLength),
          'cache-control': 'private, max-age=600',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox",
          'referrer-policy': 'no-referrer',
          'cross-origin-resource-policy': 'same-site',
        },
      })
    },
  }
}

/**
 * The install's proxy key in `file`, made on first use, so every worker process (and a restart) accepts the URLs
 * another signed. Two processes starting at once both link their key; the first link wins and both read it.
 */
export function persistentImageKey(file: string): Uint8Array {
  const read = (): Uint8Array | null => {
    try {
      return Buffer.from(readFileSync(file, 'utf8').trim(), 'base64url')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  }
  const existing = read()
  if (existing) return existing
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o750 })
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, `${randomBytes(32).toString('base64url')}\n`, { mode: 0o600 })
  try {
    linkSync(tmp, file)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  } finally {
    rmSync(tmp, { force: true })
  }
  return read() as Uint8Array
}
