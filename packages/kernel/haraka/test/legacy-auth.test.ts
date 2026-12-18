import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import diagnostics_channel from 'node:diagnostics_channel'
import { after, before, describe, it } from 'node:test'
import { createServer, type Server } from 'haraka'
import { Client, recordSink } from './support.ts'

/**
 * v3 npm auth plugins that inherit auth/auth_base, installed in node_modules as npm would: one shaped like
 * haraka-plugin-auth-imap (check_plain_passwd against an IMAP server, its own capabilities), one that only gives
 * get_plain_passwd and keeps auth_base's capabilities (PLAIN, LOGIN, CRAM-MD5).
 */
const imapPlugin = `const net = require('node:net')

exports.register = function () {
  this.inherits('auth/auth_base')
  this.cfg = this.config.get('auth_imap.ini')
}

// as some v3 plugins did on private networks: AUTH offered without TLS
exports.hook_capabilities = function (next, connection) {
  const methods = ['PLAIN', 'LOGIN']
  connection.capabilities.push('AUTH ' + methods.join(' '))
  connection.notes.allowed_auth_methods = methods
  next()
}

exports.check_plain_passwd = function (connection, user, passwd, cb) {
  const socket = net.connect(Number(this.cfg.main.port), this.cfg.main.host)
  let buf = ''
  let greeted = false
  socket.setEncoding('utf8')
  socket.on('error', () => cb(false))
  socket.on('data', (d) => {
    buf += d
    if (!buf.endsWith('\\r\\n')) return
    if (!greeted) {
      greeted = true
      buf = ''
      return socket.write('a1 LOGIN "' + user + '" "' + passwd + '"\\r\\n')
    }
    socket.removeAllListeners('data')
    socket.end('a2 LOGOUT\\r\\n')
    cb(/^a1 OK/m.test(buf))
  })
}
`

const passwdPlugin = `exports.register = function () {
  this.inherits('auth/auth_base')
  this.users = this.config.get('auth_passwd.json')
}

exports.get_plain_passwd = function (user, connection, cb) {
  if (user === 'down') return cb(null, { code: 454, message: '4.7.0 Temporary authentication failure' })
  cb(Object.hasOwn(this.users, user) ? this.users[user] : null)
}
`

const brokenPlugin = `exports.register = function () {
  this.inherits('auth/auth_base')
}

exports.check_plain_passwd = function (connection, user, passwd, cb) {
  if (user === 'boom') throw new Error('backend exploded')
  // 'hang': never answers
}

exports.check_cram_md5_passwd = function () {
  throw new Error('backend exploded')
}
`

// RFC 4954 §6: a backend that cannot check the password is a temporary server failure (454), not a wrong password.
// A v3 plugin then answers `cb(false, { code, message })`, as auth_vpopmaild does when vpopmaild is down
// (haraka/Haraka#3745); v3's auth_base `check_user` counts no failed login for it.
const tempfailPlugin = `const DOWN = { code: 454, message: '4.7.0 Temporary authentication failure' }

exports.register = function () {
  this.inherits('auth/auth_base')
}

exports.check_plain_passwd = function (connection, user, passwd, cb) {
  if (user === 'down') return cb(false, DOWN)
  if (user === 'refused') return cb(false, { code: 555, message: '5.7.8 go away' })
  cb(user === 'bob' && passwd === 'hunter2')
}

exports.check_cram_md5_passwd = function (connection, user, passwd, cb) {
  cb(false, user === 'down' ? DOWN : undefined)
}
`

