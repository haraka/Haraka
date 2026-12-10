import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { greylist, type PolicyDecider, startPolicyServer } from '../../../conformance/external/policy-server.ts'
import { Client, memoryQueue, noPtr, start } from '../../../packages/kernel/haraka/test/support.ts'
import { closePolicyClients, PolicyClient, parseSocket, policyPlugin } from '../src/index.ts'
import { encodeRequest, parseReply } from '../src/policy/client.ts'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x-milter-policy-'))
const cleanup: (() => unknown)[] = []
after(async () => {
  for (const c of cleanup.reverse()) await c()
  closePolicyClients()
  fs.rmSync(dir, { recursive: true, force: true })
})

async function policy(decide: PolicyDecider, listen: { path?: string } = {}) {
  const p = await startPolicyServer(decide, listen)
  cleanup.push(p.close)
  return p
}

async function server(sections: Record<string, Record<string, unknown>>) {
  const queue = memoryQueue()
  const s = await start(
    { plugins: ['no-ptr', 'policy'], external: sections },
    { queue, plugins: [noPtr, policyPlugin] },
  )
  cleanup.push(s.stop)
  return { ...s, queue }
}

const ask = (c: Client, line: string): Promise<string> => Promise.race([c.send(line), c.closed.then(() => 'closed')])
const MSG = 'From: <a@x.test>\r\nSubject: hello\r\n\r\nbody\r\n'

async function send(port: number, rcpts = ['b@example.com']) {
  const c = await Client.connect(port)
  const r: Record<string, string> = { greeting: await c.read() }
  r.ehlo = await ask(c, 'EHLO client.test')
  r.mail = await ask(c, 'MAIL FROM:<a@x.test> SIZE=42')
  const out: string[] = []
  for (const to of rcpts) out.push(await ask(c, `RCPT TO:<${to}>`))
  r.rcpt = out.join('|')
  r.data = await ask(c, 'DATA')
  if (r.data.startsWith('354')) r.dot = await ask(c, `${MSG}.`)
  c.close()
  return r
}

