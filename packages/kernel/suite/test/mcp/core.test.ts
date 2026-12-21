import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createLogger, textSink } from 'haraka/core'
import { createMcpHttp, decodeHeaderValue } from '../../src/mcp/http.ts'
import { ErrorCode, McpError, parseMessage, RateLimitError, ScopeError } from '../../src/mcp/protocol.ts'
import { validate } from '../../src/mcp/schema.ts'
import { createMcpServer } from '../../src/mcp/server.ts'
import { complete, expandScopes, type Tool, ToolError } from '../../src/mcp/tools.ts'
import { ALL_SCOPES, caller } from './support.ts'

const logs: string[] = []
const log = createLogger({ sinks: [textSink((l) => logs.push(l))], level: 'info' }, { scope: 'boot' })

const echo: Tool = {
  name: 'echo',
  title: 'Echo',
  description: 'echo',
  scope: 'mail:read',
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: { type: 'object', properties: { text: { type: 'string', maxLength: 5 } }, additionalProperties: false },
  async run(args) {
    if (args.text === 'boom') throw new Error('kaput')
    if (args.text === 'tool') throw new ToolError('tool says no')
    if (args.text === 'mcp') throw new McpError(ErrorCode.invalidParams, 'bad')
    if (args.text === 'ask')
      return { kind: 'input', requests: { q: { method: 'elicitation/create', params: {} } }, state: { n: 1 } }
    return complete({ text: args.text ?? null, input: null }, args.text === 'txt' ? 'plain' : undefined)
  },
}
const asker: Tool = {
  ...echo,
  name: 'state',
  async run(_args, ctx) {
    return complete({ input: ctx.input, canElicit: ctx.canElicit })
  },
}
const admin: Tool = { ...echo, name: 'admin_tool', scope: 'admin' }

let now = 1_000_000
const make = (o: Partial<Parameters<typeof createMcpServer>[0]> = {}) =>
  createMcpServer({
    name: 't',
    version: '1',
    instructions: 'use it',
    tools: [echo, asker, admin],
    scopes: new Set(ALL_SCOPES),
    log,
    limits: { maxResults: 5, maxBodyChars: 100 },
    callsPerMinute: 0,
    now: () => now,
    ...o,
  })
const MODERN = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' }
let id = 1
const req = (method: string, params?: Record<string, unknown>) => ({
  jsonrpc: '2.0' as const,
  id: id++,
  method,
  ...(params ? { params } : {}),
})
// biome-ignore lint/suspicious/noExplicitAny: tests walk results freely
const result = (r: unknown): any => (r as { result: unknown }).result
// biome-ignore lint/suspicious/noExplicitAny: tests walk errors freely
const error = (r: unknown): any => (r as { error: unknown }).error

