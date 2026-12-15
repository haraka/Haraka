import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import type {
  DiscoveryDocument,
  ExternalTransport,
  HookRequest,
  HookResponse,
  MtaHooksProblem,
  Registration,
  RegistrationRequest,
} from '#core'
import { MTA_HOOKS_HEADERS } from '#core'

/** What the scanner answered to a hook request. Any status other than 200/204 is a failure (§7.3). */
export type HookOutcome =
  | { readonly status: 200; readonly patch: HookResponse }
  | { readonly status: 204 }
  | { readonly status: number; readonly problem: MtaHooksProblem | null; readonly retryAfterMs: number | null }

/** A confirmed registration and where it lives. */
export interface Registered {
  readonly registration: Registration
  /** The registration URL (DELETE target); the registration id for the unix transport. */
  readonly url: string
  /** Where hook requests go. */
  readonly hookEndpoint: string
}

export class TransportError extends Error {
  readonly status: number | null
  readonly problem: MtaHooksProblem | null
  constructor(message: string, status: number | null = null, problem: MtaHooksProblem | null = null) {
    super(message)
    this.status = status
    this.problem = problem
  }
}

export interface Transport {
  register(request: RegistrationRequest, signal?: AbortSignal): Promise<Registered>
  deregister(reg: Registered, signal?: AbortSignal): Promise<void>
  hook(
    reg: Registered,
    ids: { readonly requestId: string; readonly context: string },
    request: HookRequest,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<HookOutcome>
  close(): void | Promise<void>
}

interface HttpReply {
  readonly status: number
  readonly headers: http.IncomingHttpHeaders
  readonly body: Buffer
}

const MAX_BODY = 16 << 20
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|\[::1\]|localhost)$/

/** Draft §7.1 wants TLS; plain `http:` is allowed only to a loopback scanner (a sidecar, tests). */
function checkScheme(url: URL): void {
  if (url.protocol === 'https:') return
  if (url.protocol === 'http:' && LOOPBACK.test(url.hostname)) return
  throw new TransportError(`${url.href}: MTA Hooks needs https (plain http only to loopback)`)
}

const retryAfter = (v: string | undefined): number | null => {
  if (v === undefined) return null
  const s = Number(v)
  if (Number.isFinite(s)) return s * 1000
  const at = Date.parse(v)
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now())
}

const problemOf = (r: HttpReply): MtaHooksProblem | null => {
  try {
    return JSON.parse(r.body.toString()) as MtaHooksProblem
  } catch {
    return null
  }
}

