import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AccountId } from 'haraka/core'
import { StoreError } from 'haraka-suite/store'
import {
  createSqliteDriver,
  type SqliteDriver,
  type StoreClient,
  type StoreProcesses,
  startStoreProcesses,
} from '#suite/store-sqlite/index'
import type { GroupwareHarness } from './groupware-kit.ts'

/** The mail account file the groupware tables live in; `StoreService.ensureAccount` in production. */
export const ensureSqliteAccount = (driver: () => SqliteDriver | StoreClient) => (account: AccountId) =>
  driver()
    .createAccount(account, { mailboxes: [{ name: 'INBOX', specialUse: [] }] })
    .catch((err: unknown) => {
      if (!(err instanceof StoreError && err.code === 'STORE_EXISTS')) throw err
    })

/** store-sqlite in-process, one temporary directory per instance. */
export const sqliteGroupwareHarness: GroupwareHarness = {
  name: 'sqlite',
  durable: true,
  async open(opts = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-d3-sqlite-'))
    const make = () => createSqliteDriver({ dir, ...(opts.pageSize ? { pageSize: opts.pageSize } : {}) })
    let driver = make()
    return {
      get driver() {
        return driver.groupware
      },
      ensureAccount: ensureSqliteAccount(() => driver),
      async restart() {
        await driver.close()
        driver = make()
        return driver.groupware
      },
      async destroy() {
        await driver.close()
        fs.rmSync(dir, { recursive: true, force: true })
      },
    }
  },
}

/** store-sqlite behind two store processes and the unix-socket RPC: what protocol processes see. */
export const sqliteProcessGroupwareHarness: GroupwareHarness = {
  name: 'sqlite store processes',
  durable: true,
  async open(opts = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h4g-'))
    const start = () =>
      startStoreProcesses({
        dir: path.join(root, 'meta'),
        socketDir: path.join(root, 's'),
        count: 2,
        ...(opts.pageSize ? { pageSize: opts.pageSize } : {}),
      })
    let procs: StoreProcesses = await start()
    let client = procs.client()
    const stop = async () => {
      await client.close()
      await procs.close()
    }
    return {
      get driver() {
        return client.groupware
      },
      ensureAccount: ensureSqliteAccount(() => client),
      async restart() {
        await stop()
        procs = await start()
        client = procs.client()
        return client.groupware
      },
      async destroy() {
        await stop()
        fs.rmSync(root, { recursive: true, force: true })
      },
    }
  },
}
