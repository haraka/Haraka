import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { after, before, describe, it } from 'node:test'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { createLogger, type PrincipalId } from 'haraka/core'
import { clockServiceRef, type Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { directoryServiceRef } from '#auth'
import { mcpCommand } from '../../src/commands.ts'
import { createMcpServer } from '../../src/mcp/server.ts'
import { inProcessOperatorTools } from '../../src/mcp/service.ts'
import { runMcpStdio } from '../../src/mcp/stdio.ts'
import type { Caller } from '../../src/mcp/tools.ts'
import { connect, login, Provider } from './client.ts'

// A tool that changes the operator's own credentials goes through the same recent sign-in gate as the admin API.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-mcp-own-'))
let offset = 0
const clock = { now: () => Date.now() + offset, monotonic: () => performance.now() }
let server: Server
let base: string
let root: PrincipalId

before(async () => {
  server = await createServer({
    config: {
      services: ['auth', 'mcp'],
      me: 'mail.example.test',
      http: { main: { host: '127.0.0.1', port: 0 } },
      auth: {
        main: { scrypt_cost: 10, scram_iterations: 4096 },
        directory: { path: path.join(tmp, 'directory.sqlite') },
        bootstrap: { operator: 'root@example.test', password: 'root-password-1' },
      },
      mcp: { main: { enabled: true } },
    },
    services: [{ ref: clockServiceRef, impl: clock }],
    log: { sinks: [{ format: 'json', write: () => {} }] },
  })
  await server.listen()
  base = `http://127.0.0.1:${server.http?.port}`
  root = ((await server.services.get(directoryServiceRef).lookup('root@example.test')) as { id: PrincipalId }).id
})
after(async () => {
  await server?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

const appPasswords = async (principal: PrincipalId) =>
  ((await server.services.get(directoryServiceRef).credentials?.(principal)) ?? []).filter(
    (c) => c.kind === 'app-password',
  ).length

// biome-ignore lint/suspicious/noExplicitAny: tests walk tool results freely
type Result = { structuredContent: any; isError: boolean; content: { text: string }[] }

describe('HTTP MCP with an OAuth token', () => {
  let client: Client
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as unknown as Result
  before(async () => {
    client = await connect(
      base,
      new Provider(),
      await login(base, 'root@example.test', 'root-password-1'),
      ['admin'],
      ['admin'],
    )
  })
  after(() => client?.close())

  it('is never a recent sign-in: an app password on the caller’s own account needs one', async () => {
    const before = await appPasswords(root)
    const own = await call('account_app_password', { account: 'root@example.test', label: 'Phone' })
    assert.equal(own.isError, true)
    assert.match(own.content[0]?.text ?? '', /403 .*reauth-required/)
    assert.equal(await appPasswords(root), before)
  })

  it('changes another principal’s credentials on the operator’s right alone', async () => {
    const made = await call('account_create', { name: 'alice@example.test', password: 'alice-password-1' })
    assert.equal(made.isError, false, made.content[0]?.text)
    const other = await call('account_app_password', { account: 'alice@example.test', label: 'Phone' })
    assert.equal(other.isError, false, other.content[0]?.text)
    assert.equal(await appPasswords(made.structuredContent.account.id), 1)
  })
})

describe('the in-process admin API carries the caller’s sign-in time', () => {
  const callAs = async (authAt: number | null) => {
    const principal = await server.services.get(directoryServiceRef).principal(root)
    const caller: Caller = { id: 'g', account: 'root', principal, scopes: new Set(['admin']), client: 'c', authAt }
    const mcp = createMcpServer({
      name: 't',
      version: '0',
      tools: inProcessOperatorTools(server.services),
      scopes: new Set(['admin']),
      log: createLogger({ sinks: [] }, { scope: 'admin' }),
      limits: { maxResults: 10, maxBodyChars: 100 },
      callsPerMinute: 0,
    })
    const res = await mcp.handle(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'account_app_password', arguments: { account: 'root@example.test', label: 'Laptop' } },
      },
      caller,
    )
    return (res as unknown as { result: Result }).result
  }

  it('a fresh sign-in may change its own credentials; one six minutes old may not', async () => {
    const before = await appPasswords(root)
    assert.equal((await callAs(clock.now())).isError, false)
    assert.equal(await appPasswords(root), before + 1)
    const stale = await callAs(clock.now() - 6 * 60_000)
    assert.equal(stale.isError, true)
    assert.match(stale.content[0]?.text ?? '', /reauth-required/)
    assert.equal((await callAs(null)).isError, true)
    assert.equal(await appPasswords(root), before + 1)
  })
})

describe('haraka mcp (stdio) with --user and --password-file', () => {
  it('counts as the CLI: the operator’s own app password, also on a session older than a recent sign-in', async () => {
    const file = path.join(tmp, 'root.password')
    fs.writeFileSync(file, 'root-password-1\n', { mode: 0o600 })
    const input = new PassThrough()
    let out = ''
    let err = ''
    const done = mcpCommand(['-c', tmp, '--user', 'root@example.test', '--password-file', file], {
      input,
      output: {
        write: (t: string) => {
          out += t
        },
      },
      out: () => {},
      err: (t) => {
        err += t
      },
      fetch,
      env: { HARAKA_URL: base },
    })
    const before = await appPasswords(root)
    const call = (id: number) =>
      input.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'account_app_password', arguments: { account: 'root@example.test', label: `stdio-${id}` } } })}\n`,
      )
    call(1)
    while (!out.includes('"id":1')) await new Promise((resolve) => setImmediate(resolve))
    offset += 10 * 60_000
    call(2)
    input.end()
    assert.equal(await done, 0, err)
    const replies = out
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    for (const r of replies) assert.equal(r.result.isError, false, JSON.stringify(r))
    assert.equal(await appPasswords(root), before + 2)
  })
})

const callTool = (name: string, args: Record<string, unknown>) =>
  `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })}\n`

describe('haraka mcp (stdio) with a token alone', () => {
  it('has no password to sign in again with: a stale token is refused its own app password', async () => {
    const res = await fetch(`${base}/auth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'root@example.test', password: 'root-password-1' }),
    })
    const token = ((await res.json()) as { access_token: string }).access_token
    offset += 10 * 60_000
    const before = await appPasswords(root)
    const input = new PassThrough()
    let out = ''
    const done = mcpCommand(['-c', tmp], {
      input,
      output: {
        write: (t: string) => {
          out += t
        },
      },
      out: () => {},
      err: () => {},
      fetch,
      env: { HARAKA_URL: base, HARAKA_TOKEN: token },
    })
    input.end(callTool('account_app_password', { account: 'root@example.test', label: 'token' }))
    assert.equal(await done, 0)
    const reply = JSON.parse(out)
    assert.equal(reply.result.isError, true)
    assert.match(reply.result.content[0].text, /reauth-required/)
    assert.equal(await appPasswords(root), before)
  })
})

