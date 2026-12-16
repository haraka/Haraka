import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { text } from 'node:stream/consumers'
import { after, before, test } from 'node:test'
import { ServiceRegistry } from 'haraka/core'
import { queueStoreRef } from 'haraka/queue'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { queueSystemMail } from '../../src/system-mail.ts'

// The password notice through the real server (library mode): an operator resets a password, the account gets a mail.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-auth-notice-'))
let server: Server
let base: string

async function call(bearer: string | null, method: string, p: string, body?: unknown) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const t = await res.text()
  return { status: res.status, body: t ? JSON.parse(t) : null }
}

const token = async (username: string, password: string) => {
  const res = await call(null, 'POST', '/auth/token', { username, password })
  assert.equal(res.status, 200)
  return res.body.access_token as string
}

const queued = async () => {
  const queue = server.services.get(queueStoreRef)
  const { items } = await queue.list({}, { limit: 100 })
  return Promise.all(
    items.map(async (i) => ({
      rcpts: i.rcpts.map((r) => `${r.address.address} ${i.destination.class}`),
      from: i.mailFrom.address,
      body: await text(await queue.body(i.id)),
    })),
  )
}

before(async () => {
  server = await createServer({
    config: {
      services: ['auth'],
      me: 'mail.example.test',
      http: { main: { host: '127.0.0.1', port: 0 } },
      queue: { main: { dir: path.join(tmp, 'queue'), fsync: false } },
      auth: {
        main: { scrypt_cost: 10, scram_iterations: 4096 },
        directory: { path: path.join(tmp, 'directory.sqlite') },
        bootstrap: { operator: 'root@example.test', password: 'root-password-1' },
      },
    },
    log: { sinks: [{ format: 'json', write: () => {} }] },
  })
  await server.listen()
  base = `http://127.0.0.1:${server.http?.port}`
})
after(async () => {
  await server?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('a password reset mails the account; a principal without an address gets none', async () => {
  const root = await token('root@example.test', 'root-password-1')
  assert.equal((await call(root, 'PUT', '/api/v1/directory/domains/example.test', {})).status, 200)
  const created = await call(root, 'POST', '/api/v1/directory/principals', {
    name: 'alice@example.test',
    emails: ['alice@example.test'],
    password: 'alice-password-1',
  })
  assert.equal(created.status, 201)
  const reset = await call(root, 'PUT', `/api/v1/directory/principals/${created.body.id}/password`, {
    password: 'alice-password-2',
    revokeAppPasswords: true,
  })
  assert.equal(reset.status, 204)
  const mail = await queued()
  assert.equal(mail.length, 1)
  assert.deepEqual(mail[0]?.rcpts, ['alice@example.test local'])
  assert.equal(mail[0]?.from, '')
  assert.match(mail[0]?.body ?? '', /^Subject: \[mail\.example\.test\] Your password was changed\r$/m)
  assert.match(mail[0]?.body ?? '', /^Auto-Submitted: auto-generated\r$/m)
  assert.match(mail[0]?.body ?? '', /The password of alice@example\.test on mail\.example\.test was changed/)
  assert.match(mail[0]?.body ?? '', /Passkeys still sign in\.\r\nApp passwords were revoked\./)

  const bare = await call(root, 'POST', '/api/v1/directory/principals', { name: 'bare', password: 'bare-password-1' })
  assert.equal(bare.status, 201)
  const again = { password: 'bare-password-2' }
  assert.equal((await call(root, 'PUT', `/api/v1/directory/principals/${bare.body.id}/password`, again)).status, 204)
  assert.equal((await queued()).length, 1)
})

test('system mail without a running queue fails', async () => {
  const mailer = { me: 'mail.example.test', services: new ServiceRegistry() }
  await assert.rejects(queueSystemMail(mailer, ['a@example.test'], new Uint8Array()), /the queue is not running/)
})
