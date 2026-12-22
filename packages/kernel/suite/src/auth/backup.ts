import path from 'node:path'
import { treeContributor } from 'haraka/backup'
import { authConfigSchema } from './config.ts'

/** The SQLite directory: users, domains, aliases and app passwords. */
export const directoryBackup = treeContributor({
  name: 'directory',
  phase: 'database',
  covers: ['directory:sqlite'],
  async paths(ctx) {
    const cfg = (await ctx.config.load('auth.ini', authConfigSchema)).current().value
    return cfg.directory.backend === 'sqlite' ? [path.resolve(ctx.root, cfg.directory.path)] : []
  },
})
