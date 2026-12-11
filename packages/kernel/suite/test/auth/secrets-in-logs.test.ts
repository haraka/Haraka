import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import type { LogRecord, Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { waitFor } from '@haraka/testing'

// Every login path at the most verbose level (`protocol`), right and wrong secrets;
// no log line may hold a password, an app password, a token or their base64 forms.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-auth-secrets-'))
const fixtures = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'test', 'fixtures', 'tls')
const records: LogRecord[] = []
const PASSWORD = 'Canary-Pa55word-7f3a'
const WRONG = 'Wrong-Canary-Guess-9b1c'
const LOGIN = 'alice@suite.test'
let server: Server
const secrets: string[] = [PASSWORD, WRONG]

before(async () => {
  const accounts = path.join(tmp, 'accounts.json')
  fs.writeFileSync(accounts, JSON.stringify({ accounts: [{ login: LOGIN, password: PASSWORD }] }))
  server = await createServer({
    config: {
      services: ['@haraka/auth', 'store', 'smtp', '@haraka/imap', '@haraka/pop3', '@haraka/managesieve'],
      me: 'mail.suite.test',
      ban: { main: { enabled: false } },
      tls: {
        main: {
          key: fs.readFileSync(path.join(fixtures, 'key.pem'), 'utf8'),
          cert: fs.readFileSync(path.join(fixtures, 'cert.pem'), 'utf8'),
        },
      },
      smtp: { 'listener:submission': { host: '127.0.0.1', port: 0, tls: 'none', auth: 'optional' } },
      http: { main: { host: '127.0.0.1', port: 0, access_log: true } },
      store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
      imap: { main: { login_requires_tls: false }, listener: { imap: '127.0.0.1:0', imaps: '127.0.0.1:0' } },
      pop3: { main: { login_requires_tls: false }, listener: { pop3: '127.0.0.1:0', pop3s: '127.0.0.1:0' } },
      managesieve: { 'listener:managesieve': { host: '127.0.0.1', port: 0, tls: 'none' } },
      auth: {
        main: { scrypt_cost: 10, scram_iterations: 4096, plaintext_without_tls: true },
        directory: { path: path.join(tmp, 'directory.sqlite') },
        bootstrap: { accounts },
      },
    },
    log: { sinks: [{ format: 'json', write: (r) => records.push(r) }], level: 'protocol' },
  })
  await server.listen()
})
after(async () => {
  await server?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

async function converse(listener: string, steps: [line: string | null, until: RegExp][]): Promise<void> {
  const port = server.listeners.find((l) => l.name === listener)?.port as number
  const socket = net.connect(port, '127.0.0.1')
  let buf = ''
  socket.on('data', (d) => {
    buf += d
  })
  try {
    for (const [line, until] of steps) {
      if (line !== null) socket.write(`${line}\r\n`)
      await waitFor(() => until.test(buf), `${until} from ${listener}`)
      buf = ''
    }
  } finally {
    socket.destroy()
  }
}

const b64 = (s: string) => Buffer.from(s).toString('base64')
const plain = (password: string) => b64(`\0${LOGIN}\0${password}`)

test('SMTP, IMAP, POP3 and ManageSieve logins, right and wrong', async () => {
  for (const password of [PASSWORD, WRONG]) {
    const ok = password === PASSWORD
    await converse('submission', [
      [null, /^220 /m],
      ['EHLO client.test', /^250 /m],
      [`AUTH PLAIN ${plain(password)}`, ok ? /^235 /m : /^535 /m],
    ])
    await converse('submission', [
      [null, /^220 /m],
      ['EHLO client.test', /^250 /m],
      ['AUTH LOGIN', /^334 /m],
      [b64(LOGIN), /^334 /m],
      [b64(password), ok ? /^235 /m : /^535 /m],
    ])
    await converse('imap', [
      [null, /^\* OK/m],
      [`a LOGIN ${LOGIN} ${password}`, ok ? /^a OK/m : /^a NO/m],
    ])
    await converse('imap', [
      [null, /^\* OK/m],
      ['b AUTHENTICATE PLAIN', /^\+/m],
      [plain(password), ok ? /^b OK/m : /^b NO/m],
    ])
    await converse('pop3', [
      [null, /^\+OK/m],
      [`USER ${LOGIN}`, /^\+OK/m],
      [`PASS ${password}`, ok ? /^\+OK/m : /^-ERR/m],
    ])
    await converse('managesieve', [
      [null, /^OK/m],
      [`AUTHENTICATE "PLAIN" "${plain(password)}"`, ok ? /^OK/m : /^NO/m],
    ])
  }
  secrets.push(plain(PASSWORD), plain(WRONG), b64(PASSWORD), b64(WRONG))
})

test('HTTP: login, token, Basic, app password, OAuth-free bearer', async () => {
  const base = `http://127.0.0.1:${server.http?.port}`
  const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, ...headers },
      body: JSON.stringify(body),
    })
  assert.equal((await post('/auth/login', { username: LOGIN, password: WRONG })).status, 401)
  const token = (await (await post('/auth/token', { username: LOGIN, password: PASSWORD })).json()) as {
    access_token: string
  }
  secrets.push(token.access_token)
  const bearer = { authorization: `Bearer ${token.access_token}` }
  const app = (await (await post('/api/v1/me/app-passwords', { label: 'x' }, bearer)).json()) as { secret: string }
  secrets.push(app.secret, b64(`${LOGIN}:${app.secret}`), b64(`${LOGIN}:${PASSWORD}`))
  for (const pw of [PASSWORD, app.secret, WRONG])
    await fetch(`${base}/api/v1/me`, { headers: { authorization: `Basic ${b64(`${LOGIN}:${pw}`)}` } })
  await fetch(`${base}/api/v1/me`, {
    headers: { authorization: 'Bearer hks_notavalidtokenbutlooksalmostlikeoneAAAAAAAAAA' },
  })
})

test('no log line holds a secret', () => {
  assert.ok(records.length > 50, 'the probe logged')
  assert.ok(
    records.some((r) => r.level === 'protocol'),
    'protocol logging was on',
  )
  for (const r of records) {
    const line = JSON.stringify(r)
    for (const s of secrets) assert.ok(!line.includes(s), `a log line holds ${s}: ${line}`)
  }
})
