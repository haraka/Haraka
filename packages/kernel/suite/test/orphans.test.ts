import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { directoryServiceRef } from '@haraka/auth'
import type { AccountId, PrincipalId, TenantId } from '@haraka/core'
import { storeServiceRef } from '@haraka/store'
import { createServer, suite } from 'haraka-suite'
import { main } from '../../haraka/src/cli.ts'
import { recordSink } from '../../haraka/test/support.ts'

let root: string
let server: Awaited<ReturnType<typeof createServer>>
let session: string
let holdId: string
const cfg = () => path.join(root, 'config')
const token = { authorization: 'Bearer t0k3n' }

async function cli(args: string[], answer?: string) {
  const out: string[] = []
  const err: string[] = []
  const code = await main(
    [...args, '-c', root],
    {
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
      fetch: (...a) => fetch(...a),
      ...(answer === undefined ? {} : { stdin: async () => Buffer.from(answer) }),
    },
    [suite],
  )
  return { code, out: out.join(''), err: err.join('') }
}

const accounts = async () => {
  const out: AccountId[] = []
  const store = server.services.get(storeServiceRef)
  for (const a of ['kept', 'gone', 'held'] as AccountId[])
    if (
      await store.open(a).then(
        (s) => s.close().then(() => true),
        () => false,
      )
    )
      out.push(a)
  return out
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-orphans-'))
  fs.mkdirSync(cfg())
  const files: Record<string, string> = {
    me: 'mx.test\n',
    services: '@haraka/auth\nstore\n',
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
  const ids: Record<string, PrincipalId> = {}
  for (const name of ['kept', 'gone', 'held']) {
    const p = await admin?.upsertPrincipal({
      kind: 'individual',
      name: `${name}@example.test`,
      tenant: null as TenantId | null,
      account: name as AccountId,
      emails: [`${name}@example.test`],
      disabled: false,
    })
    ids[name] = p?.id as PrincipalId
    await server.services.get(storeServiceRef).ensureAccount(name as AccountId)
  }
  const signIn = await fetch(`http://127.0.0.1:${server.http?.port}/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'root@example.test', password: 'root-password-1' }),
  })
  session = ((await signIn.json()) as { access_token: string }).access_token
  const hold = await fetch(`http://127.0.0.1:${server.http?.port}/api/v1/retention/holds`, {
    method: 'POST',
    headers: { authorization: `Bearer ${session}`, 'content-type': 'application/json' },
    body: JSON.stringify({ scope: { type: 'principal', principal: 'held@example.test' }, reason: 'case 9' }),
  })
  assert.equal(hold.status, 201)
  holdId = ((await hold.json()) as { id: string }).id
  // deleted from the directory alone, as every deletion did before the store followed it
  for (const name of ['gone', 'held']) await admin?.deletePrincipal(ids[name] as PrincipalId)
})
after(async () => {
  await server.close()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('store accounts without a principal', () => {
  it('store verify reports them', async () => {
    assert.deepEqual(await cli(['store', 'verify']), {
      code: 1,
      out: 'orphan gone: no principal owns it (haraka store orphans)\norphan held: no principal owns it (haraka store orphans)\n3 accounts: 2 problems\n',
      err: '',
    })
  })

  it('store orphans lists them; --delete asks first, deletes through the same path and respects a legal hold', async () => {
    assert.deepEqual(await cli(['store', 'orphans']), { code: 0, out: 'gone\nheld\n', err: '' })
    assert.deepEqual(await cli(['store', 'orphans', '--delete'], 'n\n'), {
      code: 1,
      out: 'gone\nheld\nnothing deleted\n',
      err: 'Delete these 2 accounts with all their mail, calendars and contacts? [y/N] ',
    })
    assert.deepEqual(await accounts(), ['kept', 'gone', 'held'])
    assert.deepEqual(await cli(['store', 'orphans', '--delete'], 'y\n'), {
      code: 1,
      out: 'gone\nheld\ndeleted gone\n',
      err: 'Delete these 2 accounts with all their mail, calendars and contacts? [y/N] admin API answered 409: account held is on legal hold\n',
    })
    assert.deepEqual(await accounts(), ['kept', 'held'])
    assert.deepEqual(await cli(['store', 'orphans', '--delete', '--yes']), {
      code: 1,
      out: 'held\n',
      err: 'admin API answered 409: account held is on legal hold\n',
    })
  })

  it('the delete route takes only an orphan', async () => {
    const url = (a: string) => `http://127.0.0.1:${server.http?.port}/api/v1/store/orphans/${a}`
    for (const [account, status, detail] of [
      ['kept', 409, 'account kept belongs to kept@example.test'],
      ['nope', 404, 'no account nope'],
    ] as const) {
      const res = await fetch(url(account), { method: 'DELETE', headers: token })
      assert.deepEqual([res.status, ((await res.json()) as { detail: string }).detail], [status, detail])
    }
    assert.deepEqual(await accounts(), ['kept', 'held'])
    const get = await fetch(url('held'), { headers: token })
    assert.equal(get.status, 405)
    await get.body?.cancel()
  })

  it('store orphans says so when there are none', async () => {
    const release = await fetch(`http://127.0.0.1:${server.http?.port}/api/v1/retention/holds/${holdId}/release`, {
      method: 'POST',
      headers: { authorization: `Bearer ${session}` },
    })
    assert.equal(release.status, 200)
    await release.body?.cancel()
    assert.deepEqual(await cli(['store', 'orphans', '--delete', '--yes']), {
      code: 0,
      out: 'held\ndeleted held\n',
      err: '',
    })
    assert.deepEqual(await cli(['store', 'orphans']), { code: 0, out: 'no orphaned accounts\n', err: '' })
    assert.deepEqual(await cli(['store', 'orphans', '--delete']), { code: 0, out: 'no orphaned accounts\n', err: '' })
  })
})
