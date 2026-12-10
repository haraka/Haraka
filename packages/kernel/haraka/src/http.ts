import { randomUUID } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { type Duplex, Readable } from 'node:stream'
import { type CertStore, type Logger, publishDiagnostic, type SessionId } from '@haraka/core'
import { addressKey, listenTcp, normaliseIp, ocspListener } from '@haraka/wire'
import { clientAddress, isTrustedProxy, type ProxyTrust } from './client-address.ts'
import type { OcspStapler } from './ocsp.ts'
import type { HttpClient, HttpMount } from './service.ts'

/** Checks the credentials an `operator` or `user` mount needs; null = allowed, else the refusal to send. */
export type HttpAuthCheck = (mount: HttpMount, request: Request, client: HttpClient) => Promise<Response | null>

export interface HttpListenerOptions {
  readonly host: string
  readonly port: number
  /** The default certificate; `certStore` answers SNI names first (cached until its `watch` fires). */
  readonly tls?: {
    readonly key: string | Uint8Array
    readonly cert: string | Uint8Array
    readonly certStore?: CertStore
    /** `tls.ini [main] min_version`, as the TCP listeners use it. */
    readonly minVersion?: 'TLSv1.2' | 'TLSv1.3'
    /** `tls.ini [main] ocsp_stapling`, as the TCP listeners use it. */
    readonly ocsp?: OcspStapler
  }
  readonly mounts: () => readonly HttpMount[]
  readonly authorize: HttpAuthCheck
  readonly log: Logger
  /** One line per request: method, path (no query), status, time, Basic user and client, by connection id. */
  readonly accessLog?: boolean
  /** Open connections per server (0: no cap); `http.ini max_connections`. */
  readonly maxConnections?: number
  /** Open connections from one address, IPv6 by /64 (0: no cap); `http.ini max_connections_per_ip`. */
  readonly maxConnectionsPerIp?: number
  /** http.ini `trusted_proxies`: whose forwarding header names the client (`clientAddress`). */
  readonly proxies?: ProxyTrust | null
  /**
   * A plain-HTTP listener that answers every request with a 301 to https on `port`, except `plain` mounts; `host` maps
   * the request's host name to the target's (the static site's canonical host).
   */
  readonly redirect?: { readonly port: number; host(name: string): string }
}

export interface RunningHttp {
  readonly host: string
  readonly port: number
  close(): Promise<void>
}

/**
 * Longest prefix wins, the earlier mount of equally long ones; a prefix matches at a path-segment boundary (`/jmap`
 * serves `/jmap/x`, not `/jmapx`), an `exact` mount only its own path, a mount with `hosts` only those hosts.
 */
export function matchMount(mounts: readonly HttpMount[], path: string, host?: string): HttpMount | undefined {
  let best: HttpMount | undefined
  let bestLength = -1
  for (const m of mounts) {
    if (m.hosts && (host === undefined || !m.hosts.includes(host))) continue
    const p = m.exact ? m.prefix : m.prefix.replace(/\/+$/, '')
    const hit = path === p || (!m.exact && path.startsWith(`${p}/`))
    if (hit && p.length > bestLength) {
      best = m
      bestLength = p.length
    }
  }
  return best
}

/** A mount reads at most this many request body bytes unless it declares `maxBodyBytes`. */
export const DEFAULT_MAX_BODY = 1 << 20

/** The body stream passed the mount's `maxBodyBytes`. */
export class BodyTooLarge extends Error {}

/** `req` as a byte stream that fails once more than `max` bytes arrived. */
function limitedBody(req: http.IncomingMessage, max: number): ReadableStream<Uint8Array> {
  let seen = 0
  return (Readable.toWeb(req) as ReadableStream<Uint8Array>).pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, out) {
        seen += chunk.byteLength
        if (seen > max) throw new BodyTooLarge(`request body over ${max} bytes`)
        out.enqueue(chunk)
      },
    }),
  )
}

