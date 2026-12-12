import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createLogger } from '#core'
import { Authenticator, type SaslContext } from '#sasl'
import { createServer, type Server } from 'haraka'
import { bounded } from '@haraka/testing'
import { Client, recordSink } from '../support.ts'
import {
  type VpopmaildTarget,
  vpopmaildDirectory,
  vpopmaildLogin,
  vpopmaildPlugin,
  vpopmaildSchema,
} from '../../src/plugin-bundled/index.ts'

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

/** A port nothing listens on: bound, then released. */
async function refusedPort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = portOf(server)
  await new Promise<void>((r) => server.close(() => r()))
  return port
}

let root: string
let server: Server
let port: number
const peers: net.Server[] = []
let main: Awaited<ReturnType<typeof vpopmaild>>
const fixtures = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'test', 'fixtures', 'tls')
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

async function login(user: string, pass: string, at = port): Promise<Client> {
  const c = await Client.connect(at)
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
    // these spellings missed the native port's name and found v3.4.2's file in haraka/v3, which v4 no longer ships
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

  it('a session that ends before the slogin reply is unavailable, a temporary failure that records no failed login; a wrong password records one', async () => {
    // the greeting in two pieces, so the parser sees one line; nothing may be sent back
    const sent: string[] = []
    const split = net.createServer((s) => {
      s.setEncoding('utf8')
      s.on('data', (d: string) => void sent.push(d))
      s.write('-ERR busy')
      setTimeout(() => s.write(', try later\r\n'), 5)
    })
    const grumpy = await vpopmaild({}, '-ERR go away\r\n')
    const vanish = net.createServer((s) => {
      s.write('+OK \r\n')
      s.on('data', () => s.destroy())
    })
    // greets, then resets the connection when `slogin` arrives: an error mid-session
    const reset = net.createServer((s) => {
      s.write('+OK \r\n')
      s.on('data', () => s.resetAndDestroy())
    })
    const silent = net.createServer(() => undefined)
    peers.push(grumpy, split, vanish, reset, silent)
    for (const p of [split, vanish, reset, silent]) await new Promise<void>((r) => p.listen(0, '127.0.0.1', r))
    const refused = { host: '127.0.0.1', port: await refusedPort() }
    const cases: readonly (readonly [string, VpopmaildTarget])[] = [
      ['the connection is refused', refused],
      ['the greeting is not +OK, in two pieces', { host: '127.0.0.1', port: portOf(split) }],
      ['the greeting is not +OK', { host: '127.0.0.1', port: portOf(grumpy) }],
      ['it closes after the greeting, before the slogin reply', { host: '127.0.0.1', port: portOf(vanish) }],
      ['it resets the connection when slogin arrives', { host: '127.0.0.1', port: portOf(reset) }],
      ['it never answers', { host: '127.0.0.1', port: portOf(silent) }],
      ['the connection itself is not answered', { host: '192.0.2.1', port: 89 }],
    ]
    const failures: { username: string; reason: string }[] = []
    const attempt = (target: VpopmaildTarget) =>
      new Authenticator({
        directory: vpopmaildDirectory(() => target, log, 200),
        log,
        throttle: { check: async () => ({ blocked: false }), record: (e) => void failures.push(e), success() {} },
      })
    const ctx: SaslContext = { protocol: 'smtp', remoteIp: '192.0.2.1', tls: null, service: 'smtp', host: 'mx.test' }
    for (const [name, target] of cases) {
      assert.equal(await vpopmaildLogin(target, 'u', 'p', log, 200), 'unavailable', name)
      const result = await attempt(target).password(ctx, 'PLAIN', 'u@d.test', 'pw', null)
      assert.ok(!result.ok, name)
      assert.equal(result.reason, 'temporary', name)
    }
    assert.equal(failures.length, 0)
    assert.deepEqual(sent, [])
    await assert.rejects(
      vpopmaildDirectory(() => refused, log, 200).verifyPassword('vpopmaild:u@d.test' as never, 'pw'),
      {
        code: 'AUTH_BACKEND',
        temporary: true,
      },
    )
    const working = { host: '127.0.0.1', port: portOf(main) }
    assert.equal(await vpopmaildLogin(working, 'alice@example.com', 'nope', log), false)
    assert.equal(await vpopmaildLogin(working, 'alice@example.com', 'pw-a', log), true)
    const wrong = await attempt(working).password(ctx, 'PLAIN', 'alice@example.com', 'nope', null)
    assert.ok(!wrong.ok)
    assert.equal(wrong.reason, 'bad-credentials')
    assert.deepEqual(
      failures.map((f) => [f.username, f.reason]),
      [['alice@example.com', 'bad-credentials']],
    )
    assert.equal((await attempt(working).password(ctx, 'PLAIN', 'alice@example.com', 'pw-a', null)).ok, true)
    assert.equal(failures.length, 1)
  })

  it('gives the whole session one deadline: bytes without a line break do not extend it', async () => {
    const dribble = net.createServer((s) => {
      // the login drops the connection with bytes still coming: the reset it answers with is expected
      s.on('error', () => undefined)
      s.write('+OK ')
      const timer = setInterval(() => s.write('x'), 10)
      s.on('close', () => clearInterval(timer))
    })
    await new Promise<void>((r) => dribble.listen(0, '127.0.0.1', r))
    try {
      const login = vpopmaildLogin({ host: '127.0.0.1', port: portOf(dribble) }, 'u', 'p', log, 200)
      assert.equal(await bounded(login, 'the session deadline to end the login'), 'unavailable')
    } finally {
      dribble.close()
    }
  })

  it('answers 454, as a temporary failure, when vpopmaild cannot be reached or stops before a verdict; a wrong password gets 535', async () => {
    const grumpy = await vpopmaild({}, '-ERR go away\r\n')
    const reset = net.createServer((s) => {
      s.write('+OK \r\n')
      s.on('data', () => s.resetAndDestroy())
    })
    const vanish = net.createServer((s) => {
      s.write('+OK \r\n')
      s.on('data', () => s.destroy())
    })
    const silent = net.createServer(() => undefined)
    peers.push(grumpy, reset, vanish, silent)
    for (const p of [reset, vanish, silent]) await new Promise<void>((r) => p.listen(0, '127.0.0.1', r))
    // its own config dir, removed with `root`: the peers above are the vpopmaild of its domains
    const dir = path.join(root, 'down')
    fs.cpSync(path.join(root, 'config'), dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'auth_vpopmaild.ini'),
      [
        '[main]',
        'host=127.0.0.1',
        `port=${await refusedPort()}`,
        `[example.com]\nport=${portOf(main)}`,
        `[grumpy.test]\nport=${portOf(grumpy)}`,
        `[reset.test]\nport=${portOf(reset)}`,
        `[vanish.test]\nport=${portOf(vanish)}`,
        `[silent.test]\nport=${portOf(silent)}`,
      ].join('\n'),
    )
    // the plugin gives a session 30 s; this one ends a silent session in 200 ms
    const down = await createServer({
      config: { dir, watch: false },
      plugins: [vpopmaildPlugin(200)],
      log: { sinks: [recordSink()] },
    })
    const at = (await down.listen())[0]?.info.port ?? 0
    const results: string[] = []
    const onAuth = (m: unknown) => void results.push((m as { result: string }).result)
    diagnostics_channel.channel('haraka:auth').subscribe(onAuth)
    const users = ['u@down.test', 'u@grumpy.test', 'u@reset.test', 'u@vanish.test', 'u@silent.test']
    try {
      for (const user of users) {
        const c = await login(user, 'pw', at)
        assert.equal((c as Client & { reply?: string }).reply, '454 4.7.0 Temporary authentication failure', user)
        c.close()
      }
      assert.deepEqual(
        results,
        users.map(() => 'temporary'),
      )
      const bad = await login('alice@example.com', 'nope', at)
      assert.equal((bad as Client & { reply?: string }).reply, '535 5.7.8 Authentication failed')
      assert.equal(results.at(-1), 'bad-credentials')
      bad.close()
    } finally {
      diagnostics_channel.channel('haraka:auth').unsubscribe(onAuth)
      await down.close()
    }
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

  it('ends the session as unavailable when vpopmaild streams an oversized line (#3671)', async () => {
    // a line that never ends, and one whole line over the bound
    for (const line of [`+OK ${'a'.repeat(10_000)}`, `+OK ${'a'.repeat(10_000)}\r\n`]) {
      const flood = net.createServer((s) => {
        s.write(line)
      })
      await new Promise<void>((r) => flood.listen(0, '127.0.0.1', r))
      peers.push(flood)
      // the login deadline is far past the bound: only the oversized line can end it in time
      const login = vpopmaildLogin({ host: '127.0.0.1', port: portOf(flood) }, 'u', 'p', log, 10 * 60_000)
      assert.equal(await bounded(login, 'the login to end on the oversized line'), 'unavailable')
    }
  })

  it('reads auth_vpopmaild.ini as v3 did', () => {
    const v = (x: unknown) =>
      (vpopmaildSchema['~standard'].validate(x) as unknown as { value: Record<string, unknown> }).value
    assert.deepEqual(v(undefined), { main: { host: '127.0.0.1', port: 89 }, domains: new Map(), constrainSender: true })
    assert.equal(v({ main: { constrain_sender: 'false' } }).constrainSender, false)
  })
})
