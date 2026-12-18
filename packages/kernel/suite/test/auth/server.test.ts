import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { after, before, test } from 'node:test'
import type { LogRecord, Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { waitFor } from '@haraka/testing'
import { Client } from '../../../haraka/test/support.ts'
import { scramClient } from './support.ts'

// The auth service composed by the real server (library mode): SMTP AUTH over the shared SASL service, and the
// HTTP mounts on the shared listener.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-auth-server-'))
const pem = (name: string) =>
  fs.readFileSync(path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'test', 'fixtures', 'tls', name), 'utf8')
const records: LogRecord[] = []
let server: Server

before(async () => {
  const accounts = path.join(tmp, 'accounts.json')
  fs.writeFileSync(accounts, JSON.stringify({ accounts: [{ login: 'alice@suite.test', password: 'alice-password' }] }))
  server = await createServer({
    config: {
      services: ['auth', 'store', 'smtp', 'imap', 'pop3'],
      ban: { main: { allowlist: ['192.0.2.0/24'] } },
      me: 'mail.suite.test',
      tls: { main: { key: pem('key.pem'), cert: pem('cert.pem') } },
      smtp: {
        'listener:mx': { host: '127.0.0.1', port: 0, tls: 'starttls', auth: 'none' },
        'listener:submission': { host: '127.0.0.1', port: 0, tls: 'none', auth: 'optional' },
        'listener:submissions': { host: '127.0.0.1', port: 0, tls: 'implicit', auth: 'optional' },
      },
      http: { main: { host: '127.0.0.1', port: 0 } },
      store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
      imap: { listener: { imap: '127.0.0.1:0', imaps: '127.0.0.1:0' } },
      pop3: { listener: { pop3: '127.0.0.1:0', pop3s: '127.0.0.1:0' } },
      auth: {
        main: { scrypt_cost: 10, scram_iterations: 4096 },
        directory: { path: path.join(tmp, 'directory.sqlite') },
        bootstrap: { accounts, operator: 'root@suite.test', password: 'root-password' },
      },
    },
    log: { sinks: [{ format: 'json', write: (r) => records.push(r) }] },
  })
  await server.listen()
})
after(async () => {
  await server?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

function smtp(port: number, secure = false) {
  const s = secure
    ? tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false })
    : net.connect(port, '127.0.0.1')
  let buf = ''
  const reply = () =>
    new Promise<string>((resolve) => {
      const scan = () => {
        const lines = buf.split('\r\n')
        const done = lines.findIndex((l) => /^\d{3} /.test(l))
        if (done >= 0) {
          const out = lines.slice(0, done + 1).join('\n')
          buf = lines.slice(done + 1).join('\r\n')
          return resolve(out)
        }
        s.once('data', (d) => {
          buf += d
          scan()
        })
      }
      scan()
    })
  return { send: (line: string) => s.write(`${line}\r\n`), reply, close: () => s.destroy() }
}

// v3 #3718: RFC 3207 §4.2 discards all pre-TLS state, so SMTP AUTH of any mechanism happens inside TLS
test('SMTP AUTH SCRAM-SHA-256 through the shared SASL service; no AUTH without TLS', async () => {
  const port = (name: string) => server.listeners.find((l) => l.name === name)?.port as number
  const plain = smtp(port('submission'))
  await plain.reply()
  plain.send('EHLO client.test')
  assert.doesNotMatch(await plain.reply(), /AUTH/)
  plain.close()
  const c = smtp(port('submissions'), true)
  await c.reply()
  c.send('EHLO client.test')
  const ehlo = await c.reply()
  assert.match(ehlo, /AUTH SCRAM-SHA-256-PLUS SCRAM-SHA-256 PLAIN LOGIN$/m)
  const client = scramClient('alice@suite.test', 'alice-password')
  c.send(`AUTH SCRAM-SHA-256 ${Buffer.from(client.first).toString('base64')}`)
  const first = await c.reply()
  assert.match(first, /^334 /)
  const { message } = client.final(Buffer.from(first.slice(4), 'base64').toString())
  c.send(Buffer.from(message).toString('base64'))
  let done = await c.reply()
  if (done.startsWith('334')) {
    c.send('')
    done = await c.reply()
  }
  assert.match(done, /^235 /)
  c.send('QUIT')
  await c.reply()
  c.close()
})

