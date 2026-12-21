import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { directoryServiceRef } from '#auth'
import type { AccountId, MailboxId, TenantId } from 'haraka/core'
import { storeServiceRef } from '#store'
import { waitFor } from '@haraka/testing'
import { createS3Client } from 'haraka/blob-s3'
import { createServer, suite } from 'haraka-suite'
import { startS3Mock } from '../../haraka/test/blob-s3/s3mock.ts'
import { main } from '../../haraka/src/cli.ts'
import { recordSink } from '../../haraka/test/support.ts'

let root: string
let server: Awaited<ReturnType<typeof createServer>>
const cfg = () => path.join(root, 'config')
const ORIGIN = { protocol: 'imap', session: null } as const
const base = () => `http://127.0.0.1:${server.http?.port}/api/v1/retention`
const token = { authorization: 'Bearer t0k3n', 'content-type': 'application/json' }

async function cli(args: string[]) {
  const out: string[] = []
  const code = await main(
    args,
    { out: (t) => void out.push(t), err: (t) => void out.push(t), fetch: (...a) => fetch(...a) },
    [suite],
  )
  return { code, out: out.join('') }
}

const api = async (method: string, route: string, body?: unknown, headers: Record<string, string> = token) => {
  const res = await fetch(`${base()}${route}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: res.status, body: (await res.json()) as Answer }
}

/** The fields these tests read of the API's answers. */
interface Answer {
  readonly items: readonly { readonly trigger: string; readonly action: string; readonly actor: string }[]
  readonly createdBy: string
  readonly status: string
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-retention-'))
  fs.mkdirSync(cfg())
  const files: Record<string, string> = {
    me: 'mx.test\n',
    services: 'auth\nstore\n',
    'http.ini': '[main]\nport=0\n[admin]\ntoken=t0k3n\n',
    'smtp.ini': '[main]\nnodes=0\n',
    'auth.ini': `[main]\nscrypt_cost=10\nscram_iterations=4096\n[directory]\npath=${path.join(root, 'directory.sqlite')}\n[bootstrap]\noperator=root@example.test\npassword=root-password-1\n`,
    'store.ini': `[main]\ndriver=sqlite\nblob=memory\nsearch=none\n[sqlite]\ndir=${path.join(root, 'store', 'accounts')}\n[processes]\ncount=0\n`,
    'retention.ini': `[main]\nenabled=true\n[archive]\ndir=${path.join(root, 'archive')}\n[hold]\nrefresh=0s\n`,
  }
  for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(cfg(), f), t)
  server = await createServer({ config: { dir: cfg(), watch: false }, log: { sinks: [recordSink()] } })
  await server.listen()
  fs.writeFileSync(path.join(cfg(), 'http.ini'), `[main]\nport=${server.http?.port}\n[admin]\ntoken=t0k3n\n`)
  const admin = server.services.get(directoryServiceRef).admin
  await admin?.upsertTenant({ id: 't1' as TenantId, name: 'One' })
  await admin?.upsertPrincipal({
    kind: 'individual',
    name: 'alice@example.test',
    tenant: 't1' as TenantId,
    account: 'alice' as AccountId,
    emails: ['alice@example.test'],
    disabled: false,
  })
  await server.services.get(storeServiceRef).ensureAccount('alice' as AccountId)
})
after(async () => {
  await server.close()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('retention in the suite', () => {
  it('runs on schedule in the first process, then answers the admin API and the CLI', async () => {
    await waitFor(async () => (await api('GET', '/runs')).body.items[0]?.trigger === 'schedule', 'the scheduled run', {
      timeoutMs: 15_000,
    })
    const anonymous = await fetch(`${base()}/status`)
    assert.equal(anonymous.status, 401)
    await anonymous.body?.cancel()
    const policy = await api('POST', '/policies', {
      scope: { type: 'tenant', tenant: 't1' },
      mailbox: { type: 'role', role: 'Trash' },
      days: 30,
    })
    assert.equal(policy.status, 201)
    const store = await server.services.get(storeServiceRef).open('alice' as AccountId)
    try {
      const trash = (await store.mailboxes()).find((m) => m.name === 'Trash')?.id as MailboxId
      const w = store.blobWriter()
      await w.write(Buffer.from('Subject: old\r\n\r\nx\r\n'))
      await store.append(trash, [{ blob: await w.commit(), flags: [], internalDate: Date.now() }], ORIGIN)
      const dry = await cli(['store', 'retention', '--dry-run', '-c', root])
      assert.deepEqual(dry, {
        code: 0,
        out: 'would delete 0 messages (0 bytes) in 1 accounts; 0 archived, 0 accounts held, 0 tombstones trimmed\n',
      })

      const signIn = await fetch(`http://127.0.0.1:${server.http?.port}/auth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'root@example.test', password: 'root-password-1' }),
      })
      const session = ((await signIn.json()) as { access_token: string }).access_token
      const hold = await api(
        'POST',
        '/holds',
        { scope: { type: 'principal', principal: 'alice@example.test' }, reason: 'case 7' },
        {
          authorization: `Bearer ${session}`,
          'content-type': 'application/json',
        },
      )
      assert.equal(hold.status, 201)
      assert.equal(hold.body.createdBy, 'root@example.test')
      await store.store(trash, { ranges: [[1, 1]] }, { op: 'add', flags: ['\\Deleted'] }, null, ORIGIN)
      await store.expunge(trash, null, ORIGIN)
      assert.equal((await store.status(trash)).messages, 0)
      const held = fs.readdirSync(path.join(root, 'archive', 'held', 'alice'))
      assert.equal(held.filter((f) => f.endsWith('.eml')).length, 1)
      await assert.rejects(server.services.get(storeServiceRef).deleteAccount('alice' as AccountId), /legal hold/)
      const alice = await server.services.get(directoryServiceRef).lookup('alice@example.test')
      const del = await fetch(`http://127.0.0.1:${server.http?.port}/api/v1/directory/principals/${alice?.id}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${session}` },
      })
      assert.deepEqual(
        [del.status, ((await del.json()) as { detail: string }).detail],
        [409, 'cannot delete alice@example.test: account alice is on legal hold'],
      )
      assert.ok(await server.services.get(directoryServiceRef).lookup('alice@example.test'))

      const exported = await cli(['store', 'export', 'alice@example.test', '-c', root])
      assert.match(exported.out, /^export \S+ started: .*\/archive\/exports\/\S+\/ /)
      const id = /export (\S+) started/.exec(exported.out)?.[1]
      await waitFor(async () => (await api('GET', `/exports/${id}`)).body.status === 'done', 'the export')
      const audit = (await api('GET', '/audit')).body.items
      assert.deepEqual(
        audit.slice(0, 4).map((a) => [a.action, a.actor]),
        [
          ['export', 'admin-token'],
          ['hold-create', 'root@example.test'],
          ['run', 'admin-token'],
          ['policy-create', 'admin-token'],
        ],
      )
    } finally {
      await store.close()
    }
    assert.deepEqual(await cli(['store', 'export', '-c', root]), {
      code: 2,
      out:
        'usage: haraka store verify [--repair] [account...] | orphans [--delete [--yes]] | gc [--dry-run] | retention [--dry-run] | ' +
        'export <login> [-c <dir>]\n',
    })
  })
})

