import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId } from '@haraka/core'
import { GroupwareError } from '@haraka/groupware'
import { StoreError } from '@haraka/store'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSqliteShareIndex } from '@haraka/store-sqlite'
import { shareIndexTests } from '../../../../conformance/sharing/index-kit.ts'
import { sharingRowsTests } from '../../../../conformance/sharing/rows-kit.ts'
import { sharingTests } from '../../../../conformance/sharing/invariants-kit.ts'
import { matrixTests } from '../../../../conformance/sharing/matrix-kit.ts'
import { openWorld, sqliteSharingHarness } from '../../../../conformance/sharing/world.ts'

shareIndexTests('sqlite', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-s1-index-'))
  const index = createSqliteShareIndex(path.join(dir, 'sharing.sqlite'))
  return {
    index,
    async destroy() {
      await index.close()
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
})

sharingTests(sqliteSharingHarness)
matrixTests(sqliteSharingHarness)

sharingRowsTests('sqlite', async () => {
  const parts = await sqliteSharingHarness.open()
  // groupware lives in the mail account's file
  await parts.driver.createAccount('alice' as never, { mailboxes: [{ name: 'INBOX', specialUse: [] }] })
  return { groupware: parts.groupware, destroy: () => parts.destroy() }
})

describe('sqlite: accounts that do not exist yet', () => {
  it("the owner's first open creates its account; a sharee's never does", async () => {
    const w = await openWorld(sqliteSharingHarness)
    try {
      const frank = await w.actor('frank')
      const gw = await w.sharing.openGroupware(frank, 'frank' as AccountId)
      assert.ok((await gw.collections('calendar')).length > 0)
      await (await w.sharing.openMail(await w.actor('gina'), 'gina' as AccountId)).close()
      const bob = await w.actor('bob')
      await assert.rejects(w.sharing.openMail(bob, 'nobody' as AccountId), code('STORE_NO_MAILBOX'))
      await w.parts.driver.deleteAccount('gina' as AccountId)
      await assert.rejects(w.sharing.openMail(bob, 'gina' as AccountId), code('STORE_NO_MAILBOX'))
      await assert.rejects(w.sharing.openGroupware(bob, 'gina' as AccountId), code('GW_NO_COLLECTION'))
      const accounts: string[] = []
      for await (const page of w.parts.driver.accounts()) accounts.push(...page)
      assert.ok(accounts.includes('frank') && !accounts.includes('gina'))
    } finally {
      await w.close()
    }
  })
})

const code = (c: string) => (err: unknown) =>
  (err instanceof StoreError || err instanceof GroupwareError) && err.code === c
