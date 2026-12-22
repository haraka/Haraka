import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createConfigLoader } from '@haraka/config/schema'
import { createMemoryKv } from 'haraka/ban'
import { backupContributorsExtensionPoint, createBackupContributors } from 'haraka/backup'
import { createLogger, kvServiceRef, ServiceRegistry, suppressionListRef, type TenantId, textSink } from 'haraka/core'
import { directoryServiceRef } from '#auth'
import { dkimKey, dkimKeyStoreRef, memoryKeyStore } from 'haraka/outbound'
import { createFsQueueStore, type QueueItem, queueStoreRef } from 'haraka/queue'
import { waitFor } from '@haraka/testing'
import type { ServiceContext } from 'haraka'
import { dkimVerify } from 'mailauth/lib/dkim/verify.js'
import { startSink } from '../../../../conformance/outbound/sink.ts'
import { memorySuppression, sha, TOKEN_A, TOKEN_B } from '../../haraka/test/bulk-inject/support.ts'
import { recordSink } from '../../haraka/test/support.ts'
import { bulkInjectService } from '../src/bulk-inject-service.ts'
import { createServer } from '../src/index.ts'
import { suite } from '../src/index.ts'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-suite-inject-'))
after(() => fs.rm(tmp, { recursive: true, force: true }))

const ed = generateKeyPairSync('ed25519')
const key = dkimKey('acme.example', 'k1', ed.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string)
const txt = `v=DKIM1; k=ed25519; p=${ed.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64')}`
const resolver = async (name: string, type: string) => {
  if (type !== 'TXT' || name !== 'k1._domainkey.acme.example')
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
  return [[txt]]
}

const tokens = {
  'token:acme': { secret_sha256: sha(TOKEN_A), tenant: 'acme', domains: 'acme.example' },
  'token:beta': { secret_sha256: sha(TOKEN_B), tenant: 'beta', domains: 'beta.example' },
}

const request = (from = 'news@acme.example', over: Record<string, unknown> = {}) => ({
  envelope_from: 'bounces@acme.example',
  content: { from: { email: from, name: 'Acme' }, subject: 'Hi {{first}}', text: 'Dear {{first}}' },
  recipients: [
    { email: 'ann@dest.example', substitutions: { first: 'Ann' } },
    { email: 'bob@dest.example', substitutions: { first: 'Bob' } },
    { email: 'gone@dest.example', substitutions: { first: 'Gone' } },
  ],
  unsubscribe: { builtin: true },
  ...over,
})