describe('server core', () => {
  const reader = caller(['mail:read'])

  it('answers legacy initialize, ping and tools/list', async () => {
    const s = make()
    const init = result(await s.handle(req('initialize', { protocolVersion: '2025-06-18', capabilities: {} }), reader))
    assert.equal(init.protocolVersion, '2025-06-18')
    assert.equal(init.serverInfo.name, 't')
    assert.equal(init.instructions, 'use it')
    assert.equal(init.resultType, undefined)
    const unknownVersion = result(await s.handle(req('initialize', { protocolVersion: '2099-01-01' }), reader))
    assert.equal(unknownVersion.protocolVersion, '2025-11-25')
    assert.deepEqual(result(await s.handle(req('ping'), reader)), {})
    const tools = result(await s.handle(req('tools/list'), reader)).tools
    assert.deepEqual(
      tools.map((t: { name: string }) => t.name),
      ['echo', 'state'],
    )
    assert.equal(tools[0].annotations.title, 'Echo')
    assert.equal(await s.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }, reader), null)
    assert.equal(error(await s.handle(req('nope'), reader)).code, ErrorCode.methodNotFound)
  })

  it('serves modern requests with resultType, cache hints and serverInfo; refuses ping', async () => {
    const s = make({ instructions: '' })
    const d = result(await s.handle(req('server/discover', { _meta: MODERN }), reader))
    assert.equal(d.resultType, 'complete')
    assert.equal(d.cacheScope, 'public')
    assert.equal(d.instructions, undefined)
    assert.equal(error(await s.handle(req('ping', { _meta: MODERN }), reader)).code, ErrorCode.methodNotFound)
    const bad = error(
      await s.handle(req('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2030-01-01' } }), reader),
    )
    assert.equal(bad.code, ErrorCode.unsupportedVersion)
    assert.equal(
      error(await s.handle(req('tools/list'), reader, { version: '1999-01-01' })).code,
      ErrorCode.unsupportedVersion,
    )
    assert.equal(
      error(await s.handle(req('tools/list'), reader, { version: '2026-07-28' })).code,
      ErrorCode.headerMismatch,
    )
    assert.equal(
      result(await s.handle(req('initialize'), reader, { version: '2026-07-28' })).protocolVersion,
      '2025-11-25',
    )
  })

  it('runs tools: validation, tool errors, internal errors, text, scope and unknown tools', async () => {
    const s = make()
    assert.deepEqual(
      result(await s.handle(req('tools/call', { name: 'echo', arguments: { text: 'hi' } }), reader)).structuredContent,
      { text: 'hi', input: null },
    )
    assert.equal(
      result(await s.handle(req('tools/call', { name: 'echo', arguments: { text: 'txt' } }), reader)).content[0].text,
      'plain',
    )
    const invalid = result(
      await s.handle(req('tools/call', { name: 'echo', arguments: { text: 'too long', x: 1 } }), reader),
    )
    assert.equal(invalid.isError, true)
    assert.match(invalid.content[0].text, /longer than 5.*unknown property/)
    assert.equal(
      result(await s.handle(req('tools/call', { name: 'echo', arguments: { text: 'tool' } }), reader)).content[0].text,
      'tool says no',
    )
    assert.equal(
      result(await s.handle(req('tools/call', { name: 'echo', arguments: { text: 'boom' } }), reader)).content[0].text,
      'internal error',
    )
    assert.equal(
      error(await s.handle(req('tools/call', { name: 'echo', arguments: { text: 'mcp' } }), reader)).code,
      ErrorCode.invalidParams,
    )
    assert.equal(error(await s.handle(req('tools/call', { name: 'nope' }), reader)).code, ErrorCode.invalidParams)
    assert.equal(error(await s.handle(req('tools/call', {}), reader)).code, ErrorCode.invalidParams)
    await assert.rejects(s.handle(req('tools/call', { name: 'admin_tool' }), reader), ScopeError)
    assert.ok(logs.some((l) => l.includes('tool=echo') && l.includes('outcome=error') && l.includes('reason=internal')))
    assert.ok(logs.some((l) => l.includes('mcp tool echo failed')))
  })

  it('drops tools of scopes the install does not offer', async () => {
    const s = make({ scopes: new Set(['admin']) })
    assert.deepEqual(
      s.toolsFor(caller(['admin', 'mail:read'])).map((t) => t.name),
      ['admin_tool'],
    )
  })

  it('limits calls per caller per minute', async () => {
    const s = make({ callsPerMinute: 2 })
    const call = () => s.handle(req('tools/call', { name: 'echo', arguments: {} }), reader)
    await call()
    await call()
    await assert.rejects(call(), (e: unknown) => e instanceof RateLimitError && e.retryAfterMs === 60_000)
    await s.handle(req('tools/call', { name: 'echo', arguments: {} }), caller(['mail:read'], undefined, 'grant-2'))
    now += 60_000
    await call()
    assert.ok(logs.some((l) => l.includes('reason=rate')))
  })

  it('keeps a caller limited while many other callers come and go', async () => {
    const s = make({ callsPerMinute: 1 })
    const call = (id: string) =>
      s.handle(req('tools/call', { name: 'echo', arguments: {} }), caller(['mail:read'], undefined, id))
    await call('busy')
    for (let i = 0; i <= 10_000; i++) await call(`other-${i}`)
    await assert.rejects(call('busy'), RateLimitError)
    now += 60_000
    await call('busy')
  })

  it('refuses a confirmation while every redeemed slot is live, so no redeemed state can replay', async () => {
    const s = make()
    const ask = async (requestState?: string) =>
      s.handle(
        req('tools/call', {
          name: 'echo',
          arguments: { text: 'ask' },
          _meta: MODERN,
          ...(requestState && { requestState }),
        }),
        reader,
      )
    const states: string[] = []
    for (let i = 0; i <= 10_000; i++) states.push(result(await ask()).requestState)
    for (const state of states.slice(0, 10_000)) assert.equal(error(await ask(state)), undefined)
    now += 60_000
    await assert.rejects(
      ask(states[10_000]),
      (e: unknown) => e instanceof RateLimitError && e.retryAfterMs === 9 * 60_000 + 1,
    )
    assert.equal(error(await ask(states[0])).code, ErrorCode.invalidParams, 'the oldest stays single use')
    now += 9 * 60_000 + 1
    assert.equal(error(await ask(result(await ask()).requestState)), undefined, 'slots free as they expire')
  })

  it('round-trips integrity-protected requestState (MRTR) once, for the same caller and arguments', async () => {
    const s = make()
    const ask = result(
      await s.handle(req('tools/call', { name: 'echo', arguments: { text: 'ask' }, _meta: MODERN }), reader),
    )
    assert.equal(ask.resultType, 'input_required')
    const state = ask.requestState as string
    const retry = (o: Record<string, unknown>, who = reader) =>
      s.handle(
        req('tools/call', {
          name: 'state',
          arguments: { text: 'ask' },
          _meta: { ...MODERN, 'io.modelcontextprotocol/clientCapabilities': { elicitation: {} } },
          ...o,
        }),
        who,
      )
    // the state was minted for `echo`; `state` is another tool
    assert.equal(error(await retry({ requestState: state })).code, ErrorCode.invalidParams)
    const own = result(await s.handle(req('tools/call', { name: 'state', arguments: {}, _meta: MODERN }), reader))
    assert.equal(own.structuredContent.canElicit, false)
    const forState = { kind: 'input', requests: {}, state: { n: 2 } } as const
    const stateful = make({
      tools: [
        {
          ...asker,
          async run(_a, ctx) {
            return ctx.input ? complete({ input: ctx.input, canElicit: ctx.canElicit }) : forState
          },
        },
      ],
    })
    const first = result(
      await stateful.handle(req('tools/call', { name: 'state', arguments: {}, _meta: MODERN }), reader),
    )
    const second = (o: Record<string, unknown>, who = reader) =>
      stateful.handle(
        req('tools/call', {
          name: 'state',
          arguments: {},
          _meta: { ...MODERN, 'io.modelcontextprotocol/clientCapabilities': { elicitation: {} } },
          ...o,
        }),
        who,
      )
    assert.equal(
      error(
        await second(
          { requestState: first.requestState },
          caller(['mail:read'], { ...reader.principal, name: 'mallory' } as never),
        ),
      ).code,
      ErrorCode.invalidParams,
    )
    assert.equal(error(await second({ requestState: `${first.requestState}x` })).code, ErrorCode.invalidParams)
    const ok = result(await second({ requestState: first.requestState, inputResponses: { a: 1 } }))
    assert.deepEqual(ok.structuredContent, { input: { responses: { a: 1 }, state: { n: 2 } }, canElicit: true })
    assert.equal(error(await second({ requestState: first.requestState })).code, ErrorCode.invalidParams, 'single use')
    const late = result(
      await stateful.handle(req('tools/call', { name: 'state', arguments: {}, _meta: MODERN }), reader),
    )
    now += 11 * 60_000
    assert.equal(error(await second({ requestState: late.requestState })).code, ErrorCode.invalidParams, 'expired')
    const noResponses = result(
      await stateful.handle(req('tools/call', { name: 'state', arguments: {}, _meta: MODERN }), reader),
    )
    assert.deepEqual(
      result(await second({ requestState: noResponses.requestState })).structuredContent.input.responses,
      {},
    )
  })
})

