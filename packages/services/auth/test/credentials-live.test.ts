import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, mock, test } from 'node:test'
import { openSqliteDb, SessionStore, SqlKeyValueStore } from '@haraka/auth'
import type { PrincipalId } from '@haraka/core'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { bounded, waitFor } from '@haraka/testing'

// sec-auth2 C1: open IMAP sessions (IDLE too), JMAP EventSource streams and JMAP WebSockets end when the credentials
// they were opened with change: at once in this process, at the next re-check for a change made elsewhere.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-auth-live-'))
const fixtures = path.join(import.meta.dirname, '..', '..', '..', '..', 'test', 'fixtures', 'tls')
const LOGIN = 'alice@suite.test'
const PASSWORD = 'alice-password'
let server: Server
let base = ''

before(async () => {
  const accounts = path.join(tmp, 'accounts.json')
  fs.writeFileSync(accounts, JSON.stringify({ accounts: [{ login: LOGIN, password: PASSWORD }] }))
  server = await createServer({
    config: {
      services: ['@haraka/auth', 'store', '@haraka/jmap', '@haraka/imap'],
      me: 'mail.suite.test',
      ban: { main: { enabled: false } },
      tls: {
        main: {
          key: fs.readFileSync(path.join(fixtures, 'key.pem'), 'utf8'),
          cert: fs.readFileSync(path.join(fixtures, 'cert.pem'), 'utf8'),
        },
      },
      http: { main: { host: '127.0.0.1', port: 0 } },
      store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
      imap: { main: { login_requires_tls: false }, listener: { imap: '127.0.0.1:0', imaps: '127.0.0.1:0' } },
      auth: {
        main: { scrypt_cost: 10, scram_iterations: 4096, plaintext_without_tls: true },
        directory: { path: path.join(tmp, 'directory.sqlite') },
        bootstrap: { accounts },
      },
    },
  })
  await server.listen()
  base = `http://127.0.0.1:${server.http?.port}`
})
after(async () => {
  await server?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

const post = (p: string, body: unknown, token?: string) =>
  fetch(`${base}${p}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: base,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })

async function token(password = PASSWORD): Promise<string> {
  const r = await post('/auth/token', { username: LOGIN, password })
  assert.equal(r.status, 200)
  return ((await r.json()) as { access_token: string }).access_token
}

async function appPassword(session: string): Promise<string> {
  const r = await post('/api/v1/me/app-passwords', { label: 'phone' }, session)
  assert.equal(r.status, 201)
  return ((await r.json()) as { secret: string }).secret
}

/** An IMAP connection: `send` a line, `until` a pattern arrives (the text so far is kept). */
async function imap() {
  const port = server.listeners.find((l) => l.name === 'imap')?.port as number
  const socket = net.connect(port, '127.0.0.1')
  let buf = ''
  socket.on('data', (d) => {
    buf += d
  })
  const until = (re: RegExp) => waitFor(() => re.test(buf), `${re} from imap`)
  await until(/^\* OK/m)
  return {
    send: (line: string) => socket.write(`${line}\r\n`),
    until,
    text: () => buf,
    close: () => socket.destroy(),
  }
}

async function idle(password: string) {
  const c = await imap()
  c.send(`a LOGIN ${LOGIN} "${password}"`)
  await c.until(/^a OK/m)
  c.send('b IDLE')
  await c.until(/^\+ idling/m)
  return c
}

const principalId = async (session: string) =>
  (
    (await (await fetch(`${base}/auth/session`, { headers: { authorization: `Bearer ${session}` } })).json()) as {
      principal: PrincipalId
    }
  ).principal

describe('open sessions end with their credentials', () => {
  test('IMAP IDLE: a password change ends the password login, not the app password one', async () => {
    const changer = await token()
    const secret = await appPassword(changer)
    const byPassword = await idle(PASSWORD)
    const byApp = await idle(secret)
    const r = await post('/auth/password', { current: PASSWORD, new: 'alice-password-2' }, changer)
    assert.equal(r.status, 200)
    await byPassword.until(/^\* BYE \[EXPIRED\] Credentials changed/m)
    byApp.send('DONE')
    await byApp.until(/^b OK/m)
    byApp.send('c NOOP')
    await byApp.until(/^c OK/m)
    assert.doesNotMatch(byApp.text(), /BYE/)
    // sign out everywhere revokes the app password: now that session ends too
    byApp.send('d IDLE')
    await byApp.until(/^\+ idling/m)
    assert.equal((await post('/auth/sign-out-everywhere', {}, changer)).status, 204)
    await byApp.until(/^\* BYE \[EXPIRED\]/m)
    byPassword.close()
    byApp.close()
    // put the password back for the next tests
    const fresh = await token('alice-password-2')
    assert.equal((await post('/auth/password', { current: 'alice-password-2', new: PASSWORD }, fresh)).status, 200)
  })

  test('IMAP IDLE: a password change with revokeAppPasswords also ends the app password login', async () => {
    const changer = await token()
    const byApp = await idle(await appPassword(changer))
    const change = { current: PASSWORD, new: 'alice-password-4', revokeAppPasswords: true }
    assert.equal((await post('/auth/password', change, changer)).status, 200)
    await byApp.until(/^\* BYE \[EXPIRED\]/m)
    byApp.close()
    assert.equal((await post('/auth/password', { current: 'alice-password-4', new: PASSWORD }, changer)).status, 200)
  })

  test('JMAP EventSource and WebSocket close; the session that made the change keeps its stream', async () => {
    const changer = await token()
    const other = await token()
    const stream = async (session: string) => {
      const r = await fetch(`${base}/jmap/eventsource?types=*&closeafter=no&ping=0`, {
        headers: { authorization: `Bearer ${session}` },
      })
      assert.equal(r.status, 200)
      const reader = (r.body as ReadableStream<Uint8Array>).getReader()
      await reader.read()
      return reader
    }
    const kept = await stream(changer)
    const ended = await stream(other)
    const ws = new WebSocket(`${base.replace('http', 'ws')}/jmap/ws`, {
      protocols: ['jmap'],
      headers: { authorization: `Basic ${Buffer.from(`${LOGIN}:${PASSWORD}`).toString('base64')}` },
    } as never)
    await bounded(
      new Promise((resolve, reject) => {
        ws.onopen = resolve
        ws.onerror = reject
      }),
      'the WebSocket to open',
    )
    const closed = new Promise<number>((resolve) => {
      ws.onclose = (e) => resolve(e.code)
    })
    assert.equal((await post('/auth/password', { current: PASSWORD, new: 'alice-password-3' }, changer)).status, 200)
    assert.equal((await bounded(ended.read(), 'the other stream to end')).done, true, 'the other session stream ends')
    assert.equal(
      await bounded(closed, 'the WebSocket to close'),
      1008,
      'the WebSocket opened with the old password: policy violation',
    )
    const still = await Promise.race([
      kept.read().then(() => 'data'),
      new Promise((resolve) => setTimeout(() => resolve('open'), 100)),
    ])
    assert.equal(still, 'open', 'the changing session keeps its stream')
    await kept.cancel()
    const fresh = await token('alice-password-3')
    assert.equal((await post('/auth/password', { current: 'alice-password-3', new: PASSWORD }, fresh)).status, 200)
  })

  test('a change made in another process is seen at the next re-check', async () => {
    mock.timers.enable({ apis: ['setInterval'] })
    try {
      const session = await token()
      const c = await idle(PASSWORD)
      const principal = await principalId(session)
      // another process (a cluster node, the CLI): same KV, no in-process event
      const db = openSqliteDb(path.join(tmp, 'directory.sqlite'))
      const sessions = new SessionStore({ kv: new SqlKeyValueStore(db), idleMs: 60_000, absoluteMs: 60_000 })
      await sessions.revokeAll(principal)
      db.close()
      mock.timers.tick(60_000)
      await c.until(/^\* BYE \[EXPIRED\]/m)
      c.close()
    } finally {
      mock.timers.reset()
    }
  })
})