/** The draft's HTTP transport (§7): no redirects, bearer token or client certificate, keep-alive. */
export function httpTransport(
  spec: Extract<ExternalTransport, { type: 'http' }>,
  identity: { readonly userAgent: string },
): Transport {
  const tls = {
    ...(spec.ca?.length ? { ca: spec.ca.map((f) => fs.readFileSync(f)) } : {}),
    ...(spec.auth.type === 'client-cert'
      ? { cert: fs.readFileSync(spec.auth.cert), key: fs.readFileSync(spec.auth.key) }
      : {}),
    minVersion: 'TLSv1.2' as const,
  }
  const agents = { http: new http.Agent({ keepAlive: true }), https: new https.Agent({ keepAlive: true, ...tls }) }
  const auth: Record<string, string> = spec.auth.type === 'bearer' ? { authorization: `Bearer ${spec.auth.token}` } : {}

  const sameOrigin = (target: URL, base: URL) => {
    if (target.origin === base.origin || spec.allowOrigins?.includes(target.origin)) return
    throw new TransportError(`${target.href} is on another origin than ${base.origin}`)
  }

  function call(
    method: string,
    url: URL,
    headers: Record<string, string>,
    body: string | null,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<HttpReply> {
    checkScheme(url)
    const lib = url.protocol === 'https:' ? https : http
    return new Promise((resolve, reject) => {
      const req = lib.request(
        url,
        {
          method,
          agent: url.protocol === 'https:' ? agents.https : agents.http,
          headers: {
            'user-agent': identity.userAgent,
            ...headers,
            ...(body === null ? {} : { 'content-length': String(Buffer.byteLength(body)) }),
          },
          ...(signal ? { signal } : {}),
        },
        (res) => {
          const chunks: Buffer[] = []
          let size = 0
          res.on('data', (c: Buffer) => {
            size += c.length
            if (size > MAX_BODY) return void req.destroy(new TransportError('response too large'))
            chunks.push(c)
          })
          res.on('end', () => {
            clearTimeout(timer)
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })
          })
          // a reset after the response started emits no 'error' on req, and the timer's destroy is then a no-op
          res.on('close', () => {
            if (res.complete) return
            clearTimeout(timer)
            reject(new TransportError('the scanner cut off its response'))
          })
        },
      )
      const timer = setTimeout(() => req.destroy(new TransportError(`timed out after ${timeoutMs} ms`)), timeoutMs)
      req.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      req.end(body ?? undefined)
    })
  }

  async function registrationUrl(signal?: AbortSignal): Promise<URL> {
    if (spec.registration !== undefined) return new URL(spec.registration)
    const discovery = new URL(spec.discovery as string)
    const r = await call('GET', discovery, { accept: 'application/json' }, null, 10_000, signal)
    if (r.status !== 200) throw new TransportError(`discovery ${discovery.href}: HTTP ${r.status}`, r.status)
    const doc = JSON.parse(r.body.toString()) as DiscoveryDocument
    if (doc.version !== '1.0') throw new TransportError(`discovery: unsupported version ${doc.version}`)
    const url = new URL(doc.registration, discovery)
    sameOrigin(url, discovery)
    return url
  }

  return {
    async register(request, signal) {
      const endpoint = await registrationUrl(signal)
      const r = await call(
        'POST',
        endpoint,
        { 'content-type': 'application/json', accept: 'application/json', ...auth },
        JSON.stringify(request),
        request.timeoutMs + 10_000,
        signal,
      )
      if (r.status !== 201) {
        const problem = problemOf(r)
        throw new TransportError(
          `registration: HTTP ${r.status}${problem ? ` ${problem.code}` : ''}`,
          r.status,
          problem,
        )
      }
      const registration = JSON.parse(r.body.toString()) as Registration
      const url = new URL(r.headers.location ?? `${endpoint.pathname.replace(/\/$/, '')}/${registration.id}`, endpoint)
      sameOrigin(url, endpoint)
      const hook = new URL(registration.hookEndpoint, url)
      sameOrigin(hook, url)
      return { registration, url: url.href, hookEndpoint: hook.href }
    },
    async deregister(reg, signal) {
      await call('DELETE', new URL(reg.url), auth, null, 10_000, signal)
    },
    async hook(reg, ids, request, timeoutMs, signal) {
      const r = await call(
        'POST',
        new URL(reg.hookEndpoint),
        {
          'content-type': 'application/json',
          accept: 'application/json-patch+json, application/json',
          ...auth,
          [MTA_HOOKS_HEADERS.registration]: reg.registration.id,
          [MTA_HOOKS_HEADERS.requestId]: ids.requestId,
          [MTA_HOOKS_HEADERS.context]: ids.context,
        },
        JSON.stringify(request),
        timeoutMs,
        signal,
      )
      if (r.status === 204) return { status: 204 }
      if (r.status === 200) {
        const text = r.body.toString()
        return { status: 200, patch: (text.trim() === '' ? [] : JSON.parse(text)) as HookResponse }
      }
      return {
        status: r.status,
        problem: problemOf(r),
        retryAfterMs: retryAfter(r.headers['retry-after'] as string | undefined),
      }
    },
    close() {
      agents.http.destroy()
      agents.https.destroy()
    },
  }
}

