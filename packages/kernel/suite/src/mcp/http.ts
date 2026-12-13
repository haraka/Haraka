import { type Cancellable, hostTitle, type OwnHost, publicBase } from 'haraka/core'
import {
  ErrorCode,
  errorResponse,
  isObject,
  type JsonRpcRequest,
  type JsonRpcResponse,
  McpError,
  MODERN_VERSIONS,
  parseMessage,
  RateLimitError,
  ScopeError,
} from './protocol.ts'
import type { McpServer } from './server.ts'
import type { Caller } from './tools.ts'

export const MCP_PATH = '/mcp'
export const RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource'

/** Checks an access token for this resource (RFC 8707 audience); null = missing, expired, revoked or for another resource. */
export type BearerVerifier = (token: string, resource: string, signal?: Cancellable) => Promise<Caller | null>

export interface McpHttpOptions {
  readonly server: McpServer
  readonly verify: BearerVerifier
  /** Absolute base URL (`https://mail.example.com`) on a Host that is not `ownHost`; default each request's origin. */
  readonly publicUrl?: string
  /** The server's own host names: a request on one is its own resource, on its own origin (`publicBase`), which the
   * metadata names after the host. */
  readonly ownHost?: OwnHost
  /** The authorization server's issuer; default the base URL. */
  readonly issuer?: string
  /** Scopes the 401 challenge asks for and the resource metadata lists (MCP §Scope Selection Strategy). */
  readonly defaultScopes: readonly string[]
  /** Browser origins allowed besides the server's own (DNS rebinding defence, Streamable HTTP §Security). */
  readonly origins?: readonly string[]
  readonly maxBodyBytes: number
}

const JSON_TYPE = 'application/json'

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': JSON_TYPE, 'cache-control': 'no-store', ...headers },
  })

/** Streamable HTTP §Value Encoding: `=?base64?…?=` carries values that are not plain header-safe ASCII. */
export function decodeHeaderValue(value: string): string {
  const m = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(value)
  return m ? Buffer.from(m[1] as string, 'base64').toString('utf8') : value
}

