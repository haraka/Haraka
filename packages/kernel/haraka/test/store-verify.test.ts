import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'node:test'
import type { AccountId } from '@haraka/core'
import { storeServiceRef } from '@haraka/store'
import { main } from '../src/cli.ts'
import { createServer, suite } from 'haraka-suite'
import type { Server } from '../src/server.ts'
import { recordSink } from './support.ts'

let root: string
let server: Server
const cfg = () => path.join(root, 'config')

async function run(args: string[]) {
  const out: string[] = []
  const code = await main(
    args,
    { out: (t) => void out.push(t), err: (t) => void out.push(t), fetch: (...a) => fetch(...a) },
    [suite],
  )
  return { code, out: out.join('') }
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-s1-verify-'))
  fs.mkdirSync(cfg())
  const files: Record<string, string> = {
    me: 'mx.test\n',
    services: 'store\n',
    'http.ini': '[main]\nport=0\n[admin]\ntoken=t0k3n\n',
    'smtp.ini': '[main]\nnodes=0\n',
    'store.ini': `[main]\ndriver=sqlite\nblob=memory\nsearch=none\n[sqlite]\ndir=${path.join(root, 'store', 'accounts')}\n[processes]\ncount=0\n`,
  }
  for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(cfg(), f), t)
  server = await createServer({ config: { dir: cfg(), watch: false }, log: { sinks: [recordSink()] } })
  await server.listen()
  fs.writeFileSync(path.join(cfg(), 'http.ini'), `[main]\nport=${server.http?.port}\n[admin]\ntoken=t0k3n\n`)
  await server.services.get(storeServiceRef).ensureAccount('alice' as AccountId)
})
after(async () => {
  await server.close()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('haraka store verify', () => {
  it('checks the accounts and the share index, and repairs the index', async () => {
    assert.deepEqual(await run(['store', 'verify', '-c', root]), { code: 0, out: '1 accounts: OK\n' })
    // an index row with no ACL behind it, as a crash between the two writes leaves
    const db = new DatabaseSync(path.join(root, 'store', 'sharing.sqlite'))
    db.prepare(
      "INSERT INTO share_index (account, kind, object, grantee, tenant, rights) VALUES ('alice', 'mailbox', '99', 'anyone', NULL, 'lr')",
    ).run()
    db.close()
    const found = await run(['store', 'verify', 'alice', '-c', root])
    assert.equal(found.code, 1)
    assert.match(found.out, /^index alice mailbox 99: stale\n1 accounts: 1 problems\n$/)
    const repaired = await run(['store', 'verify', '--repair', '-c', root])
    assert.deepEqual(repaired, { code: 0, out: 'index alice mailbox 99: stale (repaired)\n1 accounts: OK\n' })
    assert.equal((await run(['store', 'verify', '-c', root])).code, 0)
  })

  it('answers 404 naming an unknown account', async () => {
    const res = await fetch(`http://127.0.0.1:${server.http?.port}/api/v1/store/verify?account=alice&account=ghost`, {
      method: 'POST',
      headers: { authorization: 'Bearer t0k3n' },
    })
    assert.equal(res.status, 404)
    assert.deepEqual(await res.json(), { type: 'not-found', detail: 'no account ghost' })
    await assert.rejects(
      run(['store', 'verify', 'ghost', '-c', root]),
      /^Error: admin API answered 404: no account ghost$/,
    )
  })

  it('without a directory, cannot tell which accounts are orphans', async () => {
    const res = await fetch(`http://127.0.0.1:${server.http?.port}/api/v1/store/orphans`, {
      headers: { authorization: 'Bearer t0k3n' },
    })
    assert.deepEqual(await res.json(), { type: 'conflict', detail: 'no directory service: account owners are unknown' })
    await assert.rejects(
      run(['store', 'orphans', '--delete', '-c', root]),
      /^Error: admin API answered 409: no directory service: account owners are unknown$/,
    )
    const del = await fetch(`http://127.0.0.1:${server.http?.port}/api/v1/store/orphans/alice`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer t0k3n' },
    })
    assert.equal(del.status, 409)
    await del.body?.cancel()
  })

  it('answers 404 and 405 off its one route', async () => {
    const base = `http://127.0.0.1:${server.http?.port}/api/v1/store`
    const auth = { authorization: 'Bearer t0k3n' }
    assert.equal((await fetch(`${base}/nope`, { method: 'POST', headers: auth })).status, 404)
    assert.equal((await fetch(`${base}/verify`, { headers: auth })).status, 405)
  })
})