type Reply = { id: string; status: number } & Record<string, unknown>

/**
 * Haraka's second transport: NDJSON over a unix socket, one `NdjsonRequest` line per call and one `NdjsonReply` line
 * back with the same `id`; several calls may be in flight. The socket reconnects on the next call after it drops.
 */
export function ndjsonTransport(path: string): Transport {
  let socket: net.Socket | null = null
  let connecting: Promise<net.Socket> | null = null
  const pending = new Map<string, { resolve(r: Reply): void; reject(e: Error): void }>()
  let n = 0

  const fail = (err: Error) => {
    socket?.destroy()
    socket = null
    for (const p of pending.values()) p.reject(err)
    pending.clear()
  }

  function connect(signal?: AbortSignal): Promise<net.Socket> {
    if (socket !== null) return Promise.resolve(socket)
    connecting ??= new Promise<net.Socket>((resolve, reject) => {
      const s = net.connect(path)
      let buf = ''
      s.setEncoding('utf8')
      s.once('connect', () => {
        socket = s
        connecting = null
        resolve(s)
      })
      s.on('error', (err) => {
        connecting = null
        reject(err)
        fail(err)
      })
      s.on('close', () => fail(new TransportError('scanner closed the socket')))
      s.on('data', (d: string) => {
        if (buf.length + d.length > MAX_BODY) return fail(new TransportError('response too large'))
        // buf holds no newline before d: scanning only d keeps a long line linear, not quadratic
        const first = d.indexOf('\n')
        buf += d
        if (first < 0) return
        for (let nl = buf.length - d.length + first; nl >= 0; nl = buf.indexOf('\n')) {
          const line = buf.slice(0, nl)
          buf = buf.slice(nl + 1)
          if (line.trim() === '') continue
          let reply: Reply
          try {
            reply = JSON.parse(line) as Reply
          } catch {
            return fail(new TransportError('scanner sent a line that is not JSON'))
          }
          const p = pending.get(reply.id)
          pending.delete(reply.id)
          p?.resolve(reply)
        }
      })
    })
    signal?.throwIfAborted()
    return connecting
  }

  async function send(line: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<Reply> {
    const s = await connect(signal)
    const id = String(++n)
    return new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new TransportError(`timed out after ${timeoutMs} ms`))
      }, timeoutMs)
      const onAbort = () => {
        pending.delete(id)
        clearTimeout(timer)
        reject(signal?.reason)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      const settle = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      pending.set(id, {
        resolve: (r) => {
          settle()
          resolve(r)
        },
        reject: (e) => {
          settle()
          reject(e)
        },
      })
      s.write(`${JSON.stringify({ ...line, id })}\n`)
    })
  }

  return {
    async register(request, signal) {
      const r = await send({ type: 'register', registration: request }, request.timeoutMs + 10_000, signal)
      if (r.status !== 201) {
        const problem = (r.problem as MtaHooksProblem | undefined) ?? null
        throw new TransportError(
          `registration: status ${r.status}${problem ? ` ${problem.code}` : ''}`,
          r.status,
          problem,
        )
      }
      const registration = r.registration as Registration
      return { registration, url: registration.id, hookEndpoint: `unix:${path}` }
    },
    async deregister(reg, signal) {
      await send({ type: 'deregister', registration: reg.registration.id }, 10_000, signal)
    },
    async hook(reg, ids, request, timeoutMs, signal) {
      const r = await send(
        { type: 'hook', registration: reg.registration.id, requestId: ids.requestId, context: ids.context, request },
        timeoutMs,
        signal,
      )
      if (r.status === 204) return { status: 204 }
      if (r.status === 200) return { status: 200, patch: (r.patch ?? []) as HookResponse }
      return { status: r.status, problem: (r.problem as MtaHooksProblem | undefined) ?? null, retryAfterMs: null }
    },
    close() {
      fail(new TransportError('closed'))
    },
  }
}