describe('bulk-inject service: POST /api/v1/inject into an SMTP sink', () => {
  let sink: Awaited<ReturnType<typeof startSink>>
  let server: Awaited<ReturnType<typeof createServer>>
  let url: string
  const suppression = memorySuppression()
  before(async () => {
    await suppression.add({
      tenant: 'acme' as TenantId,
      target: 'gone@dest.example',
      reason: 'unsubscribe',
      source: 'unsubscribe',
    })
    sink = await startSink()
    server = await createServer({
      config: {
        services: ['outbound', 'bulk-inject'],
        http: { main: { port: 0 } },
        queue: { main: { dir: path.join(tmp, 'e2e-queue'), fsync: false } },
        outbound: { main: { poll: '50ms' }, tls: { mode: 'none' }, relay: { host: '127.0.0.1', port: sink.port } },
        'bulk-inject': { main: { max_body: '64KiB' }, store: { path: path.join(tmp, 'e2e-kv.sqlite') }, ...tokens },
      },
      services: [
        { ref: suppressionListRef, impl: suppression },
        { ref: dkimKeyStoreRef, impl: memoryKeyStore([key]) },
      ],
      log: { sinks: [recordSink()] },
    })
    await server.listen()
    url = `http://127.0.0.1:${server.http?.port}/api/v1/inject`
  })
  after(async () => {
    await server.close()
    await sink.close()
  })

  const post = (body: unknown, token = TOKEN_A, headers: Record<string, string> = {}) =>
    fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })

  it('queues each recipient, skips the suppressed one, and outbound delivers signed copies', async () => {
    const res = await post(request(), TOKEN_A, { 'idempotency-key': 'e2e-1' })
    assert.equal(res.status, 200)
    const body = (await res.json()) as { recipients: { email: string; status: string }[] }
    assert.deepEqual(
      body.recipients.map((r) => r.status),
      ['queued', 'queued', 'suppressed'],
    )
    const got = await waitFor(() => (sink.messages.length >= 2 ? sink.messages : undefined), 'two deliveries')
    assert.deepEqual(got.map((m) => m.to.join()).sort(), ['ann@dest.example', 'bob@dest.example'])
    for (const m of got) {
      assert.equal(m.from, 'bounces@acme.example')
      const text = m.body.toString()
      assert.match(
        text,
        new RegExp(
          `List-Unsubscribe: <https://mx\\.example/unsubscribe/acme/${encodeURIComponent(m.to[0] as string)}>`,
        ),
      )
      const verified = await dkimVerify(m.body, { resolver })
      assert.equal(verified.results[0]?.status.result, 'pass')
      assert.match(verified.results[0]?.signingHeaders?.keys ?? '', /List-Unsubscribe: List-Unsubscribe-Post/i)
    }
    // the same key again: the first answer, nothing sent twice
    const again = await post(request(), TOKEN_A, { 'idempotency-key': 'e2e-1' })
    assert.equal(again.headers.get('idempotent-replayed'), 'true')
    assert.deepEqual(await again.json(), body)
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(sink.messages.length, 2)
  })

  it('refuses a token of tenant B sending as tenant A', async () => {
    const res = await post(request('ceo@acme.example', { envelope_from: 'b@beta.example' }), TOKEN_B)
    assert.equal(res.status, 403)
  })

  it('answers 413 to a body past max_body, and 401 without a token', async () => {
    const big = JSON.stringify(request('news@acme.example', { substitutions: { pad: 'x'.repeat(70_000) } }))
    assert.equal((await post(big)).status, 413)
    assert.equal((await post(request(), 'nope')).status, 401)
  })
})

function context(dir: string, services = new ServiceRegistry()) {
  const lines: string[] = []
  const log = createLogger({ sinks: [textSink((l) => lines.push(l))], level: 'info' }, { scope: 'worker:0' })
  const config = createConfigLoader({ kind: 'directory', dir, watch: false }, log)
  return {
    ctx: { config, log, services, me: 'mx.test', root: dir } as unknown as ServiceContext,
    config,
    lines,
  }
}

const ini = (sections: Record<string, Record<string, string>>) =>
  Object.entries(sections)
    .map(
      ([name, v]) =>
        `[${name}]\n${Object.entries(v)
          .map(([k, x]) => `${k} = ${x}\n`)
          .join('')}`,
    )
    .join('\n')

const withBackupPoint = () => {
  const registry = new ServiceRegistry()
  registry.publish('haraka', backupContributorsExtensionPoint, createBackupContributors())
  return registry
}