async function readBody(request: Request, limit: number): Promise<string | null> {
  if (!request.body) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length
    if (size > limit) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** 2026-07-28 Streamable HTTP §Server Validation: the mirrored headers must match the body. */
function checkHeaders(request: Request, message: JsonRpcRequest): void {
  const version = request.headers.get('mcp-protocol-version')
  if (version === null || !(MODERN_VERSIONS as readonly string[]).includes(version)) return
  const mismatch = (what: string) => new McpError(ErrorCode.headerMismatch, `Header mismatch: ${what}`)
  const meta = isObject(message.params?._meta) ? message.params._meta : {}
  const declared = meta['io.modelcontextprotocol/protocolVersion']
  if (declared !== undefined && declared !== version)
    throw mismatch(`MCP-Protocol-Version ${version} does not match _meta ${String(declared)}`)
  const method = request.headers.get('mcp-method')
  if (method === null) throw mismatch('Mcp-Method is required')
  if (method !== message.method) throw mismatch(`Mcp-Method ${method} does not match ${message.method}`)
  if (message.method === 'tools/call' || message.method === 'prompts/get' || message.method === 'resources/read') {
    const name = request.headers.get('mcp-name')
    const body = message.params?.name ?? message.params?.uri
    if (name === null) throw mismatch('Mcp-Name is required')
    if (decodeHeaderValue(name) !== body) throw mismatch(`Mcp-Name does not match ${String(body)}`)
  }
}

export interface McpHttp {
  /** The MCP endpoint (`/mcp`). */
  handle(request: Request, signal?: Cancellable): Promise<Response>
  /** RFC 9728 metadata, at `/.well-known/oauth-protected-resource` and `…/mcp`. */
  metadata(request: Request): Promise<Response>
}

export function createMcpHttp(opts: McpHttpOptions): McpHttp {
  const allowed = new Set(opts.origins ?? [])
  const baseOf = (request: Request) => publicBase(request, opts.publicUrl, opts.ownHost)

  const corsFor = (request: Request): Record<string, string> => {
    const origin = request.headers.get('origin')
    return origin && allowed.has(origin)
      ? {
          'access-control-allow-origin': origin,
          'access-control-allow-headers':
            'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id',
          'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-expose-headers': 'WWW-Authenticate',
          vary: 'Origin',
        }
      : {}
  }

  const challenge = (base: string, extra: Record<string, string>) => {
    const params = { resource_metadata: `${base}${RESOURCE_METADATA_PATH}${MCP_PATH}`, ...extra }
    return `Bearer ${Object.entries(params)
      .map(([k, v]) => `${k}="${v.replaceAll('"', "'")}"`)
      .join(', ')}`
  }

  async function handle(request: Request, signal?: Cancellable): Promise<Response> {
    const base = await baseOf(request)
    const origin = request.headers.get('origin')
    const cors = corsFor(request)
    if (origin !== null && origin !== new URL(base).origin && !allowed.has(origin))
      return jsonResponse(errorResponse(null, new McpError(ErrorCode.invalidRequest, 'origin not allowed')), 403)
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })
    if (request.method !== 'POST')
      return new Response(null, { status: 405, headers: { allow: 'POST, OPTIONS', ...cors } })

    const authorization = request.headers.get('authorization') ?? ''
    const token = /^Bearer\s+(\S+)$/i.exec(authorization)?.[1]
    const caller = token ? await opts.verify(token, `${base}${MCP_PATH}`, signal) : null
    if (!caller) {
      const scope = { scope: opts.defaultScopes.join(' ') }
      return jsonResponse({ error: token ? 'invalid_token' : 'unauthorized' }, 401, {
        'www-authenticate': challenge(base, token ? { error: 'invalid_token', ...scope } : scope),
        ...cors,
      })
    }

    const fail = (status: number, err: McpError, id: JsonRpcResponse['id'] = null, headers = {}) =>
      jsonResponse(errorResponse(id, err), status, { ...cors, ...headers })
    const text = await readBody(request, opts.maxBodyBytes)
    if (text === null) return fail(413, new McpError(ErrorCode.invalidRequest, 'request too large'))
    let message: JsonRpcRequest
    try {
      message = parseMessage(JSON.parse(text))
    } catch (err) {
      if (err instanceof McpError) return fail(400, err)
      return fail(400, new McpError(ErrorCode.parse, 'parse error'))
    }
    const id = message.id ?? null
    const version = request.headers.get('mcp-protocol-version') ?? undefined
    const modern = version !== undefined && (MODERN_VERSIONS as readonly string[]).includes(version)
    try {
      checkHeaders(request, message)
      const response = await opts.server.handle(message, caller, {
        ...(version === undefined ? {} : { version }),
        ...(signal ? { signal } : {}),
      })
      if (response === null) return new Response(null, { status: 202, headers: cors })
      if ('error' in response) {
        const code = response.error.code
        const status =
          code === ErrorCode.unsupportedVersion || code === ErrorCode.headerMismatch
            ? 400
            : modern && code === ErrorCode.methodNotFound
              ? 404
              : 200
        return jsonResponse(response, status, cors)
      }
      return jsonResponse(response, 200, cors)
    } catch (err) {
      if (err instanceof ScopeError)
        return fail(403, err, id, {
          'www-authenticate': challenge(base, {
            error: 'insufficient_scope',
            scope: err.scope,
            error_description: err.message,
          }),
        })
      if (err instanceof RateLimitError)
        return fail(429, err, id, { 'retry-after': String(Math.ceil(err.retryAfterMs / 1000)) })
      if (err instanceof McpError) return fail(400, err, id)
      throw err
    }
  }

  async function metadata(request: Request): Promise<Response> {
    const base = await baseOf(request)
    return jsonResponse(
      {
        resource: `${base}${MCP_PATH}`,
        authorization_servers: [opts.issuer?.replace(/\/$/, '') || base],
        scopes_supported: opts.defaultScopes,
        bearer_methods_supported: ['header'],
        resource_name: await hostTitle(request, opts.ownHost, 'Haraka MCP'),
      },
      200,
      { 'access-control-allow-origin': '*', 'cache-control': 'max-age=3600' },
    )
  }

  return { handle, metadata }
}