describe('haraka auth user del', () => {
  it('deletes the store data first; a legal hold refuses and keeps the principal', async () => {
    const directory = server.services.get(directoryServiceRef)
    assert.deepEqual(await cli(['auth', '-c', root, 'user', 'del', 'alice@example.test']), {
      code: 1,
      out: 'admin API answered 409: cannot delete alice@example.test: account alice is on legal hold\n',
    })
    assert.ok(await directory.lookup('alice@example.test'))

    assert.equal((await cli(['auth', '-c', root, 'user', 'add', 'bob@example.test'])).out, 'added bob@example.test\n')
    const bob = (await directory.lookup('bob@example.test')) as { account: AccountId }
    const store = server.services.get(storeServiceRef)
    await store.ensureAccount(bob.account)
    assert.equal((await cli(['auth', '-c', root, 'user', 'del', 'bob@example.test'])).code, 0)
    assert.equal(await directory.lookup('bob@example.test'), null)
    await assert.rejects(store.open(bob.account), /does not exist/)
  })

  it('its store route needs an operator, answers 404 for an unknown principal and 405 for another method', async () => {
    const url = `http://127.0.0.1:${server.http?.port}/api/v1/store/principals/p-none/data`
    const gone = await fetch(url, { method: 'DELETE', headers: token })
    assert.deepEqual([gone.status, ((await gone.json()) as { detail: string }).detail], [404, 'no principal p-none'])
    const get = await fetch(url, { headers: token })
    assert.equal(get.status, 405)
    await get.body?.cancel()
    const anonymous = await fetch(url, { method: 'DELETE' })
    assert.equal(anonymous.status, 401)
    await anonymous.body?.cancel()
  })
})

