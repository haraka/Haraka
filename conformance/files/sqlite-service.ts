import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createSqliteDriver,
  type SqliteDriver,
  type StoreClient,
  type StoreProcesses,
  startStoreProcesses,
} from '#suite/store-sqlite/index'
import { ensureSqliteAccount } from '../store/groupware-sqlite.ts'
import type { FilesHarness } from './kit.ts'

/** store-sqlite in-process, one temporary directory per instance. */
export const sqliteFilesHarness: FilesHarness = {
  name: 'sqlite',
  durable: true,
  async open(opts) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-files-sqlite-'))
    const make = (): SqliteDriver =>
      createSqliteDriver({ dir, now: opts.now, ...(opts.pageSize ? { pageSize: opts.pageSize } : {}) })
    let driver = make()
    return {
      get driver() {
        return driver.files
      },
      ensureAccount: ensureSqliteAccount(() => driver),
      async restart() {
        await driver.close()
        driver = make()
        return driver.files
      },
      async destroy() {
        await driver.close()
        fs.rmSync(dir, { recursive: true, force: true })
      },
    }
  },
}

/** store-sqlite behind two store processes and the unix-socket RPC: what protocol processes see. */
export const sqliteProcessFilesHarness: FilesHarness = {
  name: 'sqlite store processes',
  durable: true,
  async open(opts) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h4f-'))
    const start = () =>
      startStoreProcesses({
        dir: path.join(root, 'meta'),
        socketDir: path.join(root, 's'),
        count: 2,
        ...(opts.pageSize ? { pageSize: opts.pageSize } : {}),
      })
    let procs: StoreProcesses = await start()
    let client: StoreClient = procs.client()
    const stop = async () => {
      await client.close()
      await procs.close()
    }
    return {
      get driver() {
        return client.files
      },
      ensureAccount: ensureSqliteAccount(() => client),
      async restart() {
        await stop()
        procs = await start()
        client = procs.client()
        return client.files
      },
      async destroy() {
        await stop()
        fs.rmSync(root, { recursive: true, force: true })
      },
    }
  },
}
