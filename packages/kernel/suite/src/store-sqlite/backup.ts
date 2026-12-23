import path from 'node:path'
import { treeContributor } from 'haraka/backup'
import { storeSettings } from '../backup/settings.ts'

/**
 * The SQLite mail store: every account database under `[sqlite] dir` and `sharing.sqlite` beside it, through the
 * online backup API. The search index is rebuilt after a restore and the store processes' sockets are not data.
 */
export const storeSqliteBackup = treeContributor({
  name: 'store-sqlite',
  phase: 'database',
  covers: ['store.driver:sqlite'],
  async paths(ctx) {
    const cfg = await storeSettings(ctx.config)
    if (cfg.main.driver !== 'sqlite') return []
    const accounts = path.resolve(ctx.root, cfg.sqlite.dir)
    return [accounts, path.join(accounts, '..', 'sharing.sqlite')]
  },
  async exclude(ctx) {
    const cfg = await storeSettings(ctx.config)
    if (cfg.main.driver !== 'sqlite') return []
    return [
      path.resolve(ctx.root, cfg.search.dir),
      path.resolve(ctx.root, cfg.processes.socket_dir ?? path.join(cfg.sqlite.dir, '..', 'sockets')),
    ]
  },
})
