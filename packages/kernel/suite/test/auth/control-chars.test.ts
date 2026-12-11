import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import type { LogRecord, Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { waitFor, waitForEvent } from '@haraka/testing'

// RFC 4013 §2.3: a login or password with a control character is malformed for every protocol, and it counts towards
// the IP's auth failures (ban.ini ip_threshold), so a CR/LF probe cannot be repeated forever.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-auth-controls-'))
const records: LogRecord[] = []
let server: Server
const fixtures = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'test', 'fixtures', 'tls')
const b64 = (s: string) => Buffer.from(s).toString('base64')
const PROBES = 7

before(async () => {
  const accounts = path.join(tmp, 'accounts.json')
  fs.writeFileSync(accounts, JSON.stringify({ accounts: [{ login: 'alice@suite.test', password: 'alice-password' }] }))
  server = await createServer({
    config: {
      services: ['@haraka/auth', 'store', 'smtp', '@haraka/imap', '@haraka/pop3', '@haraka/managesieve'],
      me: 'mail.suite.test',
      ban: { main: { allowlist: ['192.0.2.0/24'], ip_threshold: PROBES } },
      tls: {
        main: {
          key: fs.readFileSync(path.join(fixtures, 'key.pem'), 'utf8'),
          cert: fs.readFileSync(path.join(fixtures, 'cert.pem'), 'utf8'),
        },
      },
      smtp: { 'listener:submission': { host: '127.0.0.1', port: 0, tls: 'none', auth: 'optional' } },
      http: { main: { enabled: false } },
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
    log: { sinks: [{ format: 'json', write: (r) => records.push(r) }] },
  })
  await server.listen()
})
after(async () => {
  await server?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** Writes each chunk as is after the previous answer matched; returns everything read. */
async function converse(listener: string, steps: [chunk: string | null, until: RegExp][]): Promise<string> {
  const port = server.listeners.find((l) => l.name === listener)?.port as number
  const socket = net.connect(port, '127.0.0.1')
  let buf = ''
  let all = ''
  socket.on('data', (d) => {
    buf += d
    all += d
  })
  try {
    for (const [chunk, until] of steps) {
      if (chunk !== null) socket.write(chunk)
      await waitFor(() => until.test(buf), `${until} from ${listener}`)
      buf = ''
    }
    return all
  } finally {
    socket.destroy()
  }
}

const malformed = () => records.filter((r) => /^auth failed mech=\S+ user="" reason=malformed$/.test(r.msg)).length

test('a control character in a login or password fails AUTH as malformed over SMTP, IMAP, POP3 and ManageSieve', async () => {
  await converse('submission', [
    [null, /^220 /m],
    ['EHLO client.test\r\n', /^250 /m],
    [`AUTH PLAIN ${b64('\0alice@suite.test\0alice-password\r\nRSET')}\r\n`, /^535 /m],
    ['AUTH LOGIN\r\n', /^334 /m],
    [`${b64('alice@suite.test\0')}\r\n`, /^334 /m],
    [`${b64('alice-password')}\r\n`, /^535 /m],
  ])
  const pass = 'alice-password\r\nx DELETE INBOX'
  await converse('imap', [
    [null, /^\* OK/m],
    [`a LOGIN alice@suite.test {${pass.length}}\r\n`, /^\+ /m],
    [`${pass}\r\n`, /^a NO /m],
    [`b AUTHENTICATE PLAIN ${b64('\0alice@suite.test\x1b\0alice-password')}\r\n`, /^b NO /m],
  ])
  await converse('pop3', [
    [null, /^\+OK/m],
    ['USER alice@suite.test\x7f\r\n', /^\+OK/m],
    ['PASS alice-password\r\n', /^-ERR/m],
  ])
  await converse('managesieve', [
    [null, /^OK/m],
    [`AUTHENTICATE "PLAIN" "${b64('\0alice@suite.test\0alice-password\n')}"\r\n`, /^NO/m],
  ])
  assert.equal(malformed(), PROBES - 1)
  // the same logins without the control characters work
  await converse('imap', [
    [null, /^\* OK/m],
    ['a LOGIN alice@suite.test alice-password\r\n', /^a OK /m],
  ])
})

test('each malformed attempt counts towards the IP ban', async () => {
  await converse('managesieve', [
    [null, /^OK/m],
    [`AUTHENTICATE "PLAIN" "${b64('\0alice@suite.test\0alice\x01password')}"\r\n`, /^NO/m],
  ])
  assert.equal(malformed(), PROBES)
  const port = server.listeners.find((l) => l.name === 'submission')?.port as number
  const greeting = async () => {
    const s = net.connect(port, '127.0.0.1')
    try {
      return String((await waitForEvent(s, 'data'))[0])
    } finally {
      s.destroy()
    }
  }
  await waitFor(async () => (await greeting()).startsWith('421 '), 'a 421 greeting', { intervalMs: 10 })
})
