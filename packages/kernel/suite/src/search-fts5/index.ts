import fs from 'node:fs/promises'
import type { AccountId } from 'haraka/core'
import type { SearchIndex } from '#store'
import { AccountIndex, accountFile, narrows } from './account-index.ts'

export { AccountIndex, accountFile, matchExpression, narrows, SCHEMA_VERSION, TRIGRAM } from './account-index.ts'
export { searchShardOf, startFts5Process, type Fts5Process, type Fts5ProcessOptions } from './process.ts'

export interface Fts5Options {
  /** One index file per account under it. */
  readonly dir: string
  /** Account files held open at once (default 256); the least recently used one closes past it. */
  readonly maxOpen?: number
}

export const PAGE_SIZE = 500

/** A synchronous SearchIndex over one FTS5 file per account; the recently used files stay open. */
export interface Fts5SearchIndex extends SearchIndex {
  /** Bytes on disk for one account (0 before its first use). */
  size(account: AccountId): Promise<number>
}

/**
 * SQLite FTS5 with the trigram tokenizer (08 §6.3): exact on folded text for terms of three or more characters, so
 * `substring` is true and verify only reads rows for the shorter terms and header names. Calls run on the caller's
 * event loop; `startFts5Process` runs the same index in a separate process.
 */
export function createFts5SearchIndex(opts: Fts5Options): Fts5SearchIndex {
  const maxOpen = opts.maxOpen ?? 256
  /** In use order, oldest first. */
  const open = new Map<AccountId, AccountIndex>()
  const of = (account: AccountId) => {
    let a = open.get(account)
    if (a) open.delete(account)
    else a = new AccountIndex(accountFile(opts.dir, account))
    open.set(account, a)
    if (open.size > maxOpen) {
      const [oldest, index] = open.entries().next().value as [AccountId, AccountIndex]
      index.close()
      open.delete(oldest)
    }
    return a
  }
  return {
    name: 'fts5',
    capabilities: () => ({ substring: true, ranking: false, semantic: false, languages: [] }),
    narrows,
    async apply(account, batch, signal) {
      signal?.throwIfAborted()
      return of(account).apply(batch)
    },
    async *candidates(account, mailbox, q, signal) {
      const all = of(account).candidates(mailbox, q)
      for (let i = 0; i < all.length; i += PAGE_SIZE) {
        signal?.throwIfAborted()
        yield all.slice(i, i + PAGE_SIZE)
      }
    },
    watermark: async (account) => of(account).watermark(),
    async reset(account) {
      open.get(account)?.close()
      open.delete(account)
      const file = accountFile(opts.dir, account)
      for (const f of [file, `${file}-wal`, `${file}-shm`]) await fs.rm(f, { force: true })
    },
    async size(account) {
      try {
        await fs.access(accountFile(opts.dir, account))
      } catch {
        return 0
      }
      return of(account).size()
    },
    async close() {
      for (const a of open.values()) a.close()
      open.clear()
    },
  }
}
