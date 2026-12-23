import path from 'node:path'
import { treeContributor } from 'haraka/backup'

/**
 * What is left in `<root>/data` once the stores took theirs: the key files (`booking.key`, `image-proxy.key`,
 * `vapid.json`, `admin.token`) and anything else, a database a plugin keeps there included.
 */
export const dataFilesBackup = treeContributor({
  name: 'data-files',
  phase: 'file',
  fallback: true,
  paths: async (ctx) => [path.join(ctx.root, 'data')],
})
