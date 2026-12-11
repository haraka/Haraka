import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import type { LogRecord, Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { waitFor } from '@haraka/testing'

// 00 §3.2.14: the authenticator's lines belong to the session that logged in (SMTP, POP3, ManageSieve).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-auth-log-ids-'))
const records: LogRecord[] = []
let server: Server
const fixtures = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'test', 'fixtures', 'tls')
const PLAIN = Buffer.from('\0alice@suite.test\0alice-password').toString('base64')

before(async () => {
  const accounts = path.join(tmp, 'accounts.json')
  fs.writeFileSync(accounts, JSON.stringify({ accounts: [{ login: 'alice@suite.test', password: 'alice-password' }] }))
  server = await createServer({
    config: {
      services: ['@haraka/auth', 'store', 'smtp', '@haraka/pop3', '@haraka/managesieve'],
      me: 'mail.suite.test',
      // pop3s needs a certificate to start
      tls: {
        main: {
          key: fs.readFileSync(path.join(fixtures, 'key.pem'), 'utf8'),
          cert: fs.readFileSync(path.join(fixtures, 'cert.pem'), 'utf8'),
        },
      },
      smtp: { 'listener:submission': { host: '127.0.0.1', port: 0, tls: 'none', auth: 'optional' } },
      http: { main: { enabled: false } },
      store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
      pop3: { main: { login_requires_tls: false }, listener: { pop3: '127.0.0.1:0', pop3s: '127.0.0.1:0' } },
      managesieve: { 'listener:managesieve': { host: '127.0.0.1', port: 0, tls: 'none' } },
      auth: {
        main: { scrypt_cost: 10, scram_iterations: 4096, plaintext_without_tls: true },
        directory: { path: path.join(tmp, 'directory.sqlite') },
        bootstrap: { accounts },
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

/** Sends each line after the previous answer matched; resolves when the last one is answered. */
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

const authOk = () => records.filter((r) => r.msg.startsWith('auth ok mech='))

test('auth lines carry the connection id of the SMTP, POP3 and ManageSieve session', async () => {
  await converse('submission', [
    [null, /^220 /m],
    ['EHLO client.test', /^250 /m],
    [`AUTH PLAIN ${PLAIN}`, /^235 /m],
  ])
  await converse('pop3', [
    [null, /^\+OK/m],
    ['USER alice@suite.test', /^\+OK/m],
    ['PASS alice-password', /^\+OK/m],
  ])
  await converse('managesieve', [
    [null, /^OK/m],
    [`AUTHENTICATE "PLAIN" "${PLAIN}"`, /^OK/m],
  ])
  const ok = authOk()
  assert.equal(ok.length, 3, ok.map((r) => `${r.conn_id} ${r.msg}`).join('\n'))
  // each one's id is the id its own session logged under
  for (const r of ok) {
    assert.ok(r.conn_id, r.msg)
    assert.ok(
      records.some((o) => o !== r && o.conn_id === r.conn_id && !o.msg.startsWith('auth ')),
      r.msg,
    )
  }
  assert.equal(new Set(ok.map((r) => r.conn_id)).size, 3)
})
