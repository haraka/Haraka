import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { after, before, describe, it } from 'node:test'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { createLogger, dnsServiceRef, type QueueId } from 'haraka/core'
import { createFsQueueStore, type FsQueueStore } from 'haraka/queue'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { webAuthServiceRef } from '#auth'
import { mcpCommand } from '../../src/commands.ts'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { request } from '../../../../../conformance/server/queue/kit.ts'
import { summariseMetrics } from '../../src/mcp/operator.ts'
import { connect, login, Provider } from './client.ts'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-mcp-operator-'))
const lines: string[] = []
let server: Server
let base: string
let queue: FsQueueStore

before(async () => {
  const log = createLogger({ sinks: [{ format: 'json', write: () => {} }], level: 'info' }, { scope: 'boot' })
  queue = createFsQueueStore({ dir: path.join(tmp, 'queue'), log, exclusive: true, watch: false })
  await queue.opened
  server = await createServer({
    config: {
      services: ['store', 'auth', 'jmap', 'onboard', 'mcp'],
      me: 'mail.example.test',
      http: { main: { host: '127.0.0.1', port: 0 } },
      store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
      auth: {
        main: { scrypt_cost: 10, scram_iterations: 4096 },
        directory: { path: path.join(tmp, 'directory.sqlite') },
        bootstrap: { operator: 'root@example.test', password: 'root-password-1' },
      },
      onboard: {
        main: { ipv4: '192.0.2.1' },
        dkim: { dir: path.join(tmp, 'dkim'), bits: '1024' },
        publish: { dir: path.join(tmp, 'dns') },
        doctor: { port25_probe: '' },
      },
      jmap: { main: { allow_insecure: true } },
      mcp: { main: { enabled: true } },
    },
    services: [{ ref: dnsServiceRef, impl: zoneResolver({}) }],
    queue,
    log: { sinks: [{ format: 'text', write: (r) => lines.push(JSON.stringify(r)) }] },
  })
  await server.listen()
  base = `http://127.0.0.1:${server.http?.port}`
})
after(async () => {
  await server?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

// biome-ignore lint/suspicious/noExplicitAny: tests walk tool results freely
type Result = { structuredContent: any; isError: boolean; content: { text: string }[] }

describe('operator tools over /mcp (admin scope, operator role)', () => {
  let client: Client
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as unknown as Result

  before(async () => {
    const root = await login(base, 'root@example.test', 'root-password-1')
    client = await connect(base, new Provider(), root, ['admin'], ['admin'])
  })
  after(() => client?.close())

  it('lists the operator tools with truthful annotations', async () => {
    const { tools } = await client.listTools()
    const names = tools.map((t) => t.name)
    for (const n of [
      'queue_stats',
      'queue_discard',
      'server_health',
      'dns_doctor',
      'account_create',
      'delivery_results',
    ])
      assert.ok(names.includes(n), n)
    assert.ok(!names.includes('mail_search'))
    assert.equal(tools.find((t) => t.name === 'queue_discard')?.annotations?.destructiveHint, true)
    assert.equal(tools.find((t) => t.name === 'dns_doctor')?.annotations?.openWorldHint, true)
  })

  it('reads, retries and discards queued mail, and reports delivery results', async () => {
    const [item] = await queue.enqueue(request({ rcpts: ['bob@remote.example'] }))
    const id = item?.id as QueueId
    const stats = await call('queue_stats')
    assert.equal(stats.isError, false, stats.content[0]?.text)
    assert.ok(JSON.stringify(stats.structuredContent.stats).includes('remote'))
    const listed = await call('queue_list', { domain: 'remote.example', limit: 10 })
    assert.deepEqual(
      listed.structuredContent.page.items.map((i: { id: string }) => i.id),
      [id],
    )
    const inspected = await call('queue_inspect', { id })
    assert.equal(inspected.structuredContent.item.rcpts[0].status, 'pending')
    const results = await call('delivery_results', { id })
    assert.equal(results.structuredContent.queue.recipients[0].status, 'pending')
    assert.equal(results.structuredContent.explain, null)
    const retried = await call('queue_retry', { domain: 'remote.example' })
    assert.equal(typeof retried.structuredContent.retried, 'number')
    const gone = await call('queue_discard', { id })
    assert.equal(gone.structuredContent.removed, true)
    assert.match((await call('delivery_results', { id })).content[0]?.text ?? '', /no queued message/)
    assert.match((await call('queue_inspect', { id })).content[0]?.text ?? '', /404/)
  })

  it('runs each tool call on one admin session, revoked when the call ends, also when it fails', async () => {
    const sessions = server.services.get(webAuthServiceRef).sessions
    const { create, revoke } = sessions
    const made: string[] = []
    const revoked: string[] = []
    sessions.create = async (...args) => {
      const s = await create.apply(sessions, args)
      made.push(s.token)
      return s
    }
    sessions.revoke = async (token, ...rest) => {
      revoked.push(token)
      return revoke.call(sessions, token, ...rest)
    }
    try {
      const health = await call('server_health')
      assert.equal(health.isError, false, health.content[0]?.text)
      const missing = await call('account_disable', { account: 'nobody-at-all@example.test' })
      assert.equal(missing.isError, true)
      assert.equal(made.length, 2, 'one session per tool call')
      assert.deepEqual(revoked, made)
    } finally {
      sessions.create = create
      sessions.revoke = revoke
    }
  })

  it('reports health and key metrics, and runs the DNS doctor', async () => {
    const health = await call('server_health')
    assert.equal(health.isError, false, health.content[0]?.text)
    assert.ok(Array.isArray(health.structuredContent.health.checks))
    assert.equal(typeof health.structuredContent.metrics, 'object')
    const doctor = await call('dns_doctor', { domain: 'example.test' })
    assert.equal(doctor.isError, false, doctor.content[0]?.text)
    assert.equal(doctor.structuredContent.report.domain, 'example.test')
  })

  it('creates, finds and disables accounts, and resets app passwords', async () => {
    const created = await call('account_create', { name: 'carol@example.test', displayName: 'Carol' })
    assert.equal(created.isError, false, created.content[0]?.text)
    assert.equal(created.structuredContent.account.name, 'carol@example.test')
    const password = created.structuredContent.password as string
    assert.ok(password.length >= 16)
    assert.equal((await login(base, 'carol@example.test', password)).length > 0, true)
    const given = await call('account_create', { name: 'dave', emails: [], password: 'dave-password-1' })
    assert.equal(given.structuredContent.password, undefined)
    const list = await call('account_list', { search: 'carol' })
    assert.deepEqual(
      list.structuredContent.page.items.map((p: { name: string }) => p.name),
      ['carol@example.test'],
    )
    const first = await call('account_app_password', { account: 'carol@example.test', label: 'Phone' })
    assert.equal(first.structuredContent.revoked, 0)
    assert.ok(first.structuredContent.secret)
    const second = await call('account_app_password', { account: 'carol@example.test', label: 'Phone' })
    assert.equal(second.structuredContent.revoked, 1)
    const disabled = await call('account_disable', { account: 'carol@example.test' })
    assert.deepEqual(disabled.structuredContent, { account: 'carol@example.test', disabled: true })
    const enabled = await call('account_disable', { account: created.structuredContent.account.id, disabled: false })
    assert.equal(enabled.structuredContent.disabled, false)
    assert.match(
      (await call('account_disable', { account: 'nobody@example.test' })).content[0]?.text ?? '',
      /no account/,
    )
    assert.match((await call('account_create', { name: 'carol@example.test' })).content[0]?.text ?? '', /409/)
  })

  it('refuses the admin scope to a user without the operator role', async () => {
    const created = await call('account_create', { name: 'erin@example.test', password: 'erin-password-1' })
    assert.equal(created.isError, false)
    const erin = await login(base, 'erin@example.test', 'erin-password-1')
    const provider = new Provider()
    await assert.rejects(connect(base, provider, erin, ['admin'], ['admin']))
  })
})

describe('haraka mcp (stdio)', () => {
  it('serves the operator tools over stdio with credentials from the environment', async () => {
    const input = new PassThrough()
    let out = ''
    let err = ''
    const output = {
      write: (t: string) => {
        out += t
      },
    }
    const done = mcpCommand(['-c', tmp], {
      input,
      output,
      out: () => {},
      err: (t) => {
        err += t
      },
      fetch,
      env: { HARAKA_URL: base, HARAKA_USER: 'root@example.test', HARAKA_PASSWORD: 'root-password-1' },
    })
    const send = (m: unknown) => input.write(`${JSON.stringify(m)}\n`)
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    })
    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'queue_stats', arguments: {} } })
    input.write('not json\n\n')
    input.end()
    assert.equal(await done, 0)
    const replies = out
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    assert.equal(replies[0].result.protocolVersion, '2025-06-18')
    assert.ok(replies[1].result.tools.some((t: { name: string }) => t.name === 'account_list'))
    assert.equal(replies[2].result.isError, false, JSON.stringify(replies[2]))
    assert.equal(replies[3].error.code, -32700)
    assert.match(
      err,
      /\[mcp-[0-9a-f]{12}\].*tool=queue_stats scope=admin account=root@example.test client="stdio" outcome=ok/,
    )
  })

  it('signs in with --user and --password-file, which survive sudo resetting the environment', async () => {
    const file = path.join(tmp, 'mcp.password')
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
    input.end(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'account_list', arguments: {} } })}\n`,
    )
    assert.equal(await done, 0, err)
    // the directory API takes only an operator's session
    assert.equal(JSON.parse(out).result.isError, false, out)
    assert.match(err, /tool=account_list scope=admin account=root@example.test/)
  })

  it('--password-file without a login is a usage error', async () => {
    let err = ''
    const code = await mcpCommand(['-c', tmp, '--password-file', path.join(tmp, 'mcp.password')], {
      input: new PassThrough(),
      output: { write: () => {} },
      out: () => {},
      err: (t) => {
        err += t
      },
      fetch,
      env: { HARAKA_URL: base },
    })
    assert.equal(code, 2)
    assert.match(err, /^--password-file needs --user/)
  })

  it('fails when the operator cannot sign in', async () => {
    let err = ''
    const code = await mcpCommand(['-c', tmp], {
      input: new PassThrough(),
      output: { write: () => {} },
      out: () => {},
      err: (t) => {
        err += t
      },
      fetch,
      env: { HARAKA_URL: base, HARAKA_USER: 'root@example.test', HARAKA_PASSWORD: 'wrong' },
    })
    assert.equal(code, 1)
    assert.match(err, /sign-in as root@example.test failed: 401/)
  })
})

describe('metrics summary', () => {
  it('sums key series per name and skips buckets', () => {
    const text = [
      '# HELP haraka_smtp_sessions_total x',
      'haraka_smtp_sessions_total{listener="mx"} 3',
      'haraka_smtp_sessions_total{listener="sub"} 2',
      'haraka_queue_depth 7',
      'haraka_smtp_duration_bucket{le="1"} 9',
      'process_cpu_seconds_total 5',
      'haraka_queue_bad NaN',
    ].join('\n')
    assert.deepEqual(summariseMetrics(text), { haraka_smtp_sessions_total: 5, haraka_queue_depth: 7 })
  })
})
