import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import type { SharingService } from 'haraka-suite/store'
import type { RawImap } from '../../../../conformance/clients/imap-raw.ts'
import { type SharingServer, startSharingServer } from './support/sharing.ts'

/** NOTIFY must follow an account shared with the user while NOTIFY SET reads the accounts it then follows. */
describe('imap NOTIFY: a share granted while NOTIFY SET reads the accounts', () => {
  let s: SharingServer
  let c: RawImap
  before(async () => {
    s = await startSharingServer()
    c = await s.connect('alice')
  })
  after(async () => {
    c.close()
    await s.close()
  })

  it('announces the shared mailbox', async () => {
    const bob = await s.sharing.openMail(await s.actor('bob'), 'bob' as AccountId)
    const box = await bob.createMailbox('Gap', {}, { protocol: 'imap', session: null })
    const sharing = s.sharing as { accounts: SharingService['accounts'] }
    const read = sharing.accounts
    sharing.accounts = async (...args) => {
      const out = await read.apply(s.sharing, args)
      sharing.accounts = read
      await bob.setAcl(box.id, { identifier: 'alice', rights: 'lr' })
      return out
    }
    try {
      const set = await c.run('NOTIFY SET (subtree "Other Users" (MailboxName))')
      assert.match(set.at(-1) as string, / OK /)
      assert.equal(sharing.accounts, read, 'NOTIFY SET read the accounts')
      const list = /^\* LIST \(.*\) "\/" "?Other Users\/bob\/Gap"?$/
      const seen: string[] = [...set]
      for (const end = Date.now() + 10_000; !seen.some((l) => list.test(l)) && Date.now() < end; ) {
        const line = await c.waitLine(end - Date.now())
        if (line === null) break
        seen.push(line)
      }
      assert.ok(
        seen.some((l) => list.test(l)),
        seen.join('\n'),
      )
    } finally {
      sharing.accounts = read
      await bob.close()
    }
  })
})
