import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createMemoryBlobStore, type MailStoreDriver } from 'haraka-suite/store'
import { SCHEMA_VERSION, type StoreProcesses, startStoreProcesses } from '#suite/store-sqlite/index'
import type { StoreHarness } from './kit.ts'

/** store-sqlite behind two store processes and the unix-socket RPC: what protocol processes see. */
export const sqliteProcessHarness: StoreHarness = {
  name: 'sqlite store processes',
  durable: true,
  schemaVersion: SCHEMA_VERSION,
  async open(opts = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h4s-'))
    const blobs = createMemoryBlobStore()
    const start = () =>
      startStoreProcesses({
        dir: path.join(root, 'meta'),
        socketDir: path.join(root, 's'),
        count: 2,
        ...(opts.pageSize ? { pageSize: opts.pageSize } : {}),
      })
    let procs: StoreProcesses = await start()
    let driver: MailStoreDriver = procs.client()
    const stop = async () => {
      await driver.close()
      await procs.close()
    }
    return {
      blobs,
      get driver() {
        return driver
      },
      async restart() {
        await stop()
        procs = await start()
        driver = procs.client()
        return { driver, blobs }
      },
      async destroy() {
        await stop()
        fs.rmSync(root, { recursive: true, force: true })
      },
    }
  },
}
