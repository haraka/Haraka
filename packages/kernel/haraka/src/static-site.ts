import type { Stats } from 'node:fs'
import { type FileHandle, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { pipeline, Readable } from 'node:stream'
import { constants, createBrotliCompress, createGzip } from 'node:zlib'
import type { HttpMount } from './service.ts'

/** http.ini `[static]`, with the root resolved and durations in milliseconds. */
export interface StaticSiteConfig {
  /** Absolute; may be a symlink, resolved per request so swapping it deploys a new release atomically. */
  readonly root: string
  readonly prefix: string
  /** Lowercase Host names the site answers; empty: every host. */
  readonly hosts: readonly string[]
  /** One of `hosts`; the others redirect to it. Empty: no redirect. */
  readonly canonicalHost: string
  /** URL path prefixes of content-hashed files, cached for a year; a `!` entry excludes paths below it. */
  readonly immutable: readonly string[]
  readonly maxAgeMs: number
  /** Empty: no Content-Security-Policy header. */
  readonly csp: string
  /** Strict-Transport-Security max-age on TLS requests; 0: none. */
  readonly hstsMs: number
  readonly compress: boolean
  /** Smaller files go out uncompressed: compression would save less than it costs. */
  readonly compressMin: number
}

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.map': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.xml': 'application/xml',
  '.rss': 'application/rss+xml',
  '.atom': 'application/atom+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.br': 'application/octet-stream',
  '.asc': 'text/plain; charset=utf-8',
}

const COMPRESSIBLE = /^(text\/|application\/(json|manifest\+json|xml|rss\+xml|atom\+xml|wasm)|image\/(svg\+xml|x-icon))/

type Encoding = 'br' | 'gzip'
const SUFFIX: Readonly<Record<Encoding, string>> = { br: '.br', gzip: '.gz' }

/**
 * The files a URL path below the mount may name, relative to the root, in the order to try: the path itself or
 * `<path>/index.html`, then `<path>.html` (clean URLs). Null: a path that could leave the root (bad percent-encoding, NUL,
 * backslash, an encoded `..` or `.`). Empty: a dotfile, which is never served, except under `/.well-known/`.
 */
export function candidates(rest: string): readonly string[] | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(rest)
  } catch {
    return null
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null
  const segments = decoded.split('/').filter((s) => s !== '')
  if (segments.some((s) => s === '.' || s === '..')) return null
  if (segments.some((s, i) => s.startsWith('.') && !(i === 0 && s === '.well-known'))) return []
  const rel = segments.join('/')
  if (rel === '' || decoded.endsWith('/')) return [rel === '' ? 'index.html' : `${rel}/index.html`]
  // `rel` and `rel/index.html` cannot both exist, so their order only decides which costs a failed lookup
  return (segments.at(-1) as string).includes('.')
    ? [rel, `${rel}/index.html`, `${rel}.html`]
    : [`${rel}/index.html`, rel, `${rel}.html`]
}

/** The client's acceptable encodings by preference (RFC 9110 §12.5.3); q=0 refuses one. */
export function acceptedEncodings(accept: string | null): Encoding[] {
  if (accept === null) return []
  const q = new Map<string, number>()
  for (const part of accept.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';')
    const qp = params.map((p) => p.trim()).find((p) => p.startsWith('q='))
    q.set(name as string, qp === undefined ? 1 : Number(qp.slice(2)) || 0)
  }
  return (['br', 'gzip'] as const).filter((e) => (q.get(e) ?? q.get('*') ?? 0) > 0)
}

interface Opened {
  readonly fh: FileHandle
  readonly stat: Stats
  /** Relative to the resolved root. */
  readonly rel: string
}

/**
 * Opens `rel` if it is a regular file whose real path, after every symlink, is still under `realRoot`. An unreadable
 * file throws (500, logged): it is the operator's mistake, not a missing page.
 */
async function openInside(realRoot: string, rel: string): Promise<Opened | null> {
  let real: string
  try {
    real = await realpath(path.join(realRoot, rel))
  } catch {
    return null
  }
  const inside = path.relative(realRoot, real)
  if (inside === '' || inside.split(path.sep)[0] === '..' || path.isAbsolute(inside)) return null
  const fh = await open(real, 'r')
  const stat = await fh.stat()
  if (stat.isFile()) return { fh, stat, rel: inside }
  await fh.close()
  return null
}

const etagOf = (stat: Stats): string => `"${Math.trunc(stat.mtimeMs).toString(16)}-${stat.size.toString(16)}"`

