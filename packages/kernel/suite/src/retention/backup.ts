import path from 'node:path'
import { schema } from '@haraka/config/schema'
import { treeContributor } from 'haraka/backup'
import { retentionConfigShape } from './config.ts'

/** The held copies and the audit log of legal holds, when the archive is a directory. */
export const retentionArchiveBackup = treeContributor({
  name: 'retention-archive',
  phase: 'file',
  async paths(ctx) {
    const cfg = (await ctx.config.load('retention.ini', schema(retentionConfigShape))).current().value
    return cfg.archive.store === 'fs' ? [path.resolve(ctx.root, cfg.archive.dir)] : []
  },
})