describe('policy delegation client', () => {
  it('sends the Postfix attributes at RCPT and greylists', async () => {
    let now = 0
    const p = await policy(greylist(1000, () => now))
    const s = await server({ 'policy.early': { socket: p.socket, stage: 'mail' }, 'policy.grey': { socket: p.socket } })
    const first = await send(s.port)
    assert.match(first.rcpt as string, /^450 4\.2\.0 Greylisted, try again later/)
    const req = p.requests[1] ?? {}
    assert.equal(req.request, 'smtpd_access_policy')
    assert.equal(req.protocol_state, 'RCPT')
    assert.equal(req.protocol_name, 'ESMTP')
    assert.equal(req.helo_name, 'client.test')
    assert.equal(req.sender, 'a@x.test')
    assert.equal(req.recipient, 'b@example.com')
    assert.equal(req.client_address, '127.0.0.1')
    assert.equal(req.client_name, 'unknown')
    assert.equal(req.size, '42')
    assert.equal(req.server_address, '127.0.0.1')
    now = 2000
    const again = await send(s.port)
    assert.match(again.dot as string, /^250/)
    assert.equal(s.queue.items.size, 1)
  })

  it('maps access(5) actions', async () => {
    const cases: [string, string, RegExp][] = [
      ['REJECT', 'rcpt', /^554 5\.7\.1 Access denied/],
      ['REJECT 5.7.26 no spoofing', 'rcpt', /^554 5\.7\.26 no spoofing/],
      ['DEFER', 'rcpt', /^450 4\.7\.1 Service unavailable/],
      ['550 5.1.1 unknown user', 'rcpt', /^550 5\.1\.1 unknown user/],
      ['452 too many', 'rcpt', /^452 4\.7\.1 too many/],
      ['421 4.7.0 bye', 'rcpt', /^421 4\.7\.0 bye/],
      ['OK', 'dot', /^250/],
      ['DEFER_IF_REJECT', 'dot', /^250/],
      ['WARN watch this', 'dot', /^250/],
      ['FROBNICATE', 'rcpt', /^451 4\.3\.5 Server configuration problem/],
      ['PREPEND no colon', 'rcpt', /^451 4\.3\.5/],
      ['DUNNO\n\naction=DUNNO', 'dot', /^250/],
    ]
    for (const [action, where, want] of cases) {
      const p = await policy(() => action)
      const s = await server({ 'policy.p': { socket: p.socket } })
      const r = await send(s.port)
      assert.match(r[where] ?? '', want, action)
    }
  })

  it('applies end-of-message actions: PREPEND, REDIRECT, BCC, HOLD and DISCARD', async () => {
    const p = await policy((r) =>
      r.recipient === 'b@example.com'
        ? 'PREPEND X-Policy: seen'
        : r.recipient === 'c@example.com'
          ? 'BCC <archive@example.com>'
          : 'DUNNO',
    )
    const s = await server({ 'policy.p': { socket: p.socket } })
    assert.match((await send(s.port, ['b@example.com', 'c@example.com'])).dot as string, /^250/)
    const [q] = [...s.queue.items.values()]
    assert.match(q?.body.toString() ?? '', /^X-Policy: seen\r\n/)
    assert.deepEqual([...s.queue.items.values()].flatMap((x) => x.item.rcpts.map((r) => String(r.address))).sort(), [
      '<archive@example.com>',
      '<b@example.com>',
      '<c@example.com>',
    ])
    for (const [action, queued] of [
      ['REDIRECT postmaster@example.com', ['<postmaster@example.com>']],
      ['HOLD review', []],
      ['HOLD', []],
      ['DISCARD', []],
    ] as const) {
      const p2 = await policy(() => action)
      const s2 = await server({ 'policy.p': { socket: p2.socket } })
      assert.match((await send(s2.port, ['b@example.com'])).dot as string, /^250/, action)
      assert.deepEqual(
        [...s2.queue.items.values()].flatMap((x) => x.item.rcpts.map((r) => String(r.address))),
        queued,
        action,
      )
    }
  })

  it('asks at MAIL and DATA too, over a unix socket', async () => {
    const p = await policy((r) => (r.protocol_state === 'DATA' ? `REJECT ${r.recipient_count} rcpts` : 'DUNNO'), {
      path: path.join(dir, 'policy.sock'),
    })
    const s = await server({
      'policy.m': { socket: p.socket, stage: 'mail' },
      'policy.d': { socket: p.socket, stage: 'data' },
    })
    const r = await send(s.port)
    assert.match(r.data as string, /^554 5\.7\.1 1 rcpts/)
    assert.deepEqual(
      p.requests.map((x) => x.protocol_state),
      ['MAIL', 'DATA'],
    )
  })

  it('applies on_error to a dead, hanging or confused server', async () => {
    const hang = await policy(() => 'hang')
    const closing = await policy(() => 'close')
    const empty = await policy(() => 'x\n\nnoequals')
    for (const sock of [hang.socket, closing.socket, 'inet:127.0.0.1:1']) {
      const s = await server({ 'policy.p': { socket: sock, timeout_ms: 200 } })
      assert.match((await send(s.port)).rcpt as string, /^451 4\.3\.5/, sock)
      const lenient = await server({ 'policy.p': { socket: sock, timeout_ms: 200, on_error: 'continue' } })
      assert.match((await send(lenient.port)).dot as string, /^250/, sock)
    }
    const s = await server({ 'policy.p': { socket: empty.socket } })
    assert.match((await send(s.port)).rcpt as string, /^451 4\.3\.5/)
    assert.match(s.log.text(), /p \(inet:127\.0\.0\.1:\d+\) failed at rcpt/)
  })
})

