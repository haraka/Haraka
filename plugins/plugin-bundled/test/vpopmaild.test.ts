import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createLogger } from '@haraka/core'
import { createServer, type Server } from 'haraka'
import { bounded } from '@haraka/testing'
import { Client, recordSink } from '../../../packages/kernel/haraka/test/support.ts'
import { vpopmaildDirectory, vpopmaildLogin, vpopmaildSchema } from '../src/index.ts'

/**
 * A stand-in vpopmaild: `+OK` greeting, then one answer per line: `slogin user password` against `users`, `+OK` to
 * any other command. Every line received is kept in `received`.
 */
async function vpopmaild(
  users: Record<string, string>,
  greeting = '+OK \r\n',
): Promise<net.Server & { received: string[] }> {
  const received: string[] = []
  const server = net.createServer((s) => {
    let buf = ''
    s.setEncoding('utf8')
    s.write(greeting)
    s.on('data', (d: string) => {
      buf += d
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl).replace(/\r$/, '')
        buf = buf.slice(nl + 1)
        received.push(line)
        const [cmd, user = '', pass] = line.split(' ')
        if (cmd === 'quit') return s.end()
        if (cmd === 'slogin') s.write(users[user] === pass ? '+OK\r\n' : '-ERR bad login\r\n')
        else s.write('+OK\r\n')
      }
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return Object.assign(server, { received })
}
const portOf = (s: net.Server) => (s.address() as net.AddressInfo).port

let root: string
let server: Server
let port: number
const peers: net.Server[] = []
let main: Awaited<ReturnType<typeof vpopmaild>>
const fixtures = path.join(import.meta.dirname, '..', '..', '..', 'test', 'fixtures', 'tls')
const b64 = (s: string) => Buffer.from(s).toString('base64')
const log = createLogger({ sinks: [], level: 'emerg' }, { scope: 'boot' })

before(async () => {
  main = await vpopmaild({ 'alice@example.com': 'pw-a', 'carol@example.com': 'two words' })
  const other = await vpopmaild({ 'bob@example.net': 'pw-b' })
  peers.push(main, other)
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-x-parity-vpop-'))
  const cfg = path.join(root, 'config')
  fs.mkdirSync(cfg)
  const files: Record<string, string> = {
    me: 'mx.test\n',
    'http.ini': '[main]\nenabled=false\n',
    'tls.ini': `[main]\nkey=${path.join(fixtures, 'key.pem')}\ncert=${path.join(fixtures, 'cert.pem')}\n`,
    'smtp.ini': '[main]\nnodes=0\nhost_list=example.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=starttls\n',
    plugins: 'auth/auth_vpopmaild\n',
    'auth_vpopmaild.ini': `[main]\nhost=127.0.0.1\nport=${portOf(main)}\n[example.net]\nport=${portOf(other)}\n`,
  }
  for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(cfg, f), t)
  server = await createServer({ config: { dir: cfg, watch: false }, log: { sinks: [recordSink()] } })
  port = (await server.listen())[0]?.info.port ?? 0
})
after(async () => {
  await server.close()
  for (const p of peers) p.close()
  fs.rmSync(root, { recursive: true, force: true })
})

async function login(user: string, pass: string): Promise<Client> {
  const c = await Client.connect(port)
  await c.read()
  await c.send('EHLO client.test')
  await c.send('STARTTLS')
  await c.starttls()
  await c.send('EHLO client.test')
  ;(c as Client & { reply?: string }).reply = await c.send(`AUTH PLAIN ${b64(`\0${user}\0${pass}`)}`)
  return c
}

describe('auth/auth_vpopmaild', () => {
  it('logs in through vpopmaild, per domain section, and constrains the sender', async () => {
    const a = await login('alice@example.com', 'pw-a')
    assert.equal((a as Client & { reply?: string }).reply, '235 2.7.0 Authentication successful')
    assert.match(await a.send('MAIL FROM:<ceo@other.org>'), /^550 5\.7\.1 Envelope domain 'other\.org'/)
    a.close()
    const b = await login('bob@example.net', 'pw-b')
    assert.equal((b as Client & { reply?: string }).reply, '235 2.7.0 Authentication successful')
    b.close()
    const bad = await login('alice@example.com', 'nope')
    assert.equal((bad as Client & { reply?: string }).reply, '535 5.7.8 Authentication failed')
    bad.close()
  })

  it('GHSA-jf33-q6fh-xr2g: never writes a credential with a control character or a space in the login to vpopmaild', async () => {
    const target = { host: '127.0.0.1', port: portOf(main) }
    main.received.length = 0
    for (const [user, pass] of [
      ['alice@example.com', 'x\r\nadd_user mallory@example.com pw'],
      ['alice@example.com', 'x\nmod_user alice@example.com -C pw'],
      ['alice@example.com', 'pw-a\0'],
      ['alice@example.com\r\nquit', 'pw-a'],
      ['alice@example.com\tx', 'pw-a'],
      ['alice@example.com pw-a', 'pw-a'],
    ] as const) {
      assert.equal(await vpopmaildLogin(target, user, pass, log), false, JSON.stringify([user, pass]))
    }
    assert.deepEqual(main.received, [])
  })

  it('refuses a password with a space without asking vpopmaild', async () => {
    main.received.length = 0
    assert.equal(
      await vpopmaildLogin({ host: '127.0.0.1', port: portOf(main) }, 'carol@example.com', 'two words', log),
      false,
    )
    assert.deepEqual(main.received, [])
  })

  it('SMTP AUTH LOGIN with CR/LF in the password reaches no vpopmaild command', async () => {
    main.received.length = 0
    const c = await Client.connect(port)
    await c.read()
    await c.send('EHLO client.test')
    await c.send('STARTTLS')
    await c.starttls()
    await c.send('EHLO client.test')
    assert.match(await c.send('AUTH LOGIN'), /^334 /)
    assert.match(await c.send(b64('alice@example.com')), /^334 /)
    assert.match(await c.send(b64('pw-a\r\nadd_user mallory@example.com pw')), /^535 /)
    c.close()
    assert.deepEqual(main.received, [])
  })

  it('no spelling of the name loads the v3 copy: the native port is the only auth_vpopmaild', async () => {
    // a v3 auth plugin is never asked for AUTH (the session answers it), but it loaded and advertised AUTH in EHLO;
    // these spellings missed the native port's name and found v3.4.2's file in @haraka/legacy, which v4 no longer ships
    for (const [i, name] of [
      'auth/./auth_vpopmaild',
      './auth/auth_vpopmaild',
      'auth//auth_vpopmaild',
      'Auth/auth_vpopmaild',
    ].entries()) {
      // a dir per spelling, removed with `root`: a refused start may still be writing into its config dir
      const dir = path.join(root, `spelling-${i}`)
      fs.cpSync(path.join(root, 'config'), dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'plugins'), `${name}\n`)
      await assert.rejects(
        createServer({ config: { dir, watch: false }, log: { sinks: [recordSink()] } }),
        (e: { code?: string }) => e.code === 'PLUGIN_NOT_FOUND',
        name,
      )
    }
  })

  it('constrain_sender=false lets a login send as any domain', async () => {
    const ini = path.join(root, 'config', 'auth_vpopmaild.ini')
    fs.writeFileSync(ini, `${fs.readFileSync(ini, 'utf8').replace('[main]', '[main]\nconstrain_sender=false')}`)
    const open = await createServer({
      config: { dir: path.join(root, 'config'), watch: false },
      log: { sinks: [recordSink()] },
    })
    const p = (await open.listen())[0]?.info.port ?? 0
    try {
      const c = await Client.connect(p)
      await c.read()
      await c.send('EHLO client.test')
      await c.send('STARTTLS')
      await c.starttls()
      await c.send('EHLO client.test')
      assert.match(await c.send(`AUTH PLAIN ${b64('\0alice@example.com\0pw-a')}`), /^235 /)
      assert.match(await c.send('MAIL FROM:<ceo@other.org>'), /^250 /)
      c.close()
    } finally {
      await open.close()
    }
  })

  it('fails a login on a bad greeting, a closed connection or an unreachable host', async () => {
    const grumpy = await vpopmaild({}, '-ERR go away\r\n')
    peers.push(grumpy)
    assert.equal(await vpopmaildLogin({ host: '127.0.0.1', port: portOf(grumpy) }, 'u', 'p', log), false)
    const closed = net.createServer()
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r))
    const dead = portOf(closed)
    await new Promise<void>((r) => closed.close(() => r()))
    assert.equal(await vpopmaildLogin({ host: '127.0.0.1', port: dead }, 'u', 'p', log), false)
    const silent = net.createServer(() => undefined)
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r))
    peers.push(silent)
    assert.equal(await vpopmaildLogin({ host: '127.0.0.1', port: portOf(silent) }, 'u', 'p', log, 50), false)
  })

  it('the directory takes any login and knows nothing else', async () => {
    const d = vpopmaildDirectory(() => ({ host: '127.0.0.1', port: 1 }), log)
    assert.equal((await d.lookup('x@y'))?.id, 'vpopmaild:x@y')
    assert.equal(await d.lookup('x@y\r\nquit'), null)
    assert.equal(await d.lookup('x@y pw'), null)
    assert.equal(await d.principal('vpopmaild:x@y' as never), null)
    assert.deepEqual(await d.resolveAddress('x@y'), { type: 'unknown' })
    assert.equal(await d.domain('y'), null)
  })

  it('fails and closes when vpopmaild streams an oversized line (#3671)', async () => {
    const flood = net.createServer((s) => {
      s.write(`+OK ${'a'.repeat(10_000)}`)
    })
    await new Promise<void>((r) => flood.listen(0, '127.0.0.1', r))
    peers.push(flood)
    // the login timeout is far past the bound: only the oversized line can end it in time
    const login = vpopmaildLogin({ host: '127.0.0.1', port: portOf(flood) }, 'u', 'p', log, 10 * 60_000)
    assert.equal(await bounded(login, 'the login to fail on the oversized line'), false)
  })

  it('reads auth_vpopmaild.ini as v3 did', () => {
    const v = (x: unknown) =>
      (vpopmaildSchema['~standard'].validate(x) as unknown as { value: Record<string, unknown> }).value
    assert.deepEqual(v(undefined), { main: { host: '127.0.0.1', port: 89 }, domains: new Map(), constrainSender: true })
    assert.equal(v({ main: { constrain_sender: 'false' } }).constrainSender, false)
  })
})
