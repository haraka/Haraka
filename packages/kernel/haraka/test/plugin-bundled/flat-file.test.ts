import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createServer, definePlugin, type Server } from 'haraka'
import { Client, recordSink } from '../support.ts'
import { flatFileDirectory, flatFileSchema } from '../../src/plugin-bundled/index.ts'

/** auth/flat_file through the real server: an unchanged auth_flat_file.ini, SMTP AUTH after STARTTLS. */
let root: string
let server: Server
let port: number
const fixtures = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'test', 'fixtures', 'tls')
const b64 = (s: string) => Buffer.from(s).toString('base64')
const authResults: string[][] = []
const capture = definePlugin({
  name: 'capture',
  hooks: { data_post: (ctx) => void authResults.push([...ctx.txn.headers.get('Authentication-Results')]) },
})

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-x-parity-auth-'))
  const cfg = path.join(root, 'config')
  fs.mkdirSync(cfg)
  const files: Record<string, string> = {
    me: 'mx.test\n',
    'http.ini': '[main]\nenabled=false\n',
    'tls.ini': `[main]\nkey=${path.join(fixtures, 'key.pem')}\ncert=${path.join(fixtures, 'cert.pem')}\n`,
    'smtp.ini': '[main]\nnodes=0\nhost_list=example.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=starttls\n',
    plugins: 'auth/flat_file\nprevent_credential_leaks\ncapture\n',
    'auth_flat_file.ini':
      '[core]\nmethods=PLAIN,LOGIN,CRAM-MD5,DIGEST-MD5\n\n[users]\nalice@example.com=Tr0ub4dor\nbob=hunter2\ncarol@corp.local=s3cret\n',
  }
  for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(cfg, f), t)
  server = await createServer({
    config: { dir: cfg, watch: false },
    plugins: [capture],
    log: { sinks: [recordSink()] },
  })
  port = (await server.listen())[0]?.info.port ?? 0
})
after(async () => {
  await server.close()
  fs.rmSync(root, { recursive: true, force: true })
})

async function secured(): Promise<Client> {
  const c = await Client.connect(port)
  await c.read()
  await c.send('EHLO client.test')
  assert.match(await c.send('STARTTLS'), /^220 /)
  await c.starttls()
  await c.send('EHLO client.test')
  return c
}