describe('protocol helpers', () => {
  it('parses JSON-RPC messages', () => {
    assert.throws(() => parseMessage([]), McpError)
    assert.throws(() => parseMessage({ jsonrpc: '2.0', method: 'x', id: {} }), McpError)
    assert.throws(() => parseMessage({ jsonrpc: '2.0', method: 'x', params: [] }), McpError)
    assert.equal(parseMessage({ jsonrpc: '2.0', method: 'x', id: 1 }).method, 'x')
  })

  it('validates the JSON Schema subset', () => {
    const schema = {
      type: 'object',
      properties: {
        n: { type: 'integer', minimum: 1, maximum: 3 },
        f: { type: 'number' },
        e: { type: 'string', enum: ['a', 'b'], minLength: 1 },
        l: { type: 'array', items: { type: 'string' }, maxItems: 1 },
        o: { type: 'object', additionalProperties: { type: 'boolean' } },
      },
      required: ['n'],
    } as const
    assert.deepEqual(validate(schema, { n: 2, f: 1, e: 'a', l: ['x'], o: { k: true }, extra: 1 }), [])
    assert.deepEqual(validate(schema, { n: 0, f: 1.5, e: '', l: ['x', 1], o: { k: 'no' } }), [
      'arguments.n: below 1',
      'arguments.e: must be one of a, b',
      'arguments.e: shorter than 1',
      'arguments.l: more than 1 items',
      'arguments.l[1]: expected string, got integer',
      'arguments.o.k: expected boolean, got string',
    ])
    assert.deepEqual(validate(schema, { n: 9 }), ['arguments.n: above 3'])
    assert.deepEqual(validate(schema, {}), ['arguments.n: required'])
    assert.deepEqual(validate(schema, null), ['arguments: expected object, got null'])
  })

  it('names inherited properties as unknown, and never takes them as present', () => {
    const closed = { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false } as const
    assert.deepEqual(validate(closed, JSON.parse('{"a":"x","constructor":{},"toString":5,"__proto__":{}}')), [
      'arguments.constructor: unknown property',
      'arguments.toString: unknown property',
      'arguments.__proto__: unknown property',
    ])
    assert.deepEqual(validate({ type: 'object', required: ['toString'] }, {}), ['arguments.toString: required'])
  })

  it('expands scopes and decodes header values', () => {
    assert.deepEqual([...expandScopes(['mail:write', 'calendar:write', 'contacts:write', 'bogus'])].sort(), [
      'calendar:read',
      'calendar:write',
      'contacts:read',
      'contacts:write',
      'mail:read',
      'mail:write',
    ])
    assert.deepEqual([...expandScopes(['files:write'])].sort(), ['files:read', 'files:write'])
    assert.deepEqual([...expandScopes(['files:read'])], ['files:read'])
    assert.equal(decodeHeaderValue('=?base64?SGVsbG8sIOS4lueVjA==?='), 'Hello, 世界')
    assert.equal(decodeHeaderValue('plain'), 'plain')
  })
})

