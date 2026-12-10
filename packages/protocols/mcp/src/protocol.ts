/** MCP protocol constants and JSON-RPC shapes (modelcontextprotocol.io, revisions 2025-03-26 to 2026-07-28). */

/** The stateless revision: per-request `_meta`, `server/discover`, Multi Round-Trip Requests. */
export const MODERN_VERSIONS = ['2026-07-28'] as const
/** Revisions that open with `initialize` (the official SDK 1.x and most clients in 2026). */
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const
export const SUPPORTED_VERSIONS: readonly string[] = [...MODERN_VERSIONS, ...LEGACY_VERSIONS]
/** Streamable HTTP: a request without MCP-Protocol-Version is taken as this revision (2025-06-18 added the header). */
export const HEADERLESS_VERSION = '2025-03-26'

export const META = {
  protocolVersion: 'io.modelcontextprotocol/protocolVersion',
  clientCapabilities: 'io.modelcontextprotocol/clientCapabilities',
  clientInfo: 'io.modelcontextprotocol/clientInfo',
  serverInfo: 'io.modelcontextprotocol/serverInfo',
} as const

/** JSON-RPC 2.0 codes, MCP's reserved range (-32020…-32099), and Haraka's own (-32000…-32019). */
export const ErrorCode = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  headerMismatch: -32020,
  missingClientCapability: -32021,
  unsupportedVersion: -32022,
  insufficientScope: -32010,
  rateLimited: -32011,
} as const

export type JsonRpcId = string | number

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id?: JsonRpcId
  readonly method: string
  readonly params?: Record<string, unknown>
}

export type JsonRpcResponse =
  | { readonly jsonrpc: '2.0'; readonly id: JsonRpcId | null; readonly result: Record<string, unknown> }
  | {
      readonly jsonrpc: '2.0'
      readonly id: JsonRpcId | null
      readonly error: { readonly code: number; readonly message: string; readonly data?: unknown }
    }

export class McpError extends Error {
  readonly code: number
  readonly data: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.code = code
    this.data = data
  }
}

/** A tool needs a scope the token lacks: HTTP answers 403 `insufficient_scope` naming it (RFC 6750 §3.1). */
export class ScopeError extends McpError {
  readonly scope: string

  constructor(scope: string) {
    super(ErrorCode.insufficientScope, `this tool needs the ${scope} scope`, { scope })
    this.scope = scope
  }
}

export class RateLimitError extends McpError {
  readonly retryAfterMs: number

  constructor(retryAfterMs: number, message = 'rate limit exceeded') {
    super(ErrorCode.rateLimited, message, { retryAfterMs })
    this.retryAfterMs = retryAfterMs
  }
}

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** A single JSON-RPC request or notification; anything else is `invalidRequest`. */
export function parseMessage(body: unknown): JsonRpcRequest {
  if (!isObject(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string')
    throw new McpError(ErrorCode.invalidRequest, 'not a JSON-RPC 2.0 request')
  if (body.id !== undefined && typeof body.id !== 'string' && typeof body.id !== 'number')
    throw new McpError(ErrorCode.invalidRequest, 'id must be a string or a number')
  if (body.params !== undefined && !isObject(body.params))
    throw new McpError(ErrorCode.invalidRequest, 'params must be an object')
  return body as unknown as JsonRpcRequest
}

export const errorResponse = (id: JsonRpcId | null, err: McpError): JsonRpcResponse => ({
  jsonrpc: '2.0',
  id,
  error: { code: err.code, message: err.message, ...(err.data === undefined ? {} : { data: err.data }) },
})