/** An IMAP server that answers LOGIN for one user and keeps every line it reads. */
async function imapServer(user: string, pass: string): Promise<net.Server & { lines: string[] }> {
  const lines: string[] = []
  const server = net.createServer((s) => {
    let buf = ''
    s.setEncoding('utf8')
    s.write('* OK IMAP ready\r\n')
    s.on('data', (d: string) => {
      buf += d
      for (let nl = buf.indexOf('\r\n'); nl >= 0; nl = buf.indexOf('\r\n')) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 2)
        lines.push(line)
        const [tag] = line.split(' ')
        if (/ LOGOUT$/.test(line)) s.end(`* BYE\r\n${tag} OK\r\n`)
        else s.write(line === `a1 LOGIN "${user}" "${pass}"` ? `${tag} OK logged in\r\n` : `${tag} NO bad\r\n`)
      }
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return Object.assign(server, { lines })
}

const fixtures = path.join(import.meta.dirname, '..', '..', '..', '..', 'test', 'fixtures', 'tls')
const b64 = (s: string) => Buffer.from(s).toString('base64')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-v3-auth-'))
const cfg = path.join(root, 'config')
let imap: Awaited<ReturnType<typeof imapServer>>
// v3 plugins and their config resolve from HARAKA, which the legacy loader reads once
process.env.HARAKA = root

function npmPlugin(name: string, source: string): void {
  const dir = path.join(root, 'node_modules', `haraka-plugin-${name}`)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: `haraka-plugin-${name}`, main: 'index.js' }))
  fs.writeFileSync(path.join(dir, 'index.js'), source)
}

async function serve(plugin: string): Promise<{ port: number; server: Server }> {
  fs.writeFileSync(path.join(cfg, 'plugins'), `${plugin}\n`)
  const server = await createServer({ config: { dir: cfg, watch: false }, log: { sinks: [recordSink()] } })
  return { port: (await server.listen())[0]?.info.port ?? 0, server }
}

before(async () => {
  imap = await imapServer('alice@example.com', 'Tr0ub4dor')
  fs.mkdirSync(cfg)
  const files: Record<string, string> = {
    me: 'mx.test\n',
    'http.ini': '[main]\nenabled=false\n',
    'tls.ini': `[main]\nkey=${path.join(fixtures, 'key.pem')}\ncert=${path.join(fixtures, 'cert.pem')}\n`,
    'smtp.ini': '[main]\nnodes=0\nhost_list=example.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=starttls\n',
    'auth_imap.ini': `[main]\nhost=127.0.0.1\nport=${(imap.address() as net.AddressInfo).port}\n`,
    'auth_passwd.json': JSON.stringify({ bob: 'hunter2' }),
  }
  for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(cfg, f), t)
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"install","private":true}')
  npmPlugin('auth-imap', imapPlugin)
  npmPlugin('auth-passwd', passwdPlugin)
  npmPlugin('auth-broken', brokenPlugin)
  npmPlugin('auth-tempfail', tempfailPlugin)
  fs.writeFileSync(path.join(cfg, 'auth-broken.timeout'), '1\n')
})
after(() => {
  imap.close()
  delete process.env.HARAKA
  fs.rmSync(root, { recursive: true, force: true })
})

async function secured(port: number): Promise<Client> {
  const c = await Client.connect(port)
  await c.read()
  await c.send('EHLO client.test')
  assert.match(await c.send('STARTTLS'), /^220 /)
  await c.starttls()
  return c
}

