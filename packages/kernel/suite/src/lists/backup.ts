import path from 'node:path'
import { treeContributor } from 'haraka/backup'

/** The SQLite lists store: lists, members and held posts. */
export const listsBackup = treeContributor({
  name: 'lists',
  phase: 'database',
  covers: ['lists:sqlite'],
  async paths(ctx) {
    const { listsSchema } = await import('../lists-service.ts')
    const cfg = (await ctx.config.load('lists.ini', listsSchema)).current().value
    return cfg.store.backend === 'sqlite' ? [path.resolve(ctx.root, cfg.store.path)] : []
  },
})
