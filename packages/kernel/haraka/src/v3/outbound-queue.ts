import path from 'node:path'

import { projectConfig } from './connection.ts'

const configured: unknown = projectConfig().get('queue_dir')

/** v3's outbound/queue.js: where v3 kept its queue files (config/queue_dir, else `queue` in the install). */
export default {
  queue_dir: path.resolve(
    process.env.HARAKA ?? process.cwd(),
    typeof configured === 'string' && configured ? configured : 'queue',
  ),
}