/** A server that answers every request with these raw bytes. */
async function raw(bytes: string) {
  const server = net.createServer((s) => {
    s.on('error', () => undefined)
    s.on('data', () => s.write(bytes))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  cleanup.push(() => server.close())
  return `inet:127.0.0.1:${(server.address() as net.AddressInfo).port}`
}

describe('policy client', () => {
  it('fails on a reply without action, an endless reply, and drops idle connections', async () => {
    const s = await server({ 'policy.p': { socket: await raw('result=ok\n\n') } })
    assert.match((await send(s.port)).rcpt as string, /^451 4\.3\.5/)
    assert.match(s.log.text(), /policy reply without action=/)
    const long = new PolicyClient(parseSocket(await raw('x'.repeat(70_000))), 1000)
    await assert.rejects(long.query({ a: 1 }), /too long/)
    const p = await policy(() => 'DUNNO')
    const idle = new PolicyClient(parseSocket(p.socket), 1000, 10)
    await idle.query({ a: 1 })
    await new Promise((r) => setTimeout(r, 40))
    await idle.query({ a: 2 })
    idle.close()
  })

  it('sends TLS, AUTH and HELO facts', async () => {
    const p = await policy(() => 'DUNNO')
    const ctx = {
      config: {
        milters: [],
        policies: [{ name: 'p', socket: p.socket, stage: 'rcpt', timeout_ms: 1000, on_error: 'tempfail' }],
      },
      signal: new AbortController().signal,
      session: {
        hello: { verb: 'HELO', host: 'old.test' },
        remote: { ip: '192.0.2.9', port: 4000, host: 'client.example' },
        local: { ip: '192.0.2.1', port: 587 },
        auth: { mechanism: 'PLAIN', username: 'alice' },
        tls: {
          version: 'TLSv1.3',
          cipher: 'TLS_AES_128_GCM_SHA256',
          peer: { subject: 'CN=c', fingerprint256: 'AB:CD' },
        },
      },
      txn: { id: 'T.1', mailParams: {}, mailFrom: null, rcpts: [] },
      results: { add: () => undefined },
    }
    const rcpt = { address: { address: 'b@example.com' } }
    const hooks = policyPlugin.hooks as unknown as Record<string, (c: unknown, r?: unknown) => Promise<unknown>>
    const hook = hooks.rcpt as (c: unknown, r: unknown) => Promise<unknown>
    assert.equal(await hook(ctx, rcpt), undefined)
    assert.deepEqual(
      Object.fromEntries(
        [
          'protocol_name',
          'helo_name',
          'sender',
          'client_name',
          'sasl_method',
          'sasl_username',
          'size',
          'ccert_subject',
          'ccert_fingerprint',
          'encryption_protocol',
          'encryption_cipher',
          'server_port',
        ].map((k) => [k, p.requests[0]?.[k]]),
      ),
      {
        protocol_name: 'SMTP',
        helo_name: 'old.test',
        sender: '',
        client_name: 'client.example',
        sasl_method: 'PLAIN',
        sasl_username: 'alice',
        size: '0',
        ccert_subject: 'CN=c',
        ccert_fingerprint: 'AB:CD',
        encryption_protocol: 'TLSv1.3',
        encryption_cipher: 'TLS_AES_128_GCM_SHA256',
        server_port: '587',
      },
    )
    Object.assign(ctx.session, { hello: null, tls: null, auth: null })
    Object.assign(ctx.txn, { rcpts: [rcpt, rcpt] })
    const data = { ...ctx, config: { ...ctx.config, policies: [{ ...ctx.config.policies[0], stage: 'data' }] } }
    await (hooks.data as (c: unknown) => Promise<unknown>)(data)
    assert.deepEqual(
      [p.requests[1]?.helo_name, p.requests[1]?.recipient, p.requests[1]?.recipient_count],
      ['', '', '2'],
    )
  })

  it('reuses connections and retries once when the server dropped an idle one', async () => {
    const p = await policy(() => 'DUNNO')
    const c = new PolicyClient(parseSocket(p.socket), 1000)
    cleanup.push(() => c.close())
    assert.deepEqual(await c.query({ request: 'smtpd_access_policy' }), { action: 'DUNNO' })
    assert.deepEqual(await c.query({ request: 'smtpd_access_policy' }), { action: 'DUNNO' })
    p.dropConnections()
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(await c.query({ request: 'x' }), { action: 'DUNNO' })
    await assert.rejects(c.query({ request: 'x' }, AbortSignal.abort(new Error('gone'))), /gone/)
  })

  it('encodes and parses the attribute format', () => {
    assert.equal(encodeRequest({ a: 'b\r\nc', n: 1 }), 'a=b c\nn=1\n\n')
    assert.deepEqual(parseReply('action=DUNNO\r\nextra=x=y'), { action: 'DUNNO', extra: 'x=y' })
    assert.throws(() => parseReply('nonsense'), /without '='/)
  })
})
