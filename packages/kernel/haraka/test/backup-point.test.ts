import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  type BackupContributor,
  backupContributorsExtensionPoint,
  backupContributorsRef,
  createBackupContributors,
  definePlugin,
  inRunOrder,
} from 'haraka'
import { fromName, toName } from 'haraka/backup'
import { start } from './support.ts'

const contributor = (name: string, phase: BackupContributor['phase']): BackupContributor => ({
  name,
  version: 1,
  phase,
  covers: [],
  targets: async () => [],
  backup: async () => undefined,
  restore: async () => undefined,
  verify: async () => [],
})

describe('the backup extension point', () => {
  it('lets a plugin that extends haraka register a contributor, after the built-in ones', async () => {
    const plugin = definePlugin({
      name: 'fake-store-backup',
      extends: ['haraka'],
      setup(env) {
        env.extensionPoint(backupContributorsExtensionPoint).add(contributor('fake-store', 'database'))
      },
    })
    const s = await start({ plugins: ['fake-store-backup'] }, { plugins: [plugin] })
    try {
      const names = s.server.services
        .get(backupContributorsRef)
        .list()
        .map((c) => c.name)
      assert.deepEqual(names.slice(0, 4), ['suppression', 'bulk-inject', 'queue', 'config'])
      assert.ok(names.includes('store-sqlite') && names.includes('blob-pack'))
      assert.equal(names.at(-1), 'fake-store')
    } finally {
      await s.stop()
    }
  })

  it('refuses two contributors of one name', async () => {
    const plugin = definePlugin({
      name: 'clash',
      extends: ['haraka'],
      setup(env) {
        env.extensionPoint(backupContributorsExtensionPoint).add(contributor('queue', 'file'))
      },
    })
    await assert.rejects(start({ plugins: ['clash'] }, { plugins: [plugin] }), { code: 'BACKUP_DUPLICATE' })
  })

  it('orders by phase and keeps registration order within one', () => {
    const all = createBackupContributors()
    for (const c of [
      contributor('f1', 'file'),
      contributor('b1', 'blob'),
      contributor('d1', 'database'),
      contributor('b2', 'blob'),
      contributor('d2', 'database'),
    ])
      all.add(c)
    assert.deepEqual(
      inRunOrder(all.list()).map((c) => c.name),
      ['d1', 'd2', 'b1', 'b2', 'f1'],
    )
    all.add({ ...contributor('rest', 'file'), fallback: true })
    all.add(contributor('f2', 'file'))
    assert.deepEqual(
      inRunOrder(all.list())
        .map((c) => c.name)
        .slice(-3),
      ['f1', 'f2', 'rest'],
    )
  })

  it('names files relative to the install root, or absolute outside it', () => {
    assert.equal(toName('/srv/haraka', '/srv/haraka/data/a.sqlite'), 'data/a.sqlite')
    assert.equal(toName('/srv/haraka', '/var/lib/x/a'), '@abs/var/lib/x/a')
    assert.equal(fromName('/srv/haraka', 'data/a.sqlite'), '/srv/haraka/data/a.sqlite')
    assert.equal(fromName('/srv/haraka', '@abs/var/lib/x/a'), '/var/lib/x/a')
    assert.throws(() => fromName('/srv/haraka', '../etc/passwd'), /leaves the install/)
    assert.throws(() => fromName('/srv/haraka', '/etc/passwd'), /leaves the install/)
  })
})
