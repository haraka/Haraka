import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId, MailboxId, PrincipalId } from '@haraka/core'
import { uidSet } from '@haraka/store'
import { waitFor } from '@haraka/testing'
import { type MailServer, startMailServer } from './sharing-mail.ts'

const ORIGIN = { protocol: 'imap', session: null } as const

/** Sieve fileinto into another account's mailbox needs `p`; otherwise the message is kept. */
describe('Sieve fileinto into shared mailboxes', () => {
  let s: MailServer
  let n = 0
  before(async () => {
    s = await startMailServer()
    const alice = await s.own('alice')
    for (const [name, rights] of [
      ['Projects', 'p'],
      ['Read', 'lr'],
    ] as const) {
      const box = await alice.createMailbox(name, {}, ORIGIN)
      await alice.setAcl(box.id, { identifier: 'bob' as PrincipalId, rights })
    }
    await alice.close()
    await s.sharing.setAccountShare(await s.actor('support'), 'support' as AccountId, {
      grantee: 'team' as PrincipalId,
      rights: { mailbox: 'lrsp' },
      send: null,
    })
    await s.sharing.setAccountShare(await s.actor('support'), 'support' as AccountId, {
      grantee: 'carol' as PrincipalId,
      rights: { mailbox: 'lrs' },
      send: null,
    })
  })
  after(() => s.close())

  /** Runs `test` as bob's script on one message to bob; resolves with the message's subject. */
  async function deliver(script: string, to = 'bob@t1.example'): Promise<string> {
    await s.sieve('bob', `require ["fileinto", "mailbox", "imap4flags"];\n${script}`)
    const subject = `case ${++n}`
    const reply = await s.send({
      listener: 'mx',
      mailFrom: 'x@far.test',
      to,
      headers: `From: x@far.test\r\nSubject: ${subject}\r\n`,
    })
    assert.match(reply, /^250 /)
    return subject
  }
  const has = async (who: Parameters<MailServer['messages']>[0], box: string, subject: string) =>
    (await s.messages(who, box, 0)).some((m) => m.includes(`Subject: ${subject}\r\n`))
  /** Waits until bob's INBOX or `who`'s `box` holds the message; says which. */
  function landed(subject: string, who: Parameters<MailServer['messages']>[0], box: string) {
    return waitFor(
      async () => ((await has(who, box, subject)) && 'filed') || ((await has('bob', 'INBOX', subject)) && 'kept'),
      `${subject} filed or kept`,
      { intervalMs: 20 },
    )
  }

  it("files into another user's mailbox with p, without its flags", async () => {
    const subject = await deliver('fileinto :flags "\\\\Flagged" "Other Users/alice/Projects";')
    assert.equal(await landed(subject, 'alice', 'Projects'), 'filed')
    assert.equal(await has('bob', 'INBOX', subject), false)
    const alice = await s.own('alice')
    const box = (await alice.mailboxes()).find((m) => m.name === 'Projects')?.id as MailboxId
    for await (const page of alice.fetchMeta(box, uidSet([1]), ['flags'], {}))
      for (const m of page) assert.deepEqual(m.flags, [])
    await alice.close()
  })

  it('keeps the message when p is missing, the owner or mailbox is unknown, or the namespace is wrong', async () => {
    for (const target of [
      'Other Users/alice/Read',
      'Other Users/alice/INBOX',
      'Other Users/alice/Missing',
      'Other Users/nobody/INBOX',
      'Other Users/support/INBOX',
      'Shared Folders/alice/Projects',
      'Other Users/alice',
    ]) {
      const subject = await deliver(`fileinto "${target}";`)
      assert.equal(await landed(subject, 'alice', 'Projects'), 'kept', target)
    }
    assert.match(s.started.log.text(), /fileinto Other Users\/alice\/Read: not permitted, kept/)
  })

  it('never creates a mailbox in another account, nor a personal one under the prefix', async () => {
    const subject = await deliver('fileinto :create "Other Users/alice/New";')
    assert.equal(await landed(subject, 'alice', 'New'), 'kept')
    const alice = await s.own('alice')
    const bob = await s.own('bob')
    assert.equal(
      (await alice.mailboxes()).some((m) => m.name === 'New'),
      false,
    )
    assert.equal(
      (await bob.mailboxes()).some((m) => m.name.startsWith('Other Users')),
      false,
    )
    await Promise.all([alice.close(), bob.close()])
  })

  it("keeps the message when the other account is over quota (its owner's)", async () => {
    const full = await s.own('full')
    const box = await full.createMailbox('Drop', {}, ORIGIN)
    await full.setAcl(box.id, { identifier: 'bob' as PrincipalId, rights: 'p' })
    await full.close()
    const subject = await deliver('fileinto "Other Users/full/Drop";')
    assert.equal(await landed(subject, 'full', 'Drop'), 'kept')
    assert.match(s.started.log.text(), /fileinto Other Users\/full\/Drop failed/)
  })

  it("files into a shared account's INBOX through a group's template", async () => {
    const subject = await deliver('fileinto "Shared Folders/support/inbox";')
    assert.equal(await landed(subject, 'support', 'INBOX'), 'filed')
  })

  it('mailboxexists is true where the script owner may post', async () => {
    const subject = await deliver(
      'if mailboxexists "Other Users/alice/Projects" { if not mailboxexists "Other Users/alice/Read" { fileinto "Other Users/alice/Projects"; } }',
    )
    assert.equal(await landed(subject, 'alice', 'Projects'), 'filed')
    const own = await deliver('if mailboxexists "INBOX" { fileinto "Other Users/alice/Projects"; }')
    assert.equal(await landed(own, 'alice', 'Projects'), 'filed')
  })

  it('a revoked p keeps the next message', async () => {
    const alice = await s.own('alice')
    const box = (await alice.mailboxes()).find((m) => m.name === 'Projects')?.id as MailboxId
    await alice.setAcl(box, { identifier: 'bob' as PrincipalId, rights: null })
    try {
      const subject = await deliver('fileinto "Other Users/alice/Projects";')
      assert.equal(await landed(subject, 'alice', 'Projects'), 'kept')
    } finally {
      await alice.setAcl(box, { identifier: 'bob' as PrincipalId, rights: 'p' })
      await alice.close()
    }
  })

  it('mail to a shared account lands in its INBOX with one \\Seen for the team (shared mode)', async () => {
    await s.sieve('bob', 'keep;')
    const subject = `support ${++n}`
    assert.match(
      await s.send({
        listener: 'mx',
        mailFrom: 'x@far.test',
        to: 'support@t1.example',
        headers: `Subject: ${subject}\r\n`,
      }),
      /^250 /,
    )
    await waitFor(() => has('support', 'INBOX', subject), `${subject} in the INBOX of support`)
    const bob = await s.sharing.openMail(await s.actor('bob'), 'support' as AccountId)
    const carol = await s.sharing.openMail(await s.actor('carol'), 'support' as AccountId)
    const inbox = (await bob.mailboxes()).find((m) => m.name === 'INBOX')?.id as MailboxId
    const before = (await carol.status(inbox)).unseen
    assert.ok(before >= 1)
    const uid = (await bob.status(inbox)).uidNext - 1
    await bob.store(inbox, uidSet([uid]), { op: 'add', flags: ['\\Seen'] }, null, ORIGIN)
    assert.equal((await carol.status(inbox)).unseen, before - 1)
    await Promise.all([bob.close(), carol.close()])
  })
})
