import { fork } from 'node:child_process'
import path from 'node:path'
import { createPackBlobStore } from '#suite/blob-pack/index'
import { createSqliteDriver, createStoreClient, SQLITE_CAPABILITIES } from '#suite/store-sqlite/index'
import { withoutCoverage } from '../lib/spawn.ts'
import { type CrashTarget, storeOps } from '../store/crash-kit.ts'
import { ALICE, service } from '../store/kit.ts'

const PROCESS = path.join(
  import.meta.dirname,
  '..',
  '..',
  'packages',
  'kernel',
  'suite',
  'src',
  'store-sqlite',
  'process.ts',
)

/**
 * The production shape for new mail: a store process with fullfsync (what gets kill -9'd) under this protocol
 * process, which writes blobs to blob-pack. `syncViaStore`: blob-pack's segment fsyncs run in the store process.
 */
export function packStoreProcessTarget(root: string, { syncViaStore = false, shardedPack = false } = {}): CrashTarget {
  const meta = path.join(root, 'meta')
  const blobDir = path.join(root, 'blobs')
  const socket = path.join(root, 'store.sock')
  return {
    async start() {
      const args = ['--dir', meta, '--socket', socket, '--fullfsync']
      if (shardedPack) args.push('--pack-dir', blobDir)
      const child = fork(PROCESS, args, {
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        // A killed child leaves an empty coverage file, which drops the whole coverage report.
        env: withoutCoverage(process.env),
      })
      await new Promise<void>((resolve, reject) => {
        child.once('message', () => resolve())
        child.once('exit', (code) => reject(new Error(`store process exited ${code}`)))
      })
      const driver = createStoreClient({
        sockets: [socket],
        capabilities: SQLITE_CAPABILITIES,
        connectTimeoutMs: 100,
        blobs: shardedPack,
      })
      const blobs =
        driver.blobs ??
        (await createPackBlobStore({
          dir: blobDir,
          ...(syncViaStore ? { sync: (file: string) => driver.syncFile(file) } : {}),
        }))
      const svc = service({ driver, blobs })
      await svc.ensureAccount(ALICE)
      const store = await svc.open(ALICE)
      return {
        child,
        ops: storeOps(store),
        async stop() {
          await svc.close()
          await driver.close()
          await blobs.close()
        },
      }
    },
    async inspect() {
      const driver = createSqliteDriver({ dir: meta, fullfsync: true })
      const blobs = await createPackBlobStore({ dir: shardedPack ? path.join(blobDir, 'shard-0') : blobDir })
      return {
        driver,
        blobs,
        async close() {
          await driver.close()
          await blobs.close()
        },
      }
    },
  }
}
