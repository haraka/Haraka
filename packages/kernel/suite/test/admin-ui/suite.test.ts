import assert from 'node:assert/strict'
import { cp, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'

// examples/suite serves the admin UI, the onboard API and autoconfig (a copy on OS-chosen ports, data in its temp dir).
const repo = fileURLToPath(new URL('../../../../../', import.meta.url))
let root: string
let server: Server
let base: string

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 's-admin-suite-'))
  await cp(path.join(repo, 'examples/suite'), root, { recursive: true })
  await symlink(path.join(repo, 'node_modules'), path.join(root, 'node_modules'))
  const dir = path.join(root, 'config')
  for (const file of (await readdir(dir)).filter((f) => f.endsWith('.ini'))) {
    const text = await readFile(path.join(dir, file), 'utf8')
    await writeFile(
      path.join(dir, file),
      text
        .replace(/^port=\d+$/gm, 'port=0')
        .replace(/=127\.0\.0\.1:\d+$/gm, '=127.0.0.1:0')
        .replaceAll('../../.work/suite/', `${root}/data/`),
    )
  }
  server = await createServer({ config: { dir }, log: { sinks: [{ format: 'json', write: () => {} }] } })
  await server.listen()
  base = `http://127.0.0.1:${server.http?.port}`
})
after(async () => {
  await server?.close()
  await rm(root, { recursive: true, force: true })
})

test('the suite serves /admin, the onboard API for its operator, and autoconfig', async () => {
  const page = await fetch(`${base}/admin/`)
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-security-policy') ?? '', /script-src 'self'/)
  const login = await fetch(`${base}/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin@suite.test', password: 'admin-dev-password' }),
  })
  assert.equal(login.status, 200)
  const { access_token } = (await login.json()) as { access_token: string }
  const auth = { authorization: `Bearer ${access_token}` }
  const key = await fetch(`${base}/api/v1/onboard/domains/suite.test/dkim`, { method: 'POST', headers: auth })
  assert.equal(key.status, 201)
  const records = (await (
    await fetch(`${base}/api/v1/onboard/domains/suite.test/records`, { headers: auth })
  ).json()) as {
    records: { id: string }[]
  }
  assert.ok(records.records.some((r) => r.id.startsWith('dkim:')))
  const stats = await fetch(`${base}/api/v1/queue/stats`, { headers: auth })
  assert.equal(stats.status, 200)
  const auto = await fetch(`${base}/mail/config-v1.1.xml?emailaddress=alice%40suite.test`)
  assert.equal(auto.status, 200)
  assert.match(await auto.text(), /<hostname>mail\.suite\.test<\/hostname>/)
})