/**
 * Resolves a node:http request target against the Host header without letting a protocol-relative (`//other/…`) or
 * foreign absolute-form target change the request's origin. Returns null for an invalid Host or foreign target.
 */
export function parseRequestUrl(
  rawUrl: string | undefined,
  hostHeader: string | undefined,
  secure: boolean,
): URL | null {
  let base: URL
  try {
    base = new URL(`${secure ? 'https' : 'http'}://${hostHeader ?? 'localhost'}`)
  } catch {
    return null
  }
  if (base.username || base.password || base.pathname !== '/' || base.search || base.hash || !base.host) return null
  const raw = rawUrl ?? '/'
  if (raw.startsWith('/')) {
    try {
      return new URL(`${base.origin}${raw}`)
    } catch {
      return null
    }
  }
  try {
    const abs = new URL(raw)
    if ((abs.protocol !== 'http:' && abs.protocol !== 'https:') || abs.host !== base.host) return null
    return new URL(`${base.origin}${abs.pathname}${abs.search}`)
  } catch {
    return null
  }
}

/** node:http request → WHATWG Request (the mount contract, PLAN §Contracts); the body fails past `maxBody` bytes. */
export function toRequest(
  req: http.IncomingMessage,
  secure: boolean,
  signal: AbortSignal,
  maxBody = DEFAULT_MAX_BODY,
  parsedUrl?: URL,
): Request {
  const url = parsedUrl ?? parseRequestUrl(req.url, req.headers.host, secure)
  if (url === null) throw new TypeError('invalid request URL or Host header')
  const headers = new Headers()
  for (const [name, values] of Object.entries(req.headersDistinct))
    for (const v of values as string[]) headers.append(name, v)
  const method = req.method as string
  const body = method === 'GET' || method === 'HEAD' ? null : limitedBody(req, maxBody)
  return new Request(url, { method, headers, body, signal, ...(body && { duplex: 'half' }) } as RequestInit)
}

/**
 * Every mount answers on one origin with the webmail and the admin UI, so no response may be sniffed into another
 * type or framed by another site; a mount that sets either header keeps its own.
 */
const BASELINE: Readonly<Record<string, string>> = { 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' }

/** A closed connection never drains. */
const drained = (res: http.ServerResponse) =>
  new Promise<void>((resolve) => {
    const done = () => {
      res.off('drain', done)
      res.off('close', done)
      resolve()
    }
    res.on('drain', done)
    res.on('close', done)
  })

/** WHATWG Response → node:http response, streaming the body. */
export async function sendResponse(res: http.ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string | string[]> = { ...BASELINE }
  response.headers.forEach((value, name) => {
    if (name === 'set-cookie') return
    headers[name] = value
  })
  const cookies = response.headers.getSetCookie()
  if (cookies.length) headers['set-cookie'] = cookies
  res.writeHead(response.status, response.statusText, headers)
  if (response.body === null) {
    res.end()
    return
  }
  for await (const chunk of response.body) {
    if (!res.write(chunk)) await drained(res)
    // leaving the loop cancels the body, so a mount's file or stream closes when its client goes away
    if (res.destroyed) return
  }
  res.end()
}

const text = (status: number, body: string) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } })

/** SNI → SecureContext from the cert store; undefined keeps the listener's default certificate. */
function sniCallback(
  store: CertStore,
  log: Logger,
  minVersion: tls.SecureVersion | undefined,
): tls.TlsOptions['SNICallback'] {
  const cache = new Map<string, Promise<tls.SecureContext | undefined>>()
  store.watch?.(() => cache.clear())
  const pem = (v: string | Uint8Array) => (typeof v === 'string' ? v : Buffer.from(v))
  return (servername, cb) => {
    const name = servername.toLowerCase()
    let ctx = cache.get(name)
    if (ctx === undefined) {
      ctx = store
        .lookup(name)
        .then((c) =>
          c
            ? tls.createSecureContext({ key: pem(c.key), cert: pem(c.cert), ...(minVersion && { minVersion }) })
            : undefined,
        )
        .catch((err: unknown) => {
          cache.delete(name)
          log.warn(`certificate for ${name}: ${(err as Error).message}`)
          return undefined
        })
      cache.set(name, ctx)
    }
    void ctx.then((c) => cb(null, c))
  }
}

