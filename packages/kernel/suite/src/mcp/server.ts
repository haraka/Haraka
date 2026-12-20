import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Cancellable, Logger, SessionId } from 'haraka/core'
import {
  ErrorCode,
  isObject,
  type JsonRpcRequest,
  type JsonRpcResponse,
  LEGACY_VERSIONS,
  McpError,
  META,
  MODERN_VERSIONS,
  RateLimitError,
  ScopeError,
  SUPPORTED_VERSIONS,
  errorResponse,
} from './protocol.ts'
import { validate } from './schema.ts'
import {
  type Caller,
  HISTORY_NOTES,
  type Scope,
  type Tool,
  type ToolContext,
  ToolError,
  type ToolLimits,
} from './tools.ts'

export interface McpServerOptions {
  readonly name: string
  readonly version: string
  readonly instructions?: string
  readonly tools: readonly Tool[]
  /** Scopes this install offers (mcp.ini `scopes`); tools of other scopes are never listed or run. */
  readonly scopes: ReadonlySet<Scope>
  readonly log: Logger
  readonly limits: ToolLimits
  /** tools/call per caller per minute; 0 = unlimited. */
  readonly callsPerMinute: number
  /** HMAC key for MRTR requestState; default a random key per process (state then fails after a restart). */
  readonly stateKey?: Uint8Array
  readonly now?: () => number
}

/** How the transport received a message. */
export interface Received {
  /** The version the transport saw: the HTTP `MCP-Protocol-Version` header, or the stdio session's. */
  readonly version?: string
  readonly signal?: Cancellable
}

export interface McpServer {
  /** The tools `caller` may see, in name order (2026-07-28: deterministic). */
  toolsFor(caller: Caller): readonly Tool[]
  /** One JSON-RPC message; null for a notification. Throws ScopeError and RateLimitError for the transport to map. */
  handle(message: JsonRpcRequest, caller: Caller, received?: Received): Promise<JsonRpcResponse | null>
}

const STATE_TTL_MS = 10 * 60_000
const MAX_REDEEMED = 10_000
const LIST_TTL_MS = 5 * 60_000

const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('base64url')