describe('bulk-inject service', () => {
  it('is a suite service', () => {
    assert.equal(typeof suite.boot?.(withBackupPoint())['bulk-inject'], 'function')
  })

  it('reads tokens per request: an edit revokes at once, a broken edit keeps the last good tokens', async () => {
    const dir = await fs.mkdtemp(path.join(tmp, 'reload-'))
    const file = path.join(dir, 'bulk-inject.ini')
    await fs.writeFile(file, ini(tokens))
    const services = new ServiceRegistry()
    const queue = createFsQueueStore({ dir: path.join(dir, 'queue'), fsync: false, exclusive: true, watch: false })
    services.provide(queueStoreRef, queue)
    const { ctx, config, lines } = context(dir, services)
    const svc = await bulkInjectService(ctx)
    const mount = svc.http?.[0]
    assert.equal(mount?.prefix, '/api/v1/inject')
    assert.equal(mount?.maxBodyBytes, 10 * 1024 * 1024)
    const send = async (token: string) =>
      (
        await mount?.handle(
          new Request('http://mx.test/api/v1/inject', {
            method: 'POST',
            headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify(request('n@beta.example', { envelope_from: 'b@beta.example', unsubscribe: null })),
          }),
          AbortSignal.timeout(10_000),
        )
      )?.status
    try {
      assert.equal(await send(TOKEN_B), 200)
      await fs.writeFile(file, ini({ 'token:acme': tokens['token:acme'], 'token:beta': { secret_sha256: 'bad' } }))
      await config.reload('bulk-inject.ini')
      assert.equal(await send(TOKEN_B), 200, 'a broken edit keeps the last good tokens')
      assert.ok(lines.some((l) => l.includes('secret_sha256 must be 64 hex digits: keeping the previous tokens')))
      await fs.writeFile(file, '[__proto__]\nx = 1\n')
      await config.reload('bulk-inject.ini')
      assert.equal(await send(TOKEN_B), 200, 'an unparsable file too')
      await fs.writeFile(file, ini({ 'token:acme': tokens['token:acme'] }))
      await config.reload('bulk-inject.ini')
      assert.equal(await send(TOKEN_B), 401)
      await fs.access(path.join(dir, 'data', 'bulk-inject.sqlite'))
    } finally {
      await svc.drain?.(1000)
      await queue.close()
      await config.close()
    }
  })

  it('routes the directory’s local domains to local delivery and lets the directory name tenants’ domains', async () => {
    const dir = await fs.mkdtemp(path.join(tmp, 'directory-'))
    await fs.writeFile(
      path.join(dir, 'bulk-inject.ini'),
      ini({ 'token:acme': { secret_sha256: sha(TOKEN_A), tenant: 'acme' } }),
    )
    const services = new ServiceRegistry()
    const queue = createFsQueueStore({ dir: path.join(dir, 'queue'), fsync: false, exclusive: true, watch: false })
    const kv = createMemoryKv()
    services.provide(queueStoreRef, queue)
    services.provide(kvServiceRef, kv)
    const domains: Record<string, { tenant: string | null; kind: string }> = {
      'acme.example': { tenant: 'acme', kind: 'local' },
      'relay.example': { tenant: null, kind: 'relay' },
    }
    services.provide(directoryServiceRef, {
      domain: async (name: string) => domains[name] ?? null,
    } as never)
    const { ctx, config } = context(dir, services)
    const svc = await bulkInjectService(ctx)
    try {
      const res = await svc.http?.[0]?.handle(
        new Request('http://mx.test/api/v1/inject', {
          method: 'POST',
          headers: { authorization: `Bearer ${TOKEN_A}` },
          body: JSON.stringify(
            request('n@acme.example', { recipients: ['u@acme.example', 'v@relay.example'], unsubscribe: null }),
          ),
        }),
        AbortSignal.timeout(10_000),
      )
      const body = (await res?.json()) as { recipients: { queue_id: string }[] }
      const classes = await Promise.all(
        body.recipients.map(
          async (r) => ((await queue.get(r.queue_id as QueueItem['id'])) as QueueItem).destination.class,
        ),
      )
      assert.deepEqual(classes, ['local', 'remote'])
      await assert.rejects(fs.access(path.join(dir, 'data')), 'the server’s KV holds the keys')
    } finally {
      await svc.drain?.(1000)
      await queue.close()
      kv.close()
      await config.close()
    }
  })

  it('fails the boot on a broken token section or a postgres store without url, and warns without tokens', async () => {
    const dir = await fs.mkdtemp(path.join(tmp, 'boot-'))
    const file = path.join(dir, 'bulk-inject.ini')
    await fs.writeFile(file, ini({ 'token:x': { secret_sha256: 'nope' } }))
    const bad = context(dir)
    await assert.rejects(bulkInjectService(bad.ctx), /secret_sha256/)
    await bad.config.close()
    await fs.writeFile(file, ini({ store: { backend: 'postgres' } }))
    const pg = context(dir)
    await assert.rejects(bulkInjectService(pg.ctx), /\[store\] url is required/)
    assert.ok(pg.lines.some((l) => l.includes('no [token:<name>] section')))
    await pg.config.close()
  })
})