// `auth = none` on the MX: AUTH neither in EHLO nor accepted, inside STARTTLS too; the submission listeners keep
// the auth service's mechanism list (auth.ini [main] mechanisms)
test('auth = none on the MX listener: AUTH only on the submission listeners', async () => {
  const port = (name: string) => server.listeners.find((l) => l.name === name)?.port as number
  const login = `AUTH PLAIN ${Buffer.from('\0alice@suite.test\0alice-password').toString('base64')}`
  const mx = await Client.connect(port('mx'))
  try {
    await mx.read()
    assert.doesNotMatch(await mx.send('EHLO client.test'), /AUTH/)
    assert.equal(await mx.send('STARTTLS'), '220 2.0.0 Go ahead.')
    await mx.starttls()
    assert.doesNotMatch(await mx.send('EHLO client.test'), /AUTH/)
    assert.equal(await mx.send(login), '500 5.5.1 Unrecognized command')
  } finally {
    mx.close()
  }
  const c = smtp(port('submissions'), true)
  await c.reply()
  c.send('EHLO client.test')
  assert.match(await c.reply(), /AUTH SCRAM-SHA-256-PLUS SCRAM-SHA-256 PLAIN LOGIN$/m)
  c.send(login)
  assert.match(await c.reply(), /^235 /)
  c.close()
})

/** Writes each chunk after the previous answer matched; returns every answer. */
async function converse(listener: string, steps: [chunk: string | null, until: RegExp][]): Promise<string[]> {
  const port = server.listeners.find((l) => l.name === listener)?.port as number
  const socket = net.connect(port, '127.0.0.1')
  let buf = ''
  socket.on('data', (d) => {
    buf += d
  })
  const answers: string[] = []
  try {
    for (const [chunk, until] of steps) {
      if (chunk !== null) socket.write(chunk)
      await waitFor(() => until.test(buf), `${until} from ${listener}`)
      answers.push(buf)
      buf = ''
    }
    return answers
  } finally {
    socket.destroy()
  }
}

// v3 #3718 for IMAP and POP3: no mechanism before TLS, unless auth.ini plaintext_without_tls
test('IMAP and POP3 offer no authentication before TLS', async () => {
  const [greeting, refused] = await converse('imap', [
    [null, /^\* OK .*\r\n/],
    ['A1 AUTHENTICATE SCRAM-SHA-256\r\n', /^(A1 |\+).*\r\n/m],
  ])
  assert.doesNotMatch(greeting as string, /AUTH=/)
  assert.match(greeting as string, /STARTTLS.* LOGINDISABLED/)
  assert.match(refused as string, /^A1 NO /m)
  const [, capa, auth] = await converse('pop3', [
    [null, /^\+OK .*\r\n/],
    ['CAPA\r\n', /^\.\r\n/m],
    ['AUTH SCRAM-SHA-256\r\n', /^(-ERR|\+).*\r\n/m],
  ])
  assert.doesNotMatch(capa as string, /^(SASL|USER)/m)
  assert.match(capa as string, /^STLS\r$/m)
  assert.match(auth as string, /^-ERR /)
})

test('HTTP: /auth/token, then the admin API as the bootstrap operator', async () => {
  const base = `http://127.0.0.1:${server.http?.port}`
  const res = await fetch(`${base}/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'root@suite.test', password: 'root-password' }),
  })
  assert.equal(res.status, 200)
  const { access_token } = (await res.json()) as { access_token: string }
  const list = await fetch(`${base}/api/v1/directory/principals`, {
    headers: { authorization: `Bearer ${access_token}` },
  })
  const names = ((await list.json()) as { items: { name: string }[] }).items.map((p) => p.name)
  assert.deepEqual(names, ['alice@suite.test', 'root@suite.test'])
  const anonymous = await fetch(`${base}/api/v1/me`)
  assert.equal(anonymous.status, 401)
})

test('the SMTP listener refuses an address banned through the admin API', async () => {
  const base = `http://127.0.0.1:${server.http?.port}`
  const res = await fetch(`${base}/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'root@suite.test', password: 'root-password' }),
  })
  const { access_token } = (await res.json()) as { access_token: string }
  const headers = { authorization: `Bearer ${access_token}`, 'content-type': 'application/json' }
  const ban = await fetch(`${base}/api/v1/bans/127.0.0.1`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ seconds: 60, reason: 'test' }),
  })
  assert.equal(ban.status, 204)
  const port = server.listeners.find((l) => l.name === 'submission')?.port as number
  const c = smtp(port)
  assert.match(await c.reply(), /^421 /)
  c.close()
  assert.equal((await fetch(`${base}/api/v1/bans/127.0.0.1`, { method: 'DELETE', headers })).status, 204)
  const again = smtp(port)
  assert.match(await again.reply(), /^220 /)
  again.close()
})