export function createMcpServer(opts: McpServerOptions): McpServer {
  const now = opts.now ?? Date.now
  const stateKey = opts.stateKey ?? randomBytes(32)
  const tools = [...opts.tools].filter((t) => opts.scopes.has(t.scope)).sort((a, b) => a.name.localeCompare(b.name))
  const byName = new Map(tools.map((t) => [t.name, t]))
  const windows = new Map<string, { start: number; count: number }>()
  let sweepAt = 0
  /** requestState already redeemed (send confirmation must not replay), until it expires. */
  const redeemed = new Map<string, number>()
  const serverInfo = { name: opts.name, version: opts.version }

  const toolsFor = (caller: Caller) => tools.filter((t) => caller.scopes.has(t.scope))
  const describe = (t: Tool, caller: Caller) =>
    t.history && caller.historyDays !== undefined
      ? `${t.description} ${HISTORY_NOTES[t.history](caller.historyDays)}`
      : t.description

  function rateLimit(caller: Caller) {
    if (opts.callsPerMinute <= 0) return
    const t = now()
    const w = windows.get(caller.id)
    if (!w || t - w.start >= 60_000) {
      // only ended windows go (dropping a live one would give its caller a fresh minute), in a sweep at most a minute
      if (windows.size > 10_000 && t >= sweepAt) {
        for (const [id, open] of windows) if (t - open.start >= 60_000) windows.delete(id)
        sweepAt = t + 60_000
      }
      windows.set(caller.id, { start: t, count: 1 })
      return
    }
    if (w.count >= opts.callsPerMinute) throw new RateLimitError(w.start + 60_000 - t)
    w.count++
  }

  function sealState(caller: Caller, tool: string, args: unknown, state: unknown): string {
    const payload = Buffer.from(
      JSON.stringify({
        a: caller.account,
        t: tool,
        d: digest(args),
        e: now() + STATE_TTL_MS,
        n: randomBytes(9).toString('base64url'),
        s: state,
      }),
    ).toString('base64url')
    return `${payload}.${createHmac('sha256', stateKey).update(payload).digest('base64url')}`
  }

  /** MRTR §Server Requirements 4–5: integrity, principal, expiry and request binding; single use. */
  function openState(caller: Caller, tool: string, args: unknown, sealed: string): unknown {
    const [payload = '', mac = ''] = sealed.split('.')
    const want = createHmac('sha256', stateKey).update(payload).digest()
    const got = Buffer.from(mac, 'base64url')
    const bad = () => new McpError(ErrorCode.invalidParams, 'requestState is invalid or expired')
    if (got.length !== want.length || !timingSafeEqual(got, want)) throw bad()
    const p = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      a: string
      t: string
      d: string
      e: number
      n: string
      s: unknown
    }
    if (p.a !== caller.account || p.t !== tool || p.d !== digest(args) || p.e < now() || redeemed.has(p.n)) throw bad()
    for (const [n, e] of redeemed) if (e < now()) redeemed.delete(n)
    // every entry left is live, and dropping one would let its state replay
    if (redeemed.size >= MAX_REDEEMED)
      throw new RateLimitError(Math.min(...redeemed.values()) - now() + 1, 'too many confirmations; retry later')
    redeemed.set(p.n, p.e)
    return p.s
  }

  /** Which era a request belongs to (2026-07-28 `_meta`, or legacy), refusing unsupported versions. */
  function era(message: JsonRpcRequest, received: Received): { modern: boolean; meta: Record<string, unknown> } {
    const meta = isObject(message.params?._meta) ? message.params._meta : {}
    const declared = meta[META.protocolVersion]
    if (typeof declared === 'string') {
      if (!(MODERN_VERSIONS as readonly string[]).includes(declared))
        throw new McpError(ErrorCode.unsupportedVersion, 'Unsupported protocol version', {
          supported: SUPPORTED_VERSIONS,
          requested: declared,
        })
      return { modern: true, meta }
    }
    const version = received.version ?? LEGACY_VERSIONS[0]
    if (!SUPPORTED_VERSIONS.includes(version))
      throw new McpError(ErrorCode.unsupportedVersion, 'Unsupported protocol version', {
        supported: SUPPORTED_VERSIONS,
        requested: version,
      })
    if ((MODERN_VERSIONS as readonly string[]).includes(version) && message.method !== 'initialize')
      throw new McpError(ErrorCode.headerMismatch, `_meta["${META.protocolVersion}"] is required for ${version}`)
    return { modern: false, meta }
  }

  const capabilities = { tools: { listChanged: false } }

  async function callTool(
    params: Record<string, unknown>,
    caller: Caller,
    meta: Record<string, unknown>,
    modern: boolean,
    received: Received,
  ): Promise<Record<string, unknown>> {
    const name = params.name
    if (typeof name !== 'string') throw new McpError(ErrorCode.invalidParams, 'name is required')
    const tool = byName.get(name)
    if (!tool) throw new McpError(ErrorCode.invalidParams, `unknown tool ${name}`)
    const args = params.arguments ?? {}
    const log = opts.log.child({ conn_id: `mcp-${randomBytes(6).toString('hex')}` as SessionId, origin: 'mcp' })
    const started = now()
    const audit = (outcome: string, detail = '') =>
      log.info(
        `mcp call tool=${tool.name} scope=${tool.scope} account=${caller.account} client=${JSON.stringify(caller.client)} outcome=${outcome} ms=${now() - started}${detail ? ` ${detail}` : ''}`,
      )
    if (!caller.scopes.has(tool.scope)) {
      audit('refused', 'reason=scope')
      throw new ScopeError(tool.scope)
    }
    try {
      rateLimit(caller)
    } catch (err) {
      audit('refused', 'reason=rate')
      throw err
    }
    const errorResult = (message: string) => ({ content: [{ type: 'text', text: message }], isError: true })
    const problems = validate(tool.inputSchema, args)
    if (problems.length) {
      audit('error', 'reason=arguments')
      return errorResult(`Invalid arguments: ${problems.join('; ')}`)
    }
    let input: ToolContext['input'] = null
    if (modern && typeof params.requestState === 'string') {
      const state = openState(caller, tool.name, args, params.requestState)
      input = { responses: isObject(params.inputResponses) ? params.inputResponses : {}, state }
    }
    const clientCaps = meta[META.clientCapabilities]
    const ctx: ToolContext = {
      caller,
      log,
      ...(received.signal ? { signal: received.signal } : {}),
      limits: opts.limits,
      now,
      canElicit: modern && isObject(clientCaps) && isObject(clientCaps.elicitation),
      input,
    }
    try {
      const result = await tool.run(args as Record<string, unknown>, ctx)
      if (result.kind === 'input') {
        audit('input_required')
        return {
          resultType: 'input_required',
          inputRequests: result.requests,
          requestState: sealState(caller, tool.name, args, result.state),
        }
      }
      audit('ok')
      return {
        content: [{ type: 'text', text: result.text ?? JSON.stringify(result.structured) }],
        structuredContent: result.structured,
        isError: false,
      }
    } catch (err) {
      if (err instanceof ToolError) {
        audit('error', `reason=${JSON.stringify(err.message)}`)
        return errorResult(err.message)
      }
      if (err instanceof McpError) {
        audit('error', `code=${err.code}`)
        throw err
      }
      log.error(`mcp tool ${tool.name} failed`, err as Error)
      audit('error', 'reason=internal')
      return errorResult('internal error')
    }
  }

  async function handle(
    message: JsonRpcRequest,
    caller: Caller,
    received: Received = {},
  ): Promise<JsonRpcResponse | null> {
    const id = message.id ?? null
    if (message.id === undefined) return null
    try {
      const { modern, meta } = era(message, received)
      const params = message.params ?? {}
      const done = (result: Record<string, unknown>): JsonRpcResponse => ({
        jsonrpc: '2.0',
        id,
        result: modern ? { resultType: 'complete', ...result, _meta: { [META.serverInfo]: serverInfo } } : result,
      })
      const cached = (result: Record<string, unknown>, scope: 'public' | 'private', ttlMs = LIST_TTL_MS) =>
        modern ? { ...result, ttlMs, cacheScope: scope } : result
      switch (message.method) {
        case 'initialize': {
          const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
          const legacy = LEGACY_VERSIONS as readonly string[]
          return done({
            protocolVersion: legacy.includes(asked) ? asked : LEGACY_VERSIONS[0],
            capabilities,
            serverInfo,
            ...(opts.instructions ? { instructions: opts.instructions } : {}),
          })
        }
        case 'server/discover':
          return done(
            cached(
              {
                supportedVersions: SUPPORTED_VERSIONS,
                capabilities,
                ...(opts.instructions ? { instructions: opts.instructions } : {}),
              },
              'public',
            ),
          )
        case 'ping':
          if (modern) throw new McpError(ErrorCode.methodNotFound, 'ping was removed in 2026-07-28')
          return done({})
        case 'tools/list':
          return done(
            cached(
              {
                tools: toolsFor(caller).map((t) => ({
                  name: t.name,
                  title: t.title,
                  description: describe(t, caller),
                  inputSchema: t.inputSchema,
                  annotations: { title: t.title, ...t.annotations },
                })),
              },
              'private',
            ),
          )
        case 'tools/call':
          return done(await callTool(params, caller, meta, modern, received))
        default:
          throw new McpError(ErrorCode.methodNotFound, `method not found: ${message.method}`)
      }
    } catch (err) {
      if (err instanceof ScopeError || err instanceof RateLimitError) throw err
      if (err instanceof McpError) return errorResponse(id, err)
      throw err
    }
  }

  return { toolsFor, handle }
}
