import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import type { TLSSocket } from 'node:tls'
import type {
  DiscoveryDocument,
  HookRequest,
  JsonPatchOperation,
  MtaHooksErrorCode,
  Registration,
  RegistrationRequest,
} from '@haraka/core'

/** GTUBE, built at run time so this file is no test signature itself. */
const GTUBE = `XJS*C4JDBQADN1.NSBN3*2IDNEN*GTUBE-${'STANDARD-ANTI-UBE-TEST-EMAIL'}*C.34X`

export type ScanResult =
  | readonly JsonPatchOperation[]
  | { readonly status: number; readonly code: MtaHooksErrorCode; readonly retryAfter?: number }
  | 'hang'

export type Scan = (request: HookRequest, registration: Registration) => ScanResult

/**
 * The reference policy: GTUBE in the message is rejected 550 5.7.1, a recipient `blocked@…` is rejected at RCPT,
 * other messages get an `X-Reference-Scanner` field on top and `ext["org.example.reference"]`.
 */
export const referenceScan: Scan = (request) => {
  if (request.stage === 'rcpt') {
    const rcpt = request.envelope?.to.at(-1)
    if (rcpt?.address.startsWith('blocked@'))
      return [
        { op: 'replace', path: '/action', value: 'reject' },
        { op: 'replace', path: '/response', value: { code: 550, enhancedCode: '5.1.1', message: 'Blocked recipient' } },
      ]
    return []
  }
  if (request.stage !== 'data') return []
  const raw = typeof request.rawMessage === 'string' ? Buffer.from(request.rawMessage, 'base64').toString() : ''
  if (raw.includes(GTUBE))
    return [
      { op: 'replace', path: '/action', value: 'reject' },
      { op: 'replace', path: '/response', value: { code: 550, enhancedCode: '5.7.1', message: 'Spam detected' } },
    ]
  return [
    { op: 'add', path: '/message/headers/0', value: { name: 'X-Reference-Scanner', value: ' clean' } },
    { op: 'add', path: '/ext/org.example.reference', value: { scanned: true } },
  ]
}

export interface ReferenceScannerOptions {
  readonly token?: string
  readonly scan?: Scan
  /** Registration lifetime; null for none. */
  readonly expiresInMs?: number | null
  /** Alters the confirmed registration (narrow it, or widen it to test refusal). */
  readonly confirm?: (requested: RegistrationRequest) => RegistrationRequest
  readonly path?: string
  /** HTTPS on `localhost`; with `clientCa` a verified client certificate replaces the bearer token. */
  readonly tls?: { readonly key: string; readonly cert: string; readonly clientCa?: string }
}

interface Recorded {
  readonly registration: string
  readonly requestId: string
  readonly context: string
  readonly request: HookRequest
}

const problem = (status: number, code: MtaHooksErrorCode) => ({
  type: 'about:blank',
  status,
  title: http.STATUS_CODES[status] ?? 'Error',
  code,
})

/**
 * A small MTA Hooks scanner (draft-degennaro-mta-hooks-02): discovery, registration (POST, GET, DELETE), hook
 * requests answered with a JSON Patch, Problem Details errors, over HTTP, or the same objects as NDJSON lines on a
 * unix socket (`path`).
 */
