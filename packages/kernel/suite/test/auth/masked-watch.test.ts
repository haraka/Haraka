import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { migrate, openSqliteDb, SqlDirectory } from '#auth'
import type { DomainName } from 'haraka/core'

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10))
  assert.ok(ok())
}

test('a masked-address write by another process reaches a watcher', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-masked-watch-'))
  const file = path.join(dir, 'directory.sqlite')
  const server = openSqliteDb(file)
  const cli = openSqliteDb(file)
  try {
    await migrate(server)
    const mine = new SqlDirectory({ db: server, maskedPollMs: 20 })
    const theirs = new SqlDirectory({ db: cli })
    await mine.admin.upsertDomain({ name: 'example.com' as DomainName, tenant: null, kind: 'local' })
    const alice = await mine.admin.upsertPrincipal({
      kind: 'individual',
      name: 'alice',
      tenant: null,
      account: null,
      emails: ['alice@example.com'],
      disabled: false,
    })
    let beacons = 0
    const stop = mine.masked.watch(alice.id, () => beacons++)
    const made = await theirs.masked.create(alice.id, { createdBy: 'haraka masked' })
    await until(() => beacons === 1)
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(beacons, 1, 'one change is one beacon')
    await theirs.masked.update(alice.id, made?.id as string, { state: 'enabled' })
    await until(() => beacons === 2)
    stop()
    await theirs.masked.update(alice.id, made?.id as string, { state: 'disabled' })
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(beacons, 2, 'a stopped watch reads nothing')
  } finally {
    await server.close()
    await cli.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
