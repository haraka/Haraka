import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId, PrincipalId } from '@haraka/core'
import { StoreError } from '@haraka/store'
import { type MailServer, startMailServer } from './sharing-mail.ts'

const ORIGIN = { protocol: 'imap', session: null } as const
const overQuota = (err: unknown) => err instanceof StoreError && err.code === 'STORE_OVER_QUOTA'

/** The directory quota holds for every write path of the composed store, not only SMTP delivery. */
describe('account quota in the composed store', () => {
  let s: MailServer
  before(async () => {
    s = await startMailServer()
    await s.sharing.setAccountShare(await s.actor('full'), 'full' as AccountId, {
      grantee: 'bob' as PrincipalId,
      rights: { mailbox: 'lrswipkte' },
      send: null,
    })
  })
  after(() => s.close())

  const appendTo = async (who: 'full' | 'bob') => {
    const view = await s.sharing.openMail(await s.actor(who), 'full' as AccountId)
    try {
      const inbox = (await view.mailboxes()).find((m) => m.name === 'INBOX')
      const writer = view.blobWriter()
      await writer.write(Buffer.from(`Subject: ${who}\r\n\r\nbody\r\n`))
      const blob = await writer.commit()
      return await view.append(inbox?.id as never, [{ blob, flags: [], internalDate: Date.now() }], ORIGIN)
    } finally {
      await view.close()
    }
  }

  it('refuses an append over the owner quota, by the owner (IMAP APPEND, JMAP import) and by a sharee', async () => {
    await assert.rejects(appendTo('full'), overQuota)
    await assert.rejects(appendTo('bob'), overQuota)
    assert.deepEqual(await s.messages('full', 'INBOX', 0), [])
  })
})
