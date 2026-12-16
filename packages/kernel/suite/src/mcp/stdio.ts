import { createInterface } from 'node:readline'
import { createLogger, textSink } from 'haraka/core'
import { type AdminFetch, operatorTools } from './operator.ts'
import { ErrorCode, errorResponse, type JsonRpcRequest, LEGACY_VERSIONS, McpError, parseMessage } from './protocol.ts'
import { createMcpServer } from './server.ts'
import type { Caller } from './tools.ts'
import { VERSION } from './version.ts'

export interface StdioOptions {
  /** The running server's base URL (`http://127.0.0.1:8080`). */
  readonly url: string
  /** Bearer for the admin API: an operator's session token (`POST /auth/token`) or the http.ini admin token. */
  readonly token?: string
  /**
   * The password `token`'s session signed in with: a change to the operator's own credentials re-authenticates the
   * session with it (`POST /auth/reauth`), as the local operator holding it counts as the CLI.
   */
  readonly password?: string
  /** Who the audit lines name (the signed-in operator); default `operator`. */
  readonly account?: string
  readonly input: NodeJS.ReadableStream
  readonly output: { write(text: string): unknown }
  /** Log lines (the audit trail); stdout carries only protocol messages. */
  readonly errors: { write(text: string): unknown }
  readonly fetch?: typeof fetch
}

/**
 * `haraka mcp`: the operator tools over stdio (newline-delimited JSON-RPC). No OAuth on stdio (MCP authorization:
 * credentials come from the environment); every tool calls the running server's admin API with `token`.
 */
export async function runMcpStdio(opts: StdioOptions): Promise<number> {
  const operator: Caller = {
    id: 'stdio',
    account: opts.account ?? 'operator',
    principal: null,
    scopes: new Set(['admin']),
    client: 'stdio',
    // the admin API's own session proves the operator here
    authAt: null,
  }
  const doFetch = opts.fetch ?? fetch
  const base = opts.url.replace(/\/$/, '')
  const send = (path: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    if (opts.token) headers.set('authorization', `Bearer ${opts.token}`)
    return doFetch(`${base}${path}`, { ...init, headers })
  }
  const admin: AdminFetch = async (path, init) => {
    const res = await send(`/api/v1${path}`, init)
    if (res.status !== 403 || opts.password === undefined) return res
    const problem = (await res
      .clone()
      .json()
      .catch(() => null)) as { type?: string } | null
    if (problem?.type !== 'reauth-required') return res
    const reauth = await send('/auth/reauth', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: opts.password }),
    })
    await reauth.body?.cancel()
    return reauth.ok ? send(`/api/v1${path}`, init) : res
  }
  const log = createLogger(
    { sinks: [textSink((l) => void opts.errors.write(`${l}\n`))], level: 'info' },
    { scope: 'admin' },
  )
  const server = createMcpServer({
    name: 'haraka-operator',
    version: VERSION,
    instructions: 'Operate a Haraka mail server: queue, health, DNS doctor, accounts, delivery results.',
    tools: operatorTools(admin),
    scopes: new Set(['admin']),
    log,
    limits: { maxResults: 100, maxBodyChars: 20_000 },
    callsPerMinute: 0,
  })
  // legacy clients name their version once, in initialize; later requests carry none
  let version: string | undefined
  const write = (message: unknown) => void opts.output.write(`${JSON.stringify(message)}\n`)
  const handle = async (line: string) => {
    let message: JsonRpcRequest
    try {
      message = parseMessage(JSON.parse(line))
    } catch (err) {
      write(errorResponse(null, err instanceof McpError ? err : new McpError(ErrorCode.parse, 'parse error')))
      return
    }
    const response = await server.handle(message, operator, version === undefined ? {} : { version })
    if (response && message.method === 'initialize' && 'result' in response)
      version = String(response.result.protocolVersion ?? LEGACY_VERSIONS[0])
    if (response) write(response)
  }
  let queue = Promise.resolve()
  for await (const line of createInterface({ input: opts.input, crlfDelay: Number.POSITIVE_INFINITY })) {
    if (!line.trim()) continue
    queue = queue.then(() => handle(line))
  }
  await queue
  return 0
}
