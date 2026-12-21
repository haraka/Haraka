import assert from 'node:assert/strict'
import fs from 'node:fs'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import type { SaslContext } from 'haraka/sasl'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { directoryBasic } from '#auth'
import { authenticator, ctx, fixture, type Fixture, testLog } from './support.ts'

// App-password scope `files` reaches the file mounts only. `/files-probe` stands in for a mount: it authenticates
// through requireFilesScope as the WebDAV and JMAP file mounts do.
const fixtures = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'test', 'fixtures', 'tls')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-auth-files-scope-'))
let server: Server
let port = 0

const secrets: Record<string, string> = {}

before(async () => {
  const accounts = path.join(tmp, 'accounts.json')
  fs.writeFileSync(accounts, JSON.stringify({ accounts: [{ login: 'alice@suite.test', password: 'alice-password' }] }))
  fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"files-scope-test","type":"module"}')
  server = await createServer({
    config: {
      services: ['auth', 'store', 'jmap', 'dav', path.join(import.meta.dirname, 'files-probe.ts')],
      me: 'mail.suite.test',
      tls: {
        main: {
          key: fs.readFileSync(path.join(fixtures, 'key.pem'), 'utf8'),
          cert: fs.readFileSync(path.join(fixtures, 'cert.pem'), 'utf8'),
        },
      },
      http: { main: { host: '127.0.0.1', port: 0, tls: true } },
      store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
      auth: {
        main: { scrypt_cost: 10, scram_iterations: 4096 },
        directory: { path: path.join(tmp, 'directory.sqlite') },
        bootstrap: { accounts },
      },
    },
    log: { sinks: [] },
  })
  await server.listen()
  port = server.http?.port as number
  for (const [name, scopes] of Object.entries({
    files: ['files'],
    http: ['http'],
    imap: ['imap'],
    all: [],
    both: ['files', 'imap'],
  })) {
    const made = await request(
      'POST',
      '/api/v1/me/app-passwords',
      {
        ...basic('alice@suite.test', 'alice-password'),
        'content-type': 'application/json',
      },
      JSON.stringify({ label: name, scopes }),
    )
    assert.equal(made.status, 201, made.body)
    secrets[name] = (JSON.parse(made.body) as { secret: string }).secret
  }
})
after(async () => {
  await server?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

function request(method: string, pathname: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = https.request(
      { host: '127.0.0.1', port, method, path: pathname, headers, rejectUnauthorized: false },
      (res) => {
        let text = ''
        res.on('data', (d) => (text += d))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }))
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}
const basic = (u: string, p: string) => ({ authorization: `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}` })
const as = (name: string) => basic('alice@suite.test', secrets[name] as string)

describe('the files scope on the HTTP services', () => {
  test('a files password reaches the file mounts, not JMAP, CalDAV or the token endpoint', async () => {
    assert.equal((await request('GET', '/files-probe', as('files'))).status, 200)
    assert.equal((await request('GET', '/jmap/session', as('files'))).status, 401)
    assert.equal((await request('PROPFIND', '/dav/', { ...as('files'), depth: '0' })).status, 401)
    const token = await request(
      'POST',
      '/auth/token',
      { 'content-type': 'application/json' },
      JSON.stringify({ username: 'alice@suite.test', password: secrets.files }),
    )
    assert.equal(token.status, 401)
  })

  test('http, unscoped and files+other passwords reach the file mounts; imap-only does not', async () => {
    assert.equal((await request('GET', '/files-probe', as('http'))).status, 200)
    assert.equal((await request('GET', '/files-probe', as('all'))).status, 200)
    assert.equal((await request('GET', '/files-probe', as('both'))).status, 200)
    assert.equal((await request('GET', '/files-probe', as('imap'))).status, 401)
    assert.equal((await request('GET', '/jmap/session', as('http'))).status, 200)
  })

  test('the Basic cache does not carry a login from one service to another', async () => {
    assert.equal((await request('GET', '/files-probe', as('files'))).status, 200)
    assert.equal((await request('GET', '/jmap/session', as('files'))).status, 401, 'warm cache from the files mount')
    assert.equal((await request('GET', '/files-probe', as('files'))).status, 200)
    assert.equal((await request('PROPFIND', '/dav/', { ...as('files'), depth: '0' })).status, 401)
  })

  test('the account password logs in on every service', async () => {
    const pw = basic('alice@suite.test', 'alice-password')
    assert.equal((await request('GET', '/files-probe', pw)).status, 200)
    assert.equal((await request('GET', '/jmap/session', pw)).status, 200)
  })
})

describe('the files scope on the mail protocols', () => {
  let f: Fixture
  before(async () => {
    f = await fixture()
  })
  after(() => f.close())

  test('IMAP, POP3 and SMTP refuse a files password; JMAP/DAV contexts do too; the files context takes it', async () => {
    const { secret } = await f.dir.admin.createAppPassword(f.alice.id, 'drive', ['files'])
    const { auth } = authenticator(f.dir)
    const login = (over: Partial<SaslContext>) => auth.password(ctx(over), 'PLAIN', 'alice', secret, null)
    for (const over of [
      { protocol: 'imap', service: 'imap' },
      { protocol: 'pop3', service: 'pop3' },
      { protocol: 'smtp', service: 'smtp' },
      { protocol: 'http', service: 'http' },
    ] as Partial<SaslContext>[])
      assert.equal((await login(over)).ok, false, JSON.stringify(over))
    assert.equal((await login({ protocol: 'http', service: 'files' })).ok, true)
  })

  test('directoryBasic, the login of JMAP and DAV without the web verifier, takes a files password for the files service only', async () => {
    const { secret } = await f.dir.admin.createAppPassword(f.alice.id, 'drive2', ['files'])
    const header = `Basic ${Buffer.from(`alice:${secret}`).toString('base64')}`
    const peer = { ip: '192.0.2.1', secure: true }
    assert.equal(await directoryBasic(f.dir, testLog().log)(header, peer), null)
    assert.equal((await directoryBasic(f.dir, testLog().log, 'files')(header, peer))?.id, f.alice.id)
  })
})