describe('auth/flat_file', () => {
  // v3 #3718: RFC 3207 §4.2 discards all pre-TLS state, so AUTH (any mechanism) happens inside TLS
  it('offers the [core] methods after TLS only and logs in the [users]', async () => {
    const plain = await Client.connect(port)
    await plain.read()
    assert.doesNotMatch(await plain.send('EHLO client.test'), /AUTH/)
    assert.equal(await plain.send('AUTH CRAM-MD5'), '530 5.7.0 Must issue a STARTTLS command first')
    assert.equal(
      await plain.send(`AUTH PLAIN ${b64('\0alice@example.com\0Tr0ub4dor')}`),
      '530 5.7.0 Must issue a STARTTLS command first',
    )
    plain.close()
    const c = await secured()
    assert.match(await c.send('EHLO client.test'), /\n250[- ]AUTH PLAIN LOGIN CRAM-MD5$/m)
    assert.equal(await c.send(`AUTH PLAIN ${b64('\0alice@example.com\0wrong')}`), '535 5.7.8 Authentication failed')
    assert.equal(
      await c.send(`AUTH PLAIN ${b64('\0alice@example.com\0Tr0ub4dor')}`),
      '235 2.7.0 Authentication successful',
    )
    c.close()
    const l = await secured()
    assert.match(await l.send('AUTH LOGIN'), /^334 /)
    assert.match(await l.send(b64('bob')), /^334 /)
    assert.equal(await l.send(b64('hunter2')), '235 2.7.0 Authentication successful')
    l.close()
  })

  it('logs in with CRAM-MD5 from the plaintext password', async () => {
    const c = await secured()
    const challenge = Buffer.from((await c.send('AUTH CRAM-MD5')).slice(4), 'base64')
    const digest = createHmac('md5', 'hunter2').update(challenge).digest('hex')
    assert.equal(await c.send(b64(`bob ${digest}`)), '235 2.7.0 Authentication successful')
    c.close()
  })

  it('constrain_sender: MAIL FROM must share the login organizational domain', async () => {
    const c = await secured()
    await c.send(`AUTH PLAIN ${b64('\0alice@example.com\0Tr0ub4dor')}`)
    assert.equal(
      await c.send('MAIL FROM:<ceo@other.org>'),
      "550 5.7.1 Envelope domain 'other.org' doesn't match AUTH domain 'example.com'",
    )
    assert.match(await c.send('MAIL FROM:<alice@mail.example.com>'), /^250 /)
    c.close()
  })

  // GHSA-mvf9-pf53-w377 (v3 #3727): a login without a domain was not constrained at all
  it('GHSA-mvf9-pf53-w377: a login without a domain sends only from a local domain', async () => {
    const b = await secured()
    await b.send(`AUTH PLAIN ${b64('\0bob\0hunter2')}`)
    assert.equal(
      await b.send('MAIL FROM:<ceo@where.test>'),
      "550 5.7.1 Envelope domain 'where.test' isn't a local domain",
    )
    assert.match(await b.send('MAIL FROM:<bob@example.com>'), /^250 /)
    await b.send('RSET')
    assert.match(await b.send('MAIL FROM:<bob@mail.example.com>'), /^250 /)
    await b.send('RSET')
    assert.match(await b.send('MAIL FROM:<>'), /^250 /)
    b.close()
  })

  it('constrain_sender: a domain without a public suffix matches only itself', async () => {
    const c = await secured()
    await c.send(`AUTH PLAIN ${b64('\0carol@corp.local\0s3cret')}`)
    assert.equal(
      await c.send('MAIL FROM:<ceo@other.local>'),
      "550 5.7.1 Envelope domain 'other.local' doesn't match AUTH domain 'corp.local'",
    )
    assert.match(await c.send('MAIL FROM:<carol@corp.local>'), /^250 /)
    c.close()
  })

  it('GHSA-xf4w-8v5p-24pc: an Object.prototype member is no account, whatever its known password', async () => {
    for (const user of ['__proto__', 'constructor', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', 'toString']) {
      const known = String(({} as Record<string, unknown>)[user])
      const c = await secured()
      const challenge = Buffer.from((await c.send('AUTH CRAM-MD5')).slice(4), 'base64')
      const digest = createHmac('md5', known).update(challenge).digest('hex')
      assert.equal(await c.send(b64(`${user} ${digest}`)), '535 5.7.8 Authentication failed', user)
      assert.equal(await c.send(`AUTH PLAIN ${b64(`\0${user}\0${known}`)}`), '535 5.7.8 Authentication failed', user)
      c.close()
    }
  })

  it('GHSA-m346-w4v7-3x26: a failed AUTH username adds no Authentication-Results clause', async () => {
    const forged = 'x; dkim=pass header.d=bank.example; spf=pass smtp.mailfrom=bank.example; dmarc=pass'
    const c = await secured()
    assert.equal(await c.send(`AUTH PLAIN ${b64(`\0${forged}\0anything`)}`), '535 5.7.8 Authentication failed')
    await c.send('MAIL FROM:<ceo@bank.example>')
    assert.match(await c.send('RCPT TO:<alice@example.com>'), /^250 /)
    assert.match(await c.send('DATA'), /^354 /)
    authResults.length = 0
    c.write('From: ceo@bank.example\r\nSubject: wire\r\n\r\npay\r\n.\r\n')
    await c.read()
    c.close()
    assert.equal(authResults.length, 1)
    assert.doesNotMatch(authResults.join('\n'), /=pass/)
  })
})

describe('auth.ini plaintext_without_tls', () => {
  it('on: the [core] methods are offered and log in before STARTTLS', async () => {
    const cfg = path.join(root, 'config-plaintext')
    fs.cpSync(path.join(root, 'config'), cfg, { recursive: true })
    fs.writeFileSync(path.join(cfg, 'plugins'), 'auth/flat_file\n')
    fs.writeFileSync(path.join(cfg, 'auth.ini'), '[main]\nplaintext_without_tls=true\n')
    const s = await createServer({ config: { dir: cfg, watch: false }, log: { sinks: [recordSink()] } })
    try {
      const p = (await s.listen())[0]?.info.port ?? 0
      const c = await Client.connect(p)
      await c.read()
      assert.match(await c.send('EHLO client.test'), /\n250[- ]AUTH PLAIN LOGIN CRAM-MD5$/m)
      assert.equal(await c.send(`AUTH PLAIN ${b64('\0bob\0hunter2')}`), '235 2.7.0 Authentication successful')
      c.close()
      const m = await Client.connect(p)
      await m.read()
      await m.send('EHLO client.test')
      const challenge = Buffer.from((await m.send('AUTH CRAM-MD5')).slice(4), 'base64')
      const digest = createHmac('md5', 'hunter2').update(challenge).digest('hex')
      assert.equal(await m.send(b64(`bob ${digest}`)), '235 2.7.0 Authentication successful')
      m.close()
    } finally {
      await s.close()
    }
  })
})

describe('auth_flat_file.ini', () => {
  it('reads methods, constrain_sender (default true) and users', () => {
    const v = (x: unknown) =>
      (flatFileSchema['~standard'].validate(x) as unknown as { value: { methods: string[]; constrainSender: boolean } })
        .value
    assert.deepEqual(v(undefined), { methods: [], constrainSender: true, users: new Map() })
    assert.equal(v({ core: { constrain_sender: 'false', methods: 'plain, login' } }).constrainSender, false)
    assert.deepEqual(v({ core: { methods: 'plain, login' } }).methods, ['PLAIN', 'LOGIN'])
  })

  it('the directory knows logins only', async () => {
    const d = flatFileDirectory(() => new Map([['u', 'p']]))
    assert.equal((await d.principal('flat_file:u' as never))?.name, 'u')
    assert.equal(await d.principal('flat_file:x' as never), null)
    assert.deepEqual(await d.resolveAddress('u@x'), { type: 'unknown' })
    assert.equal(await d.domain('x'), null)
    assert.equal((await d.verifyPassword('flat_file:x' as never, '')).ok, false)
    assert.equal(typeof (await d.cramMd5?.('flat_file:x' as never)), 'string')
  })
})

const message = (parts: string) =>
  `Subject: hello\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n${parts}--b--\r\n`
const part = (type: string, body: string, encoding = '7bit') =>
  `--b\r\nContent-Type: ${type}\r\nContent-Transfer-Encoding: ${encoding}\r\n\r\n${body}\r\n`

async function sendAs(login: (c: Client) => Promise<void>, body: string): Promise<string> {
  const c = await secured()
  await login(c)
  await c.send('MAIL FROM:<alice@example.com>')
  await c.send('RCPT TO:<friend@far.test>')
  await c.send('DATA')
  c.write(`${body}.\r\n`)
  const r = await c.read()
  c.close()
  return r
}
const plainLogin = async (c: Client) => void (await c.send(`AUTH PLAIN ${b64('\0alice@example.com\0Tr0ub4dor')}`))
const LEAK = '550 5.7.1 Credential leak detected: never give out your username/password to anyone!'

describe('prevent_credential_leaks (native)', () => {
  it('refuses a text part holding the PLAIN login and password, in any transfer encoding and charset', async () => {
    const leak = Buffer.from('my login is ALICE and my password is Tr0ub4dor').toString('base64')
    assert.equal(await sendAs(plainLogin, message(part('text/plain; charset=utf-8', leak, 'base64'))), LEAK)
    assert.equal(
      await sendAs(plainLogin, message(part('text/html; charset=x-bogus', '<p>alice / Tr0ub4dor</p>'))),
      LEAK,
    )
    const split = message(part('text/plain', 'user alice') + part('text/plain', 'password Tr0ub4dor'))
    assert.match(await sendAs(plainLogin, split), /^250 /)
    assert.match(await sendAs(plainLogin, message(part('application/octet-stream', 'alice Tr0ub4dor'))), /^250 /)
  })

  it('finds a LOGIN password inside an attached message; CRAM-MD5 logins have no password to look for', async () => {
    const login = async (c: Client) => {
      await c.send('AUTH LOGIN')
      await c.send(b64('bob'))
      await c.send(b64('hunter2'))
    }
    const inner = 'Subject: fwd\r\nContent-Type: text/plain; charset=iso-8859-1\r\n\r\nbob uses hunter2\r\n'
    assert.equal(await sendAs(login, message(part('message/rfc822', inner))), LEAK)
    const cram = async (c: Client) => {
      const challenge = Buffer.from((await c.send('AUTH CRAM-MD5')).slice(4), 'base64')
      await c.send(b64(`bob ${createHmac('md5', 'hunter2').update(challenge).digest('hex')}`))
    }
    assert.match(await sendAs(cram, message(part('text/plain', 'bob uses hunter2'))), /^250 /)
  })
})
