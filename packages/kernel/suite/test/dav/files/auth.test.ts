import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { directoryServiceRef } from '#auth'
import type { DomainName, PrincipalId } from 'haraka/core'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { PROPFIND, rawExchange, XML } from './support.ts'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-dav-files-auth-'))
let server: Server
let base = ''
const secrets: Record<string, string> = {}
let alice = ''

const basic = (user: string, password: string) => ({
  authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
})
const as = (scope: string) => basic('alice@suite.test', secrets[scope] as string)
const send = (method: string, pathname: string, headers: Record<string, string> = {}, body?: string) =>
  fetch(`${base}${pathname}`, { method, headers, ...(body !== undefined && { body }), redirect: 'manual' })
const propfind = (headers: Record<string, string>, pathname = `/dav/files/${alice}/`) =>
  send('PROPFIND', pathname, { ...XML, depth: '0', ...headers }, PROPFIND('d:displayname'))

before(async () => {
  const accounts = path.join(tmp, 'accounts.json')
  fs.writeFileSync(accounts, JSON.stringify({ accounts: [{ login: 'alice@suite.test', password: 'alice-password' }] }))
  fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"dav-files-auth","type":"module"}')
  server = await createServer({
    config: {
      services: ['auth', 'store', 'jmap', 'dav'],
      me: 'mail.suite.test',
      http: { main: { host: '127.0.0.1', port: 0 } },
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
  base = `http://127.0.0.1:${server.http?.port}`
  const directory = server.services.get(directoryServiceRef)
  const principal = await directory.lookup('alice@suite.test')
  alice = principal?.account as string
  const admin = directory.admin
  assert.ok(admin && principal)
  for (const [name, scopes] of Object.entries({ files: ['files'], http: ['http'], imap: ['imap'] }))
    secrets[name] = (await admin.createAppPassword(principal.id, name, scopes)).secret
  await admin.upsertDomain({ name: 'nofiles.test' as DomainName, tenant: null, kind: 'local', files: false })
  for (const name of ['nofiles', 'nomail']) {
    const made = await admin.upsertPrincipal({
      kind: 'individual',
      name: `${name}@${name === 'nofiles' ? 'nofiles.test' : 'suite.test'}`,
      tenant: null,
      account: name === 'nomail' ? null : undefined,
      emails: [`${name}@${name === 'nofiles' ? 'nofiles.test' : 'suite.test'}`],
      disabled: false,
    } as never)
    await admin.setPassword(made.id as PrincipalId, `${name}-password`)
  }
})
after(async () => {
  await server?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('A: authentication of /dav/files', () => {
  it('A01 to A04 OPTIONS answers without credentials, the same for every path, with no CORS', async () => {
    const root = await send('OPTIONS', '/dav/files/')
    assert.equal(root.status, 200)
    assert.equal(root.headers.get('dav'), '1, 2, 3')
    assert.equal(root.headers.get('allow'), 'OPTIONS, PROPFIND')
    assert.equal(root.headers.get('ms-author-via'), 'DAV')
    assert.equal(root.headers.get('content-length'), '0')
    const below = await send('OPTIONS', `/dav/files/${alice}/x/y.txt`)
    for (const m of [
      'GET',
      'HEAD',
      'PUT',
      'DELETE',
      'PROPFIND',
      'PROPPATCH',
      'MKCOL',
      'COPY',
      'MOVE',
      'LOCK',
      'UNLOCK',
      'OPTIONS',
    ])
      assert.ok(below.headers.get('allow')?.includes(m), m)
    assert.equal(below.headers.get('x-msdavext'), null)
    const [exists, absent] = [
      await send('OPTIONS', `/dav/files/${alice}/`),
      await send('OPTIONS', '/dav/files/nobody/x'),
    ]
    for (const h of ['allow', 'dav', 'content-length', 'ms-author-via'])
      assert.equal(exists.headers.get(h), absent.headers.get(h), h)
    const cors = await send('OPTIONS', `/dav/files/${alice}/`, {
      origin: 'https://evil.example',
      'access-control-request-method': 'PUT',
    })
    for (const h of ['allow-origin', 'allow-methods', 'allow-headers'])
      assert.equal(cors.headers.get(`access-control-${h}`), null)
  })
  it('A05 no credentials is 401 with a Basic challenge', async () => {
    const reply = await rawExchange(server.http?.port as number, [
      `PROPFIND /dav/files/${alice}/ HTTP/1.1\r\nHost: x\r\nDepth: 0\r\nContent-Length: 0\r\n\r\n`,
    ])
    assert.match(reply, /^HTTP\/1.1 401/)
    assert.match(reply, /www-authenticate: .*Basic realm="haraka", charset="UTF-8"/i)
  })
  it('A08 a files password works here and not on JMAP', async () => {
    assert.equal((await propfind(as('files'))).status, 207)
    assert.equal((await send('GET', '/jmap/session', as('files'))).status, 401)
  })
  it('A09 an http password works on both', async () => {
    assert.equal((await propfind(as('http'))).status, 207)
    assert.equal((await send('GET', '/jmap/session', as('http'))).status, 200)
  })
  it('A10 an imap-only password is refused', async () => assert.equal((await propfind(as('imap'))).status, 401))
  it('A11 the Basic cache does not carry a files login to JMAP', async () => {
    assert.equal((await propfind(as('files'))).status, 207)
    assert.equal((await send('GET', '/jmap/session', as('files'))).status, 401)
  })
  it('A12 and N13 a webmail cookie session is refused on every method', async () => {
    const login = await send(
      'POST',
      '/auth/login',
      { 'content-type': 'application/json', origin: base },
      JSON.stringify({ username: 'alice@suite.test', password: 'alice-password' }),
    )
    assert.equal(login.status, 200)
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] as string
    const csrf = ((await login.json()) as { csrfToken: string }).csrfToken
    const headers = { cookie, origin: base, 'x-csrf-token': csrf }
    for (const [method, p] of [
      ['PROPFIND', `/dav/files/${alice}/`],
      ['GET', `/dav/files/${alice}/f`],
      ['PUT', `/dav/files/${alice}/g`],
    ] as const) {
      const res = await send(method, p, { ...XML, depth: '0', ...headers }, method === 'PUT' ? 'x' : undefined)
      assert.deepEqual([res.status, await res.text()], [403, ''], method)
    }
  })
  it('A13 a Bearer session token works', async () => {
    const res = await send(
      'POST',
      '/auth/token',
      { 'content-type': 'application/json' },
      JSON.stringify({ username: 'alice@suite.test', password: 'alice-password' }),
    )
    const token = ((await res.json()) as { access_token: string }).access_token
    assert.equal((await propfind({ authorization: `Bearer ${token}` })).status, 207)
  })
  it('A23 refuses a user whose domain switched files off', async () =>
    assert.equal((await propfind(basic('nofiles@nofiles.test', 'nofiles-password'), '/dav/files/')).status, 403))
})