describe('Streamable HTTP edges', () => {
  const s = make()
  const http = createMcpHttp({
    server: s,
    verify: async (token) => (token === 'good' ? caller(['mail:read']) : null),
    publicUrl: 'https://mail.example.com/',
    issuer: 'https://id.example.com/',
    defaultScopes: ['mail:read'],
    origins: ['http://localhost:6274'],
    maxBodyBytes: 200,
  })
  const post = (body: string, headers: Record<string, string> = {}) =>
    http.handle(
      new Request('http://internal/mcp', {
        method: 'POST',
        headers: { authorization: 'Bearer good', ...headers },
        body,
      }),
    )

  it('uses public_url and issuer in metadata and challenges', async () => {
    const m = (await (
      await http.metadata(new Request('http://internal/.well-known/oauth-protected-resource'))
    ).json()) as Record<string, unknown>
    assert.equal(m.resource, 'https://mail.example.com/mcp')
    assert.equal(m.resource_name, 'Haraka MCP')
    assert.deepEqual(m.authorization_servers, ['https://id.example.com'])
    const r = await http.handle(new Request('http://internal/mcp', { method: 'POST' }))
    assert.match(
      r.headers.get('www-authenticate') ?? '',
      /resource_metadata="https:\/\/mail\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/,
    )
  })

  it('follows a request on one of the server’s own names, and gives public_url to any other Host', async () => {
    const audiences: string[] = []
    const own = createMcpHttp({
      server: s,
      verify: async (token, resource) => {
        audiences.push(resource)
        return token === 'good' ? caller(['mail:read']) : null
      },
      publicUrl: 'https://mail.example.com/',
      ownHost: async (host) => host === 'mail.b.test',
      defaultScopes: ['mail:read'],
      maxBodyBytes: 10_000,
    })
    const meta = async (url: string) =>
      (await (await own.metadata(new Request(url))).json()) as {
        resource: string
        resource_name: string
        authorization_servers: string[]
      }
    const onB = await meta('https://mail.b.test/.well-known/oauth-protected-resource/mcp')
    assert.equal(onB.resource, 'https://mail.b.test/mcp')
    assert.equal(onB.resource_name, 'mail.b.test mail')
    assert.deepEqual(onB.authorization_servers, ['https://mail.b.test'])
    const other = await meta('https://evil.test/.well-known/oauth-protected-resource')
    assert.equal(other.resource, 'https://mail.example.com/mcp')
    assert.equal(other.resource_name, 'Haraka MCP')
    const call = (url: string, origin: string) =>
      own.handle(
        new Request(url, {
          method: 'POST',
          headers: { authorization: 'Bearer good', origin },
          body: JSON.stringify(req('tools/list')),
        }),
      )
    assert.equal((await call('https://mail.b.test/mcp', 'https://mail.b.test')).status, 200)
    assert.deepEqual(audiences, ['https://mail.b.test/mcp'])
    // DNS rebinding: a page on a name the server does not serve meets public_url's origin
    assert.equal((await call('https://evil.test/mcp', 'https://evil.test')).status, 403)
  })

  it('allows configured browser origins with CORS, and refuses others', async () => {
    const pre = await http.handle(
      new Request('http://internal/mcp', { method: 'OPTIONS', headers: { origin: 'http://localhost:6274' } }),
    )
    assert.equal(pre.status, 204)
    assert.equal(pre.headers.get('access-control-allow-origin'), 'http://localhost:6274')
    const own = await post(JSON.stringify(req('tools/list')), { origin: 'https://mail.example.com' })
    assert.equal(own.status, 200)
    assert.equal((await post('{}', { origin: 'https://evil.example' })).status, 403)
  })

  it('maps parse errors, oversize bodies, bad messages and rate limits', async () => {
    assert.equal(((await (await post('not json')).json()) as { error: { code: number } }).error.code, ErrorCode.parse)
    assert.equal((await post('x'.repeat(300))).status, 413)
    assert.equal(
      ((await (await post('{"jsonrpc":"1.0"}')).json()) as { error: { code: number } }).error.code,
      ErrorCode.invalidRequest,
    )
    const limited = createMcpHttp({
      server: make({ callsPerMinute: 1 }),
      verify: async () => caller(['mail:read']),
      defaultScopes: [],
      maxBodyBytes: 10_000,
    })
    const callEcho = () =>
      limited.handle(
        new Request('http://x/mcp', {
          method: 'POST',
          headers: { authorization: 'Bearer t' },
          body: JSON.stringify(req('tools/call', { name: 'echo', arguments: {} })),
        }),
      )
    assert.equal((await callEcho()).status, 200)
    const r = await callEcho()
    assert.equal(r.status, 429)
    assert.equal(r.headers.get('retry-after'), '60')
    const mcpErr = await post(JSON.stringify(req('tools/call', { name: 'echo', arguments: { text: 'mcp' } })))
    assert.equal(mcpErr.status, 200)
  })

  it('checks mirrored headers only for modern versions', async () => {
    const body = JSON.stringify(req('tools/call', { name: 'echo', arguments: {}, _meta: MODERN }))
    const headers = { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call' }
    assert.equal(
      ((await (await post(body, headers)).json()) as { error: { message: string } }).error.message,
      'Header mismatch: Mcp-Name is required',
    )
    const enc = await post(body, { ...headers, 'mcp-name': '=?base64?ZWNobw==?=' })
    assert.equal(enc.status, 200)
    const noMethod = await post(body, { 'mcp-protocol-version': '2026-07-28' })
    assert.equal(noMethod.status, 400)
    const other = JSON.stringify(
      req('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2025-11-25' } }),
    )
    assert.match(
      ((await (await post(other, headers)).json()) as { error: { message: string } }).error.message,
      /does not match _meta/,
    )
    const empty = await http.handle(
      new Request('http://internal/mcp', { method: 'POST', headers: { authorization: 'Bearer good' } }),
    )
    assert.equal(empty.status, 400)
  })
})
