import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { USING } from '../support.ts'
import { READ, type Who, world } from './kit.ts'

const MAIL = [...USING, 'urn:ietf:params:jmap:filenode', 'urn:ietf:params:jmap:principals']

/** Alice's mailbox, shared (or not) with Bob. */
const shareMailbox = async (alice: Who, bob: Who, rights: Record<string, boolean> | null) => {
  const [list] = await alice.call([['Mailbox/get', { accountId: alice.acc, ids: null }, 'g']], MAIL)
  const inbox = list?.[1].list.find((m: { role: string }) => m.role === 'inbox').id
  const r = await alice.m(
    'Mailbox/set',
    { accountId: alice.acc, update: { [inbox]: { [`shareWith/${bob.pid}`]: rights } } },
    MAIL,
  )
  assert.ok(inbox in (r.updated ?? {}), JSON.stringify(r))
  return inbox as string
}

const mailboxes = async (bob: Who, account: string) => {
  const [r] = await bob.call([['Mailbox/get', { accountId: account, ids: null }, 'g']], MAIL)
  return r?.[0] === 'error' ? (r[1].type as string) : (r?.[1].list.length as number)
}

describe('what an account offers a user follows the shares of every kind', () => {
  it('lets a mailbox share reach a user whose first contact with the account was a files share', async () => {
    const { alice, bob } = await world()
    const dir = await alice.dir('d')
    await alice.share(dir, bob, READ)
    assert.equal(await mailboxes(bob, alice.acc), 'accountNotSupportedByMethod')
    assert.equal((await bob.node(dir, ['name'], alice.acc)).name, 'd')
    await shareMailbox(alice, bob, { mayReadItems: true })
    assert.equal(await mailboxes(bob, alice.acc), 1)
  })

  it('does the same in the other order', async () => {
    const { alice, bob } = await world()
    await shareMailbox(alice, bob, { mayReadItems: true })
    assert.equal(await mailboxes(bob, alice.acc), 1)
    const dir = await alice.dir('d')
    await alice.share(dir, bob, READ)
    assert.equal((await bob.node(dir, ['name'], alice.acc)).name, 'd')
    assert.equal(await mailboxes(bob, alice.acc), 1)
  })

  it('keeps the files after the mailbox share is revoked, and the mailbox after the files share is', async () => {
    const { alice, bob } = await world()
    const dir = await alice.dir('d')
    await alice.share(dir, bob, READ)
    assert.equal((await bob.node(dir, ['name'], alice.acc)).name, 'd')
    await shareMailbox(alice, bob, { mayReadItems: true })
    assert.equal(await mailboxes(bob, alice.acc), 1)
    await shareMailbox(alice, bob, null)
    assert.notEqual(await mailboxes(bob, alice.acc), 1)
    assert.equal((await bob.node(dir, ['name'], alice.acc)).name, 'd')
    await shareMailbox(alice, bob, { mayReadItems: true })
    await alice.set({ update: { [dir]: { [`shareWith/${bob.pid}`]: null } } })
    assert.equal(await mailboxes(bob, alice.acc), 1)
  })

  it('lets a subscription made through the mail share work after a files-first contact', async () => {
    const { alice, bob } = await world()
    const dir = await alice.dir('d')
    await alice.share(dir, bob, READ)
    await bob.node(dir, ['name'], alice.acc)
    const inbox = await shareMailbox(alice, bob, { mayReadItems: true })
    const r = await bob.m('Mailbox/set', { accountId: alice.acc, update: { [inbox]: { isSubscribed: false } } }, MAIL)
    assert.ok(inbox in (r.updated ?? {}), JSON.stringify(r))
  })

  it('does so while the user has a push channel open', async () => {
    const { alice, bob } = await world()
    const res = await bob.h.fetch('/jmap/eventsource?types=*&closeafter=no&ping=0', { token: bob.token })
    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    await reader.read()
    const dir = await alice.dir('d')
    await alice.share(dir, bob, READ)
    await bob.node(dir, ['name'], alice.acc)
    await shareMailbox(alice, bob, { mayReadItems: true })
    assert.equal(await mailboxes(bob, alice.acc), 1)
    await reader.cancel()
  })
})
