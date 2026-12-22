import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { directoryServiceRef } from '#auth'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-dav-scratch-jmap-'))
let server: Server
let base = ''
let account = ''
const secrets: Record<string, string> = {}
const basic = (secret: string) => ({
  authorization: `Basic ${Buffer.from(`alice@suite.test:${secret}`).toString('base64')}`,
})

before(async () => {
  const accounts = path.join(tmp, 'accounts.json')
  fs.writeFileSync(accounts, JSON.stringify({ accounts: [{ login: 'alice@suite.test', password: 'alice-password' }] }))
  fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"dav-scratch-jmap","type":"module"}')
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
  account = principal?.account as string
  const admin = directory.admin
  assert.ok(admin && principal)
  for (const [name, scopes] of Object.entries({ files: ['files'], http: ['http'] }))
    secrets[name] = (await admin.createAppPassword(principal.id, name, scopes)).secret
})
after(async () => {
  await server?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

const dav = (method: string, name: string, body?: string, headers: Record<string, string> = {}) =>
  fetch(`${base}/dav/files/${account}/${name}`, {
    method,
    headers: { ...basic(secrets.files as string), ...headers },
    ...(body !== undefined && { body }),
  })

async function jmap(calls: unknown[][]): Promise<{ methodResponses: [string, Record<string, unknown>, string][] }> {
  const session = (await (await fetch(`${base}/jmap/session`, { headers: basic(secrets.http as string) })).json()) as {
    apiUrl: string
  }
  const res = await fetch(new URL(session.apiUrl, base), {
    method: 'POST',
    headers: { ...basic(secrets.http as string), 'content-type': 'application/json' },
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:filenode', 'urn:ietf:params:jmap:quota'],
      methodCalls: calls,
    }),
  })
  assert.equal(res.status, 200)
  return (await res.json()) as never
}

const names = async () => {
  const q = await jmap([['FileNode/query', { accountId: account }, 'q']])
  const ids = (q.methodResponses[0]?.[1].ids ?? []) as string[]
  if (ids.length === 0) return []
  const got = await jmap([['FileNode/get', { accountId: account, ids, properties: ['name'] }, 'g']])
  return ((got.methodResponses[0]?.[1].list ?? []) as { name: string }[]).map((n) => n.name).sort()
}
const used = async () => {
  const res = (await jmap([['Quota/get', { accountId: account, ids: null }, 'u']])).methodResponses[0]?.[1] as {
    state: string
    list: { id: string; used: number }[]
  }
  return { state: res.state, ...Object.fromEntries(res.list.map((q) => [q.id, q.used])) } as {
    state: string
    filenodes: number
  }
}

describe('S: JMAP and the webmail never see scratch entries', () => {
  it('S50 FileNode/query shows nothing and Quota/get counts and changes nothing, while a real file shows', async () => {
    const before = { names: await names(), used: await used() }
    assert.equal((await dav('PUT', '.DS_Store', 'x'.repeat(500))).status, 201)
    assert.equal((await dav('PUT', '._real', 'y'.repeat(500))).status, 201)
    assert.equal((await dav('MKCOL', '.Trashes')).status, 201)
    assert.equal((await dav('GET', '.DS_Store')).status, 200)
    assert.deepEqual(await names(), before.names)
    assert.deepEqual(await used(), before.used)
    assert.equal((await dav('PUT', 'visible.txt', 'z'.repeat(100))).status, 201)
    assert.deepEqual(await names(), [...before.names, 'visible.txt'].sort())
    const after = await used()
    assert.equal(after.filenodes - before.used.filenodes, 1)
    assert.notEqual(after.state, before.used.state)
  })
})
