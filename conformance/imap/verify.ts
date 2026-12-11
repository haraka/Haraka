import path from 'node:path'
import { parseArgs } from 'node:util'
import { createFsBlobStore } from 'haraka/blob-fs'
import { messageIndexer } from '@haraka/message-index'
import { createInProcessNotifier, createStoreService } from 'haraka-suite/store'
import { createSqliteDriver } from '#suite/store-sqlite/index'
import type { Writer } from '../../tools/lib/process.ts'

/**
 * `haraka store verify` for the crash loop: opens the data directory of `server.ts --store sqlite --data <dir>` and
 * runs StoreService.verify over every account; exit 1 on any problem.
 *
 * usage: node conformance/imap/verify.ts --data dir
 */
export async function main(argv: string[], out: Writer = process.stdout): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { data: { type: 'string' } } })
  if (!values.data) throw new Error('verify: --data <dir> is required')
  const driver = createSqliteDriver({ dir: path.join(values.data, 'meta') })
  const blobs = await createFsBlobStore({ dir: path.join(values.data, 'blobs') })
  const store = createStoreService({ driver, blobs, notifier: createInProcessNotifier(), indexer: messageIndexer })
  try {
    const report = await store.verify(null)
    out.write(`${JSON.stringify(report)}\n`)
    return report.ok ? 0 : 1
  } finally {
    await store.close()
    await driver.close()
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
