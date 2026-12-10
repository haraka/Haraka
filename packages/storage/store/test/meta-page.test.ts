import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, BlobId, MailboxId } from '@haraka/core'
import { MemoryTables, StoreEngine, uidSet } from '@haraka/store'
import { buildFixtureIndex } from '../../../../conformance/store/fixture-index.ts'
import { message } from '../../../../conformance/store/kit.ts'

describe('StoreEngine.metaPage', () => {
  it('ends a page when small ranges spend the budget, and the next page skips ranges already read', () => {
    const tables = new MemoryTables()
    const e = new StoreEngine('a' as AccountId, tables)
    e.init([{ name: 'INBOX', specialUse: [] }])
    const inbox = (tables.mailboxByName('INBOX') as { id: MailboxId }).id
    e.append(
      inbox,
      Array.from({ length: 10 }, (_, n) => {
        const blob = `${n}`.padStart(64, '0') as BlobId
        return { blob, index: buildFixtureIndex(Buffer.from(message(n)), blob, 1), flags: [], internalDate: 1 }
      }),
    )
    const set = uidSet([1, 2, 5, 8])
    const first = e.metaPage(inbox, set, 0, 3, ['flags'])
    assert.deepEqual([first.items.map((m) => m.uid), first.last], [[1, 2, 5], 5])
    const second = e.metaPage(inbox, set, first.last as number, 3, ['flags'])
    assert.deepEqual([second.items.map((m) => m.uid), second.last], [[8], null])
  })
})
