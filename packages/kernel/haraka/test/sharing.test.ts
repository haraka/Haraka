import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { type DirectoryBackend, directoryServiceRef } from '@haraka/auth'
import type { AccountId, PrincipalId } from '@haraka/core'
import { type MailView, sharingServiceRef, storeServiceRef, uidSet } from '@haraka/store'
import { memoryDirectory } from '../../../services/deliver/test/support/directory.ts'
import { type Started, start } from './support.ts'

const memory = memoryDirectory({
  principals: [
    { name: 'alice', emails: ['alice@local.test'], account: 'acct-alice' as AccountId },
    { name: 'bob', emails: ['bob@local.test'], account: 'acct-bob' as AccountId },
  ],
})
const directory: DirectoryBackend = {
  ...memory,
  principalByAccount: async (account) =>
    memory.principal((account === 'acct-alice' ? 'alice' : account === 'acct-bob' ? 'bob' : 'none') as PrincipalId),
}
const ORIGIN = { protocol: 'imap', session: null } as const

describe('sharing composition: the store service provides sharingServiceRef (store-sqlite in store processes)', () => {
  let s: Started
  let dir: string
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-sharing-compose-'))
    s = await start(
      {
        services: ['store'],
        store: {
          main: { driver: 'sqlite', blob: 'memory', search: 'none' },
          sqlite: { dir: path.join(dir, 'accounts') },
          processes: { count: 2 },
          sharing: { membership_ttl: '1s' },
        },
      },
      { services: [{ ref: directoryServiceRef, impl: directory }] },
    )
  })
  after(async () => {
    await s?.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('shares a mailbox: the grantee lists the account, reads it, and keeps its own \\Seen', async () => {
    const store = s.server.services.get(storeServiceRef)
    for (const a of ['acct-alice', 'acct-bob']) await store.ensureAccount(a as AccountId)
    const sharing = s.server.services.get(sharingServiceRef)
    const alice = await sharing.actor('alice' as PrincipalId)
    const bob = await sharing.actor('bob' as PrincipalId)
    const own: MailView = await sharing.openMail(alice, 'acct-alice' as AccountId)
    const inbox = (await own.mailboxes()).find((m) => m.name === 'INBOX')?.id
    assert.ok(inbox)
    const w = own.blobWriter()
    await w.write(Buffer.from('Subject: hi\r\nMessage-ID: <a@x>\r\n\r\nbody\r\n'))
    await own.append(inbox, [{ blob: await w.commit(), flags: [], internalDate: Date.now() }], ORIGIN)
    await own.setAcl(inbox, { identifier: 'bob', rights: 'lrs' })
    const accounts = await sharing.accounts(bob)
    assert.deepEqual(
      accounts.map((a) => [a.account, a.namespace, a.subscribed]),
      [
        ['acct-bob', 'personal', true],
        ['acct-alice', 'other', true],
      ],
    )
    const theirs = await sharing.openMail(bob, 'acct-alice' as AccountId)
    await theirs.store(inbox, uidSet([1]), { op: 'add', flags: ['\\Seen'] }, null, ORIGIN)
    assert.equal((await theirs.status(inbox)).unseen, 0)
    assert.equal((await own.status(inbox)).unseen, 1)
    assert.ok(fs.existsSync(path.join(dir, 'sharing.sqlite')))
    await theirs.close()
    await own.close()
  })
})