/** RFC 9110 §13.1.2: weak comparison. */
const matchesEtag = (header: string, etag: string): boolean =>
  header.trim() === '*' || header.split(',').some((t) => t.trim().replace(/^W\//, '') === etag.replace(/^W\//, ''))

/** RFC 9110 §14.2: one `bytes` range, as [first, last]; 'unsatisfiable'; or null to send the whole file. */
export function parseRange(header: string, size: number): readonly [number, number] | 'unsatisfiable' | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (m === null || (m[1] === '' && m[2] === '')) return null
  if (m[1] === '') {
    const suffix = Number(m[2])
    return suffix === 0 || size === 0 ? 'unsatisfiable' : [Math.max(0, size - suffix), size - 1]
  }
  const first = Number(m[1])
  const last = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
  if (m[2] !== '' && Number(m[2]) < first) return null
  return first >= size ? 'unsatisfiable' : [first, last]
}

const IMMUTABLE = 'public, max-age=31536000, immutable'
/** Larger bodies stream from the file. */
const BUFFERED_MAX = 1 << 20

const isImmutable = (patterns: readonly string[], pathname: string): boolean =>
  patterns.some((p) => !p.startsWith('!') && pathname.startsWith(p)) &&
  !patterns.some((p) => p.startsWith('!') && pathname.startsWith(p.slice(1)))

/**
 * A static website from a directory: http.ini `[static]`. At `/` it comes as two mounts, the exact `/` first: the
 * server's mount table picks the earlier of equally long prefixes, so the site, not another service's exact `/`
 * (the webmail's redirect), answers the bare address on the site's hosts.
 */
export function staticSiteMounts(cfg: StaticSiteConfig): HttpMount[] {
  let prefix = cfg.prefix
  while (prefix.endsWith('/')) prefix = prefix.slice(0, -1)
  const hosts = cfg.hosts.length > 0 ? { hosts: cfg.hosts } : {}
  const mount: HttpMount = { prefix: cfg.prefix, auth: 'none', ...hosts, handle: (request) => serve(request) }
  if (prefix !== '') return [mount]
  return [{ prefix: '/', exact: true, auth: 'none', ...hosts, handle: (request) => serve(request) }, mount]

  function security(url: URL, extra: Record<string, string>): Headers {
    // A site may embed its own pages (a slideshow in an iframe); framing by another origin stays refused.
    const h = new Headers({ 'x-content-type-options': 'nosniff', 'x-frame-options': 'SAMEORIGIN', ...extra })
    if (cfg.csp !== '') h.set('content-security-policy', cfg.csp)
    if (url.protocol === 'https:' && cfg.hstsMs > 0)
      h.set('strict-transport-security', `max-age=${Math.floor(cfg.hstsMs / 1000)}`)
    return h
  }

  function text(url: URL, status: number, body: string, extra: Record<string, string> = {}): Response {
    return new Response(body, {
      status,
      headers: security(url, { 'content-type': 'text/plain; charset=utf-8', ...extra }),
    })
  }

  async function serve(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return text(url, 405, 'method not allowed\n', { allow: 'GET, HEAD' })
    if (cfg.canonicalHost !== '' && cfg.hosts.includes(url.hostname) && url.hostname !== cfg.canonicalHost) {
      const to = new URL(url)
      to.hostname = cfg.canonicalHost
      return new Response(null, { status: 301, headers: security(url, { location: to.href }) })
    }
    const rest = url.pathname.slice(prefix.length)
    if (rest === '')
      return new Response(null, { status: 308, headers: security(url, { location: `${prefix}/${url.search}` }) })
    const names = candidates(rest)
    if (names === null) return text(url, 400, 'bad request\n')
    let realRoot: string
    try {
      realRoot = await realpath(cfg.root)
    } catch {
      return text(url, 503, 'site unavailable\n', { 'retry-after': '5' })
    }
    for (const rel of names) {
      const file = await openInside(realRoot, rel)
      if (file) return send(request, url, realRoot, file, 200)
    }
    const notFound = await openInside(realRoot, '404.html')
    if (notFound) return send(request, url, realRoot, notFound, 404)
    return text(url, 404, 'not found\n')
  }

  async function send(
    request: Request,
    url: URL,
    realRoot: string,
    file: Opened,
    status: 200 | 404,
  ): Promise<Response> {
    const type = TYPES[path.extname(file.rel).toLowerCase()] ?? 'application/octet-stream'
    const compressible = COMPRESSIBLE.test(type)
    const ok = status === 200
    const headers: Record<string, string> = {
      'content-type': type,
      'cache-control': !ok
        ? 'no-cache'
        : isImmutable(cfg.immutable, url.pathname)
          ? IMMUTABLE
          : `public, max-age=${Math.floor(cfg.maxAgeMs / 1000)}`,
      'last-modified': file.stat.mtime.toUTCString(),
      ...(compressible && { vary: 'accept-encoding' }),
      ...(ok && { 'accept-ranges': 'bytes' }),
    }
    const range = ok ? request.headers.get('range') : null
    // A range names bytes of the identity representation, so a range request is never compressed.
    const encodings = compressible && range === null ? acceptedEncodings(request.headers.get('accept-encoding')) : []
    let body = file
    let encoding: Encoding | undefined
    let onTheFly = false
    for (const e of encodings) {
      const pre = await openInside(realRoot, file.rel + SUFFIX[e])
      if (pre) {
        body = pre
        encoding = e
        break
      }
    }
    if (encoding === undefined && cfg.compress && file.stat.size >= cfg.compressMin && encodings[0] !== undefined) {
      encoding = encodings[0]
      onTheFly = true
    }
    if (body !== file) await file.fh.close()
    const etag = onTheFly ? `W/${etagOf(file.stat).slice(0, -1)}-${encoding}"` : etagOf(body.stat)
    headers.etag = etag
    if (encoding) headers['content-encoding'] = encoding

    if (ok && notModified(request, etag, file.stat)) {
      await body.fh.close()
      return new Response(null, { status: 304, headers: security(url, headers) })
    }
    const size = body.stat.size
    let first = 0
    let last = size - 1
    let code: number = status
    if (range !== null && ifRangeHolds(request.headers.get('if-range'), etag, file.stat)) {
      const r = parseRange(range, size)
      if (r === 'unsatisfiable') {
        await body.fh.close()
        return text(url, 416, 'range not satisfiable\n', { 'content-range': `bytes */${size}` })
      }
      if (r !== null) {
        ;[first, last] = r
        code = 206
        headers['content-range'] = `bytes ${first}-${last}/${size}`
      }
    }
    const length = last - first + 1
    if (!onTheFly) headers['content-length'] = String(length)
    if (request.method === 'HEAD' || size === 0) {
      await body.fh.close()
      return new Response(null, { status: code, headers: security(url, headers) })
    }
    // a site is mostly small files: one read, without a stream per request
    if (!onTheFly && length <= BUFFERED_MAX) {
      const buf = Buffer.allocUnsafe(length)
      try {
        const { bytesRead } = await body.fh.read(buf, 0, length, first)
        headers['content-length'] = String(bytesRead)
        return new Response(buf.subarray(0, bytesRead), { status: code, headers: security(url, headers) })
      } finally {
        await body.fh.close()
      }
    }
    const stream = body.fh.createReadStream({ start: first, end: last })
    const out = onTheFly ? pipeline(stream, compressor(encoding as Encoding, size), () => undefined) : stream
    return new Response(Readable.toWeb(out) as ReadableStream<Uint8Array>, {
      status: code,
      headers: security(url, headers),
    })
  }
}

/** Mid-range levels: per-request compression must stay cheap; precompressed files carry the best ratio. */
function compressor(encoding: Encoding, size: number) {
  return encoding === 'br'
    ? createBrotliCompress({
        params: {
          [constants.BROTLI_PARAM_QUALITY]: 5,
          [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
          [constants.BROTLI_PARAM_SIZE_HINT]: size,
        },
      })
    : createGzip({ level: 6 })
}

/** RFC 9110 §13.1.3: If-None-Match, else If-Modified-Since (second resolution). */
function notModified(request: Request, etag: string, stat: Stats): boolean {
  const inm = request.headers.get('if-none-match')
  if (inm !== null) return matchesEtag(inm, etag)
  const ims = Date.parse(request.headers.get('if-modified-since') ?? '')
  return !Number.isNaN(ims) && Math.floor(stat.mtimeMs / 1000) * 1000 <= ims
}

/** RFC 9110 §13.1.5: a range applies only while the validator still matches (strong comparison). */
function ifRangeHolds(header: string | null, etag: string, stat: Stats): boolean {
  if (header === null) return true
  if (header.startsWith('"') || header.startsWith('W/')) return !etag.startsWith('W/') && header === etag
  return header === stat.mtime.toUTCString()
}
