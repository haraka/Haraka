import type { AccountId } from '@haraka/core'
import type { EngineOptions } from '../core/engine.ts'
import { StoreEngine, userScope } from '../core/engine.ts'
import { type EngineRunner, engineDriver } from '../core/driver.ts'
import type { MailStoreDriver } from '../driver.ts'
import { StoreError } from '../errors.ts'
import { normalizeMailboxName } from '../names.ts'
import { MemoryTables } from './tables.ts'

/** Each step runs on its own loop turn, so a long read yields to other work between pages, as other drivers do. */
const nextTurn: EngineRunner = (fn) =>
  new Promise((resolve, reject) =>
    setImmediate(() => {
      try {
        resolve(fn())
      } catch (err) {
        reject(err)
      }
    }),
  )

export interface MemoryDriverOptions extends EngineOptions {
  readonly pageSize?: number
}

/**
 * The in-memory `MailStoreDriver`: the test kit's driver and the conformance kit's reference. Nothing is durable;
 * data lives as long as the driver object, so closing and reopening an account keeps it.
 */
export function createMemoryDriver(opts: MemoryDriverOptions = {}): MailStoreDriver {
  const accounts = new Map<AccountId, StoreEngine>()
  const pageSize = opts.pageSize ?? 500
  return {
    name: 'memory',
    capabilities: {
      acl: true,
      metadata: true,
      queryKeys: ['all', 'uid', 'flag', 'size', 'date', 'age', 'text', 'header', 'modseq', 'emailId', 'threadId'],
      sortInDriver: true,
      saveDate: true,
    },
    async open(account, _signal, o) {
      const engine = accounts.get(account)
      if (!engine) throw new StoreError('STORE_NO_MAILBOX', `account ${account} does not exist`)
      return engineDriver(engine, { run: nextTurn, pageSize, ...userScope(o) })
    },
    async createAccount(account, init) {
      if (accounts.has(account)) throw new StoreError('STORE_EXISTS', `account ${account} exists`)
      for (const mb of init.mailboxes) normalizeMailboxName(mb.name)
      const engine = new StoreEngine(account, new MemoryTables(), opts)
      engine.init(init.mailboxes)
      accounts.set(account, engine)
    },
    async deleteAccount(account) {
      accounts.delete(account)
    },
    async *accounts() {
      const ids = [...accounts.keys()].sort()
      for (let i = 0; i < ids.length; i += pageSize) yield ids.slice(i, i + pageSize)
    },
    async migrate() {
      return { from: 1, to: 1 }
    },
    async close() {},
  }
}