describe('without retention.ini', () => {
  it('has no retention API and no hold', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-no-retention-'))
    const plain = await createServer({
      config: {
        me: 'mx.test',
        services: ['store'],
        http: { main: { port: 0 }, admin: { token: 'x' } },
        store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
      },
      log: { sinks: [recordSink()] },
    })
    try {
      await plain.listen()
      const res = await fetch(`http://127.0.0.1:${plain.http?.port}/api/v1/retention/status`, {
        headers: { authorization: 'Bearer x' },
      })
      assert.equal(res.status, 404)
      await res.body?.cancel()
      const svc = plain.services.get(storeServiceRef)
      await svc.ensureAccount('bob' as AccountId)
      await svc.deleteAccount('bob' as AccountId)
    } finally {
      await plain.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('without a directory: tenants are taken as given, principals are unknown', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-retention-plain-'))
    const plain = await createServer({
      config: {
        me: 'mx.test',
        services: ['store'],
        http: { main: { port: 0 }, admin: { token: 'x' } },
        store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
        retention: { main: { enabled: true }, archive: { dir: path.join(dir, 'archive') } },
      },
      log: { sinks: [recordSink()] },
    })
    try {
      await plain.listen()
      const call = (route: string, body: unknown) =>
        fetch(`http://127.0.0.1:${plain.http?.port}/api/v1/retention${route}`, {
          method: 'POST',
          headers: { authorization: 'Bearer x', 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      const policy = await call('/policies', {
        scope: { type: 'tenant', tenant: 'any' },
        mailbox: { type: 'all' },
        days: 9,
      })
      assert.equal(policy.status, 201)
      await policy.body?.cancel()
      const hold = await call('/holds', { scope: { type: 'principal', principal: 'alice' }, reason: 'r' })
      assert.equal(hold.status, 400)
      await hold.body?.cancel()
    } finally {
      await plain.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps its state and copies in S3 when [archive] store = s3', async () => {
    const s3 = await startS3Mock('haraka-v4-suite-retention-s3mock')
    try {
      const bucket = `retention-suite-${process.pid}`
      const keys = { endpoint: s3.endpoint, bucket, access_key_id: 'a', secret_access_key: 'b', force_path_style: true }
      await createS3Client({ ...keys, accessKeyId: 'a', secretAccessKey: 'b', forcePathStyle: true }).createBucket()
      const server3 = await createServer({
        config: {
          me: 'mx.test',
          services: ['store'],
          http: { main: { port: 0 }, admin: { token: 'x' } },
          store: { main: { driver: 'memory', blob: 'memory', search: 'none' }, s3: { ...keys, session_token: 't' } },
          retention: { main: { enabled: true }, archive: { store: 's3', prefix: 'r/' } },
        },
        log: { sinks: [recordSink()] },
      })
      try {
        await server3.listen()
        const res = await fetch(`http://127.0.0.1:${server3.http?.port}/api/v1/retention/status`, {
          headers: { authorization: 'Bearer x' },
        })
        assert.equal(((await res.json()) as { archive: string }).archive, `s3://${bucket}/r/`)
      } finally {
        await server3.close()
      }
    } finally {
      await s3.stop()
    }
  })

  it('refuses an S3 archive without the S3 settings', async () => {
    await assert.rejects(
      createServer({
        config: {
          me: 'mx.test',
          services: ['store'],
          store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
          retention: { main: { enabled: true }, archive: { store: 's3' } },
        },
        log: { sinks: [recordSink()] },
      }),
      /\[archive\] store = s3 needs store.ini \[s3\]/,
    )
  })
})
