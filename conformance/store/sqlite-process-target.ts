import { fork } from 'node:child_process'
import path from 'node:path'
import { createFsBlobStore } from 'haraka/blob-fs'
import { createSqliteDriver, createStoreClient, SQLITE_CAPABILITIES } from '#suite/store-sqlite/index'
import { withoutCoverage } from '../lib/spawn.ts'
import { type CrashTarget, storeOps } from './crash-kit.ts'
import { ALICE, service } from './kit.ts'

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
 * The store-process kill: this process is the protocol process (AccountStore, blob-fs, the RPC client) and the
 * store process is what gets kill -9'd mid-call.
 */
export function storeProcessTarget(root: string): CrashTarget {
  const meta = path.join(root, 'meta')
  const blobDir = path.join(root, 'blobs')
  const socket = path.join(root, 'store.sock')
  return {
    async start() {
      const child = fork(PROCESS, ['--dir', meta, '--socket', socket], {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: withoutCoverage(process.env),
      })
      let output = ''
      child.stdout?.on('data', (d: Buffer) => (output += d))
      child.stderr?.on('data', (d: Buffer) => (output += d))
      await new Promise<void>((resolve, reject) => {
        child.once('message', () => resolve())
        child.once('exit', (code) => reject(new Error(`store process exited ${code}: ${output}`)))
      })
      const driver = createStoreClient({ sockets: [socket], capabilities: SQLITE_CAPABILITIES, connectTimeoutMs: 100 })
      const blobs = await createFsBlobStore({ dir: blobDir })
      const svc = service({ driver, blobs })
      await svc.ensureAccount(ALICE)
      const store = await svc.open(ALICE)
      return {
        child,
        output: () => output,
        ops: storeOps(store),
        async stop() {
          await svc.close()
          await driver.close()
          await blobs.close()
        },
      }
    },
    async inspect() {
      const driver = createSqliteDriver({ dir: meta })
      const blobs = await createFsBlobStore({ dir: blobDir })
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