describe('runMcpStdio against an admin API that refuses', () => {
  const answer = async (responses: (() => Response)[]) => {
    const asked: string[] = []
    const input = new PassThrough()
    let out = ''
    const done = runMcpStdio({
      url: 'http://admin.test',
      token: 't',
      password: 'p',
      input,
      output: {
        write: (t: string) => {
          out += t
        },
      },
      errors: { write: () => {} },
      fetch: (async (url: string, init?: RequestInit) => {
        asked.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`)
        return (responses.shift() as () => Response)()
      }) as typeof fetch,
    })
    input.end(callTool('queue_stats', {}))
    await done
    return { reply: JSON.parse(out).result as Result, asked }
  }

  it('passes another 403 through, and the first refusal when signing in again fails', async () => {
    const forbidden = await answer([() => Response.json({ type: 'forbidden' }, { status: 403 })])
    assert.match(forbidden.reply.content[0]?.text ?? '', /403 .*forbidden/)
    assert.deepEqual(forbidden.asked, ['GET /api/v1/queue/stats'])
    const plain = await answer([() => new Response('denied', { status: 403 })])
    assert.match(plain.reply.content[0]?.text ?? '', /403 denied/)
    const refused = await answer([
      () => Response.json({ type: 'reauth-required' }, { status: 403 }),
      () => Response.json({ type: 'invalid-credentials' }, { status: 401 }),
    ])
    assert.match(refused.reply.content[0]?.text ?? '', /403 .*reauth-required/)
    assert.deepEqual(refused.asked, ['GET /api/v1/queue/stats', 'POST /auth/reauth'])
  })
})