export async function startReferenceScanner(options: ReferenceScannerOptions = {}) {
  const token = options.token ?? 'reference-token'
  const scan = options.scan ?? referenceScan
  const registrations = new Map<string, Registration>()
  const hooks: Recorded[] = []
  const deleted: string[] = []
  const userAgents = new Set<string>()
  let n = 0

  function register(req: RegistrationRequest): Registration {
    const id = `reg-${++n}`
    const confirmed = options.confirm?.(req) ?? req
    const ttl = options.expiresInMs === undefined ? null : options.expiresInMs
    const reg: Registration = {
      id,
      expiresAt: ttl === null ? null : new Date(Date.now() + ttl).toISOString(),
      hookEndpoint: `/v1/hooks/${id}`,
      serialization: confirmed.serialization,
      subscriptions: confirmed.subscriptions,
    }
    registrations.set(id, reg)
    return reg
  }

  /** One hook call: the patch (200/204) or a problem. */
  async function hook(
    id: string,
    requestId: string,
    context: string,
    request: HookRequest,
  ): Promise<{ status: number; body: unknown } | 'hang'> {
    const reg = registrations.get(id)
    if (reg === undefined) return { status: 404, body: problem(404, 'REGISTRATION_NOT_FOUND') }
    hooks.push({ registration: id, requestId, context, request })
    const out = scan(request, reg)
    if (out === 'hang') return 'hang'
    if ('status' in out) return { status: out.status, body: problem(out.status, out.code) }
    return out.length === 0 ? { status: 204, body: null } : { status: 200, body: out }
  }

  const sockets = new Set<net.Socket>()
  let server: net.Server
  if (options.path !== undefined) {
    server = net.createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.setEncoding('utf8')
      let buf = ''
      socket.on('data', async (d: string) => {
        buf += d
        for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
          const line = JSON.parse(buf.slice(0, nl)) as Record<string, unknown> & { id: string; type: string }
          buf = buf.slice(nl + 1)
          if (line.type === 'register') {
            socket.write(
              `${JSON.stringify({ id: line.id, status: 201, registration: register(line.registration as RegistrationRequest) })}\n`,
            )
          } else if (line.type === 'deregister') {
            registrations.delete(line.registration as string)
            deleted.push(line.registration as string)
            socket.write(`${JSON.stringify({ id: line.id, status: 204 })}\n`)
          } else {
            const out = await hook(
              line.registration as string,
              line.requestId as string,
              line.context as string,
              line.request as HookRequest,
            )
            if (out === 'hang') continue
            const reply = out.status === 200 ? { patch: out.body } : out.status === 204 ? {} : { problem: out.body }
            socket.write(`${JSON.stringify({ id: line.id, status: out.status, ...reply })}\n`)
          }
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(options.path, resolve))
  } else {
    const handler: http.RequestListener = async (req, res) => {
      if (req.headers['user-agent'] !== undefined) userAgents.add(req.headers['user-agent'])
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const body = Buffer.concat(chunks).toString()
      const url = new URL(req.url ?? '/', 'http://scanner')
      const send = (status: number, json: unknown, headers: Record<string, string> = {}) => {
        const type =
          status >= 400
            ? 'application/problem+json'
            : status === 200 && url.pathname.startsWith('/v1/hooks/')
              ? 'application/json-patch+json'
              : 'application/json'
        res.writeHead(status, json === null ? headers : { 'content-type': type, ...headers })
        res.end(json === null ? undefined : JSON.stringify(json))
      }
      if (req.method === 'GET' && url.pathname === '/.well-known/mta-hooks') {
        const doc: DiscoveryDocument = {
          version: '1.0',
          registration: '/v1/registrations',
          serialization: ['application/json'],
          stages: ['connect', 'ehlo', 'mail', 'rcpt', 'data'],
          properties: ['/session', '/envelope', '/message', '/rawMessage', '/senderAuth', '/ext/org.example.reference'],
          grants: [
            { path: '/action' },
            { path: '/response' },
            { path: '/message/headers' },
            { path: '/ext/org.example.reference' },
          ],
          maxMessageSize: 10 << 20,
          timeoutMs: 1000,
        }
        return send(200, doc)
      }
      const certified = options.tls?.clientCa !== undefined && (req.socket as TLSSocket).authorized
      if (!certified && req.headers.authorization !== `Bearer ${token}`) {
        return send(401, problem(401, req.headers.authorization ? 'INVALID_CREDENTIALS' : 'AUTHENTICATION_REQUIRED'), {
          'www-authenticate': 'Bearer',
        })
      }
      if (req.method === 'POST' && url.pathname === '/v1/registrations') {
        const reg = register(JSON.parse(body) as RegistrationRequest)
        return send(201, reg, { location: `/v1/registrations/${reg.id}` })
      }
      const regMatch = /^\/v1\/registrations\/([^/]+)$/.exec(url.pathname)
      if (regMatch) {
        const id = regMatch[1] as string
        const reg = registrations.get(id)
        if (reg === undefined) return send(404, problem(404, 'REGISTRATION_NOT_FOUND'))
        if (req.method === 'GET') return send(200, reg)
        registrations.delete(id)
        deleted.push(id)
        return send(204, null)
      }
      const hookMatch = /^\/v1\/hooks\/([^/]+)$/.exec(url.pathname)
      if (req.method === 'POST' && hookMatch) {
        const id = req.headers['mta-hooks-registration']
        const requestId = req.headers['mta-hooks-request-id']
        if (typeof requestId !== 'string') return send(400, problem(400, 'MISSING_REQUEST_ID'))
        if (id !== hookMatch[1]) return send(403, problem(403, 'REGISTRATION_MISMATCH'))
        const out = await hook(
          id as string,
          requestId,
          String(req.headers['mta-hooks-context'] ?? ''),
          JSON.parse(body),
        )
        if (out === 'hang') return
        return send(out.status, out.status === 204 ? null : out.body)
      }
      send(404, problem(404, 'INVALID_REQUEST'))
    }
    const tls = options.tls
    server =
      tls === undefined
        ? http.createServer(handler)
        : https.createServer(
            {
              key: tls.key,
              cert: tls.cert,
              ...(tls.clientCa === undefined ? {} : { ca: tls.clientCa, requestCert: true, rejectUnauthorized: true }),
            },
            handler,
          )
    await new Promise<void>((resolve) => server.listen(0, tls === undefined ? '127.0.0.1' : 'localhost', resolve))
  }
  const port = options.path === undefined ? (server.address() as net.AddressInfo).port : 0
  const base = options.tls === undefined ? `http://127.0.0.1:${port}` : `https://localhost:${port}`
  return {
    url: base,
    discovery: `${base}/.well-known/mta-hooks`,
    registrationUrl: `${base}/v1/registrations`,
    socket: options.path === undefined ? null : `unix:${options.path}`,
    token,
    registrations,
    hooks,
    deleted,
    /** The User-Agent of every HTTP request. */
    userAgents,
    /** Ends a registration, as an expiry or a scanner restart does: its hooks get 404. */
    forget: (id: string) => registrations.delete(id),
    close: async () => {
      for (const s of sockets) s.destroy()
      if (server instanceof http.Server || server instanceof https.Server) server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/**
 * `node conformance/external/reference-scanner.ts`: the reference scanner on an OS-chosen 127.0.0.1 port, or, when
 * Haraka runs it (`command =` in `[mtahooks.<label>]`), as NDJSON on the socket `HARAKA_MTAHOOKS_SOCKET` names.
 */
if (import.meta.main) {
  const socket = process.env.HARAKA_MTAHOOKS_SOCKET
  const s = await startReferenceScanner(socket ? { path: socket } : {})
  process.stdout.write(`[boot] MTA Hooks reference scanner on ${s.socket ?? s.discovery}\n`)
  process.once('SIGTERM', async () => {
    await s.close()
    process.exit(0)
  })
}