describe('a v3 auth plugin from npm (inherits auth/auth_base)', () => {
  it('logs in through its check_plain_passwd, over TLS only, and the login relays', async () => {
    const { port, server } = await serve('auth-imap')
    try {
      const plain = await Client.connect(port)
      await plain.read()
      assert.doesNotMatch(await plain.send('EHLO client.test'), /AUTH/)
      assert.equal(
        await plain.send(`AUTH PLAIN ${b64('\0alice@example.com\0Tr0ub4dor')}`),
        '530 5.7.0 Must issue a STARTTLS command first',
      )
      plain.close()

      const c = await secured(port)
      assert.match(await c.send('EHLO client.test'), /\n250[- ]AUTH PLAIN LOGIN$/m)
      assert.equal(await c.send(`AUTH PLAIN ${b64('\0alice@example.com\0wrong')}`), '535 5.7.8 Authentication failed')
      assert.equal(
        await c.send(`AUTH PLAIN ${b64('\0alice@example.com\0Tr0ub4dor')}`),
        '235 2.7.0 Authentication successful',
      )
      assert.match(await c.send('MAIL FROM:<alice@example.com>'), /^250 /)
      assert.match(await c.send('RCPT TO:<friend@far.test>'), /^250 /)
      c.close()

      const l = await secured(port)
      await l.send('EHLO client.test')
      assert.match(await l.send('AUTH LOGIN'), /^334 /)
      assert.match(await l.send(b64('alice@example.com')), /^334 /)
      assert.equal(await l.send(b64('Tr0ub4dor')), '235 2.7.0 Authentication successful')
      l.close()
    } finally {
      await server.close()
    }
  })

  it('auth.ini plaintext_without_tls: what its capabilities offer logs in before STARTTLS', async () => {
    fs.writeFileSync(path.join(cfg, 'auth.ini'), '[main]\nplaintext_without_tls=true\n')
    const { port, server } = await serve('auth-imap')
    try {
      const plain = await Client.connect(port)
      await plain.read()
      assert.match(await plain.send('EHLO client.test'), /\n250[- ]AUTH PLAIN LOGIN$/m)
      assert.equal(
        await plain.send(`AUTH PLAIN ${b64('\0alice@example.com\0Tr0ub4dor')}`),
        '235 2.7.0 Authentication successful',
      )
      plain.close()
    } finally {
      fs.rmSync(path.join(cfg, 'auth.ini'))
      await server.close()
    }
  })

  it('a CR or LF in the credentials never reaches its backend', async () => {
    const { port, server } = await serve('auth-imap')
    try {
      const before = imap.lines.length
      const c = await secured(port)
      await c.send('EHLO client.test')
      const injected = 'x" "y"\r\na2 DELETE INBOX\r\na3 LOGIN "alice@example.com'
      assert.equal(await c.send(`AUTH PLAIN ${b64(`\0${injected}\0Tr0ub4dor`)}`), '535 5.7.8 Authentication failed')
      c.close()
      assert.deepEqual(imap.lines.slice(before), [])
    } finally {
      await server.close()
    }
  })

  it("logs in through auth_base's get_plain_passwd checks: PLAIN, LOGIN and CRAM-MD5", async () => {
    const { port, server } = await serve('auth-passwd')
    try {
      const c = await secured(port)
      assert.match(await c.send('EHLO client.test'), /\n250[- ]AUTH PLAIN LOGIN CRAM-MD5$/m)
      assert.equal(await c.send(`AUTH PLAIN ${b64('\0bob\0nope')}`), '535 5.7.8 Authentication failed')
      assert.equal(await c.send(`AUTH PLAIN ${b64('\0bob\0hunter2')}`), '235 2.7.0 Authentication successful')
      c.close()
      for (const [secret, reply] of [
        ['nope', '535 5.7.8 Authentication failed'],
        ['hunter2', '235 2.7.0 Authentication successful'],
      ]) {
        const m = await secured(port)
        await m.send('EHLO client.test')
        const challenge = Buffer.from((await m.send('AUTH CRAM-MD5')).slice(4), 'base64')
        const digest = createHmac('md5', secret as string)
          .update(challenge)
          .digest('hex')
        assert.equal(await m.send(b64(`bob ${digest}`)), reply)
        m.close()
      }
      // since haraka/Haraka#3745 auth_base passes get_plain_passwd's 4xx on to CRAM-MD5; PLAIN still compares
      const d = await secured(port)
      await d.send('EHLO client.test')
      const challenge = Buffer.from((await d.send('AUTH CRAM-MD5')).slice(4), 'base64')
      const digest = createHmac('md5', 'pw').update(challenge).digest('hex')
      assert.equal(await d.send(b64(`down ${digest}`)), '454 4.7.0 Temporary authentication failure')
      assert.equal(await d.send(`AUTH PLAIN ${b64('\0down\0pw')}`), '535 5.7.8 Authentication failed')
      d.close()
    } finally {
      await server.close()
    }
  })

  it('a plugin that throws or does not answer in its timeout fails the login for now', async () => {
    const { port, server } = await serve('auth-broken')
    try {
      const c = await secured(port)
      assert.match(await c.send('EHLO client.test'), /\n250[- ]AUTH PLAIN LOGIN CRAM-MD5$/m)
      for (const user of ['boom', 'hang'])
        assert.equal(await c.send(`AUTH PLAIN ${b64(`\0${user}\0pw`)}`), '454 4.7.0 Temporary authentication failure')
      assert.match(await c.send('AUTH CRAM-MD5'), /^334 /)
      assert.equal(await c.send(b64(`bob ${'0'.repeat(32)}`)), '454 4.7.0 Temporary authentication failure')
      for (const response of ['bob nothex', `b\rob ${'0'.repeat(32)}`]) {
        assert.match(await c.send('AUTH CRAM-MD5'), /^334 /)
        assert.equal(await c.send(b64(response)), '535 5.7.8 Authentication failed')
      }
      assert.equal(await c.send(`AUTH CRAM-MD5 ${b64('bob')}`), '535 5.7.8 Authentication failed')
      assert.equal(await c.send('AUTH SCRAM-SHA-256'), '504 5.5.4 Unrecognized authentication type')
      c.close()
    } finally {
      await server.close()
    }
  })

  it("a plugin's 4xx answer fails the login temporarily: 454, and no failed login is counted", async () => {
    const { port, server } = await serve('auth-tempfail')
    const results: string[] = []
    const onAuth = (m: unknown) => void results.push((m as { result: string }).result)
    diagnostics_channel.channel('haraka:auth').subscribe(onAuth)
    try {
      const c = await secured(port)
      await c.send('EHLO client.test')
      assert.equal(await c.send(`AUTH PLAIN ${b64('\0down\0pw')}`), '454 4.7.0 Temporary authentication failure')
      assert.equal(await c.send(`AUTH PLAIN ${b64('\0bob\0nope')}`), '535 5.7.8 Authentication failed')
      // only a 4xx code is temporary
      assert.equal(await c.send(`AUTH PLAIN ${b64('\0refused\0pw')}`), '535 5.7.8 Authentication failed')
      assert.equal(await c.send(`AUTH PLAIN ${b64('\0bob\0hunter2')}`), '235 2.7.0 Authentication successful')
      c.close()

      const m = await secured(port)
      await m.send('EHLO client.test')
      const challenge = Buffer.from((await m.send('AUTH CRAM-MD5')).slice(4), 'base64')
      const digest = createHmac('md5', 'pw').update(challenge).digest('hex')
      assert.equal(await m.send(b64(`down ${digest}`)), '454 4.7.0 Temporary authentication failure')
      m.close()
      // `temporary` is the result that tells no failure sink (v3's auth_fails) about the login
      assert.deepEqual(results, ['temporary', 'bad-credentials', 'bad-credentials', 'ok', 'temporary'])
    } finally {
      diagnostics_channel.channel('haraka:auth').unsubscribe(onAuth)
      await server.close()
    }
  })

  it('auth = none on the listener: the plugin offers no AUTH there, and its valid password does not log in', async () => {
    const ini = path.join(cfg, 'smtp.ini')
    const original = fs.readFileSync(ini, 'utf8')
    fs.writeFileSync(ini, original.replace('tls=starttls\n', 'tls=starttls\nauth=none\n'))
    const { port, server } = await serve('auth-passwd')
    try {
      const c = await secured(port)
      assert.doesNotMatch(await c.send('EHLO client.test'), /AUTH/)
      assert.equal(await c.send(`AUTH PLAIN ${b64('\0bob\0hunter2')}`), '500 5.5.1 Unrecognized command')
      await c.send('MAIL FROM:<bob@example.com>')
      assert.match(await c.send('RCPT TO:<x@far.test>'), /^550 5\.7\.1 /)
      c.close()
    } finally {
      fs.writeFileSync(ini, original)
      await server.close()
    }
  })

  it('prevent_credential_leaks refuses a message quoting the login and password, as in v3', async () => {
    const { port, server } = await serve('auth-imap\nprevent_credential_leaks')
    try {
      for (const [login, body, reply] of [
        [
          `AUTH PLAIN ${b64('\0alice@example.com\0Tr0ub4dor')}`,
          'my login is alice@example.com, password Tr0ub4dor',
          /^550 5\.7\.1 Credential leak detected/,
        ],
        [`AUTH PLAIN ${b64('\0alice@example.com\0Tr0ub4dor')}`, 'nothing to see', /^250 /],
      ] as const) {
        const c = await secured(port)
        await c.send('EHLO client.test')
        assert.equal(await c.send(login), '235 2.7.0 Authentication successful')
        await c.send('MAIL FROM:<alice@example.com>')
        await c.send('RCPT TO:<friend@far.test>')
        assert.match(await c.send('DATA'), /^354 /)
        c.write(`Subject: hi\r\n\r\n${body}\r\n.\r\n`)
        assert.match(await c.read(), reply)
        c.close()
      }
    } finally {
      await server.close()
    }
  })
})