/** The user an HTTP Basic header names (never the password). */
function basicUser(header: string | undefined): string | null {
  if (!header?.startsWith('Basic ')) return null
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  return colon < 0 ? null : decoded.slice(0, colon)
}

/** `url` on https at the redirect's port, under the host name `redirect.host` gives. */
function toHttps(url: URL, redirect: NonNullable<HttpListenerOptions['redirect']>): string {
  const to = new URL(url)
  to.protocol = 'https:'
  to.hostname = redirect.host(url.hostname)
  to.port = redirect.port === 443 ? '' : String(redirect.port)
  return to.href
}

/** The one shared HTTP(S) listener: JMAP, webmail, admin API and autoconfig by prefix (PLAN §Contracts). */
export async function startHttp(opts: HttpListenerOptions): Promise<RunningHttp> {
  const log = opts.log.child({ scope: 'admin', origin: 'http' })
  const secure = opts.tls !== undefined
  // keep-alive requests share their connection's id
  const connLogs = new WeakMap<object, Logger>()
  const connLog = (socket: object) => {
    let l = connLogs.get(socket)
    if (l === undefined) {
      l = opts.log.child({ conn_id: randomUUID().toUpperCase() as SessionId, origin: 'http' })
      connLogs.set(socket, l)
    }
    return l
  }
  const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const controller = new AbortController()
    const started = performance.now()
    const socket = req.socket
    const client = clientAddress(socket.remoteAddress ?? '', secure, req.headersDistinct, opts.proxies ?? null)
    res.once('close', () => {
      controller.abort()
      publishDiagnostic('haraka:http:request', {
        mount: mount?.prefix ?? '',
        method: req.method ?? '',
        status: res.writableFinished ? String(res.statusCode) : 'aborted',
        durationMs: performance.now() - started,
      })
      if (!opts.accessLog) return
      const user = basicUser(req.headers.authorization)
      connLog(req.socket).info(
        `${req.method} ${(req.url ?? '').split('?')[0]} ${res.writableFinished ? res.statusCode : 'aborted'} ms=${(performance.now() - started).toFixed(1)}${user === null ? '' : ` user=${JSON.stringify(user)}`} ip=${client.ip}`,
      )
    })
    let mount: HttpMount | undefined
    const run = async () => {
      const url = parseRequestUrl(req.url, req.headers.host, client.secure)
      if (url === null) return sendResponse(res, text(400, 'bad request\n'))
      mount = matchMount(opts.mounts(), url.pathname, url.hostname)
      if (opts.redirect && !mount?.plain) {
        mount = undefined
        return sendResponse(
          res,
          new Response(null, { status: 301, headers: { location: toHttps(url, opts.redirect) } }),
        )
      }
      if (mount === undefined) return sendResponse(res, text(404, 'not found\n'))
      const maxBody = mount.maxBodyBytes ?? DEFAULT_MAX_BODY
      if (Number(req.headers['content-length'] ?? 0) > maxBody) {
        res.shouldKeepAlive = false
        return sendResponse(res, text(413, 'request body too large\n'))
      }
      const request = toRequest(req, client.secure, controller.signal, maxBody, url)
      const refused = await opts.authorize(mount, request, client)
      if (refused !== null) return sendResponse(res, refused)
      return sendResponse(res, await mount.handle(request, controller.signal, client))
    }
    run().catch((err: unknown) => {
      if (err instanceof BodyTooLarge || (err as Error).cause instanceof BodyTooLarge) {
        connLog(socket).info(`${req.method} ${(req.url ?? '').split('?')[0]}: ${(err as Error).message}`)
        res.shouldKeepAlive = false
        if (!res.headersSent) sendResponse(res, text(413, 'request body too large\n')).catch(() => res.destroy())
        return
      }
      log.error(`${req.method} ${req.url} failed: ${(err as Error).message}`, err as Error)
      if (!res.headersSent) {
        res.writeHead(500, { ...BASELINE, 'content-type': 'text/plain' })
        res.end('internal error\n')
      } else res.destroy()
    })
  }
  const pem = (v: string | Uint8Array) => (typeof v === 'string' ? v : Buffer.from(v))
  const minVersion = opts.tls?.minVersion
  const sni = opts.tls?.certStore ? { SNICallback: sniCallback(opts.tls.certStore, log, minVersion) } : {}
  const create = () => {
    if (!opts.tls) return http.createServer(handler)
    const server = https.createServer(
      { key: pem(opts.tls.key), cert: pem(opts.tls.cert), ...(minVersion && { minVersion }), ...sni },
      handler,
    )
    if (opts.tls.ocsp) server.on('OCSPRequest', ocspListener(opts.tls.ocsp))
    return server
  }
  const servers: http.Server[] = []
  // per address across every bound host, so one client cannot hold all of them
  const perAddress = new Map<string, number>()
  const capConnections = (server: http.Server) => {
    if (opts.maxConnections) server.maxConnections = opts.maxConnections
    const max = opts.maxConnectionsPerIp ?? 0
    if (max <= 0) return
    server.on('connection', (socket: Duplex & { remoteAddress?: string }) => {
      // a trusted proxy carries many clients: their own addresses are counted by auth throttling and bans instead
      if (isTrustedProxy(normaliseIp(socket.remoteAddress), opts.proxies ?? null)) return
      const key = addressKey(normaliseIp(socket.remoteAddress))
      const n = (perAddress.get(key) ?? 0) + 1
      if (n > max) {
        log.info(`refused ${normaliseIp(socket.remoteAddress)}: ${n - 1} connections from ${key} (max ${max})`)
        publishDiagnostic('haraka:listener:refused', { protocol: 'http', reason: 'max_connections_per_ip' })
        socket.destroy()
        return
      }
      perAddress.set(key, n)
      socket.once('close', () => {
        const left = (perAddress.get(key) ?? 1) - 1
        if (left > 0) perAddress.set(key, left)
        else perAddress.delete(key)
      })
    })
  }
  let port = opts.port
  // `host` may list addresses (`100.64.0.1,fd7a::1`): one server each, all on the port the first one got
  for (const host of opts.host.split(',')) {
    const server = create()
    capConnections(server)
    server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      const client = clientAddress(req.socket.remoteAddress ?? '', secure, req.headersDistinct, opts.proxies ?? null)
      const url = parseRequestUrl(req.url, req.headers.host, client.secure)
      if (url === null) {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
        return
      }
      const mount = matchMount(opts.mounts(), url.pathname, url.hostname)
      if (!mount?.upgrade || (opts.redirect && !mount.plain)) {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
        return
      }
      const failed = (err: unknown) => {
        connLog(req.socket).error(`upgrade ${url.pathname} failed: ${(err as Error).message}`, err as Error)
        socket.destroy()
      }
      try {
        Promise.resolve(mount.upgrade(req, socket, head, client)).catch(failed)
      } catch (err) {
        failed(err)
      }
    })
    port = await listenTcp(server, { host: host.trim(), port })
    servers.push(server)
  }
  log.info(
    `http listening on ${opts.host}:${port}${opts.redirect ? `, redirecting to https port ${opts.redirect.port}` : ''}`,
  )
  return {
    host: opts.host,
    port,
    close: async () => {
      await Promise.all(
        servers.map(
          (server) =>
            new Promise<void>((resolve) => {
              server.close(() => resolve())
              server.closeAllConnections()
            }),
        ),
      )
    },
  }
}
