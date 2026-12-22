import path from 'node:path'
import { bulkInjectSchema } from '../bulk-inject/config.ts'
import { queueSchema } from '../config.ts'
import { suppressionSchema } from '../suppression/service.ts'
import { treeContributor } from './tree.ts'
import type { BackupContributors } from './types.ts'

/** The config directory: `<root>/config`, with the keys, certificates and secrets in it. */
const configFiles = treeContributor({
  name: 'config',
  phase: 'file',
  paths: async (ctx) => [path.join(ctx.root, 'config')],
})

/** The file queue (`queue.ini [main] dir`, default `queue`) and the SQLite queue's `queue.sqlite` and bodies. */
const queue = treeContributor({
  name: 'queue',
  phase: 'file',
  covers: ['queue:fs', 'queue:sqlite'],
  async paths(ctx) {
    const cfg = (await ctx.config.load('queue.ini', queueSchema)).current().value
    return [
      path.resolve(ctx.root, cfg.main.dir ?? 'queue'),
      ...(cfg.main.store === 'sqlite' ? [path.resolve(ctx.root, cfg.sqlite.dir)] : []),
    ]
  },
})

const suppression = treeContributor({
  name: 'suppression',
  phase: 'database',
  covers: ['suppression:sqlite'],
  async paths(ctx) {
    const cfg = (await ctx.config.load('suppression.ini', suppressionSchema)).current().value
    return [path.resolve(ctx.root, cfg.sqlite.path)]
  },
})

const bulkInject = treeContributor({
  name: 'bulk-inject',
  phase: 'database',
  covers: ['bulk-inject:sqlite'],
  async paths(ctx) {
    const cfg = (await ctx.config.load('bulk-inject.ini', bulkInjectSchema)).current().value
    return [path.resolve(ctx.root, cfg.store.path)]
  },
})

/** What the `haraka` package itself keeps on disk: its config, the queue, the suppression list and bulk-inject's keys. */
export function registerCoreBackup(into: Pick<BackupContributors, 'add'>): void {
  for (const c of [suppression, bulkInject, queue, configFiles]) into.add(c)
}
