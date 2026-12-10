import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId } from '@haraka/core'
import { type Actor, checkSubmission, ownsAddress, primaryAddress, submissionRight } from '@haraka/store'
import { CAST } from '../../../../conformance/sharing/principals.ts'
import { memorySharingHarness, openWorld, type World } from '../../../../conformance/sharing/world.ts'

const BOB = CAST.bob.emails

describe('submission rights', () => {
  let w: World
  let bob: Actor
  before(async () => {
    w = await openWorld(memorySharingHarness)
    bob = await w.actor('bob')
    await w.sharing.setAccountShare(await w.actor('alice'), 'alice' as AccountId, {
      grantee: CAST.bob.id,
      rights: {},
      send: 'on-behalf',
    })
    await w.sharing.setAccountShare(await w.actor('ops'), 'support' as AccountId, {
      grantee: CAST.bob.id,
      rights: {},
      send: 'as',
    })
  })
  after(() => w.close())

  it('ownsAddress matches exact addresses in any case and *@domain entries', () => {
    assert.equal(ownsAddress(['Bob@T1.example'], 'bob@t1.EXAMPLE'), true)
    assert.equal(ownsAddress(['*@t1.example'], 'anything@t1.example'), true)
    assert.equal(ownsAddress(['*@t1.example'], 'bob@t2.example'), false)
    assert.equal(ownsAddress([], 'bob@t1.example'), false)
  })

  it('primaryAddress is the first address that is not a domain entry', () => {
    assert.equal(primaryAddress(['*@t1.example', 'bob@t1.example']), 'bob@t1.example')
    assert.equal(primaryAddress(['*@t1.example']), null)
  })

  it('submissionRight: own addresses, aliases the directory resolves, then the send rights', async () => {
    const right = (address: string, emails = BOB, actor = bob) => submissionRight(w.sharing, actor, emails, address)
    assert.deepEqual(await right('BOB@t1.example'), { mode: 'own', account: 'bob' })
    assert.deepEqual(await right('bob', []), { mode: 'own', account: 'bob' })
    assert.deepEqual(await right('support@t1.example'), { mode: 'as', account: 'support' })
    assert.deepEqual(await right('alice@t1.example'), { mode: 'on-behalf', account: 'alice' })
    assert.equal(await right('carol@t1.example'), null)
    // a principal without an account owns nothing to send from
    assert.equal(await right('ops@t1.example', ['ops@t1.example'], await w.actor('ops')), null)
  })

  it('checkSubmission refuses a missing From and any From without a right', async () => {
    const check = (from: string[]) => checkSubmission(w.sharing, bob, BOB, { mailFrom: null, from, sender: null })
    assert.deepEqual(await check([]), { ok: false, field: 'from', address: '' })
    assert.deepEqual(await check(['bob@t1.example', 'carol@t1.example']), {
      ok: false,
      field: 'from',
      address: 'carol@t1.example',
    })
    assert.deepEqual(await check(['support@t1.example']), {
      ok: true,
      rights: [{ mode: 'as', account: 'support' }],
      addSender: null,
    })
  })

  it('checkSubmission: on behalf needs the actor as Sender, and adds it when absent', async () => {
    const check = (sender: string | null, emails = BOB) =>
      checkSubmission(w.sharing, bob, emails, { mailFrom: null, from: ['alice@t1.example'], sender })
    assert.deepEqual(await check(null), {
      ok: true,
      rights: [{ mode: 'on-behalf', account: 'alice' }],
      addSender: 'bob@t1.example',
    })
    assert.deepEqual(await check('bob@t1.example'), {
      ok: true,
      rights: [{ mode: 'on-behalf', account: 'alice' }],
      addSender: null,
    })
    assert.deepEqual(await check('support@t1.example'), { ok: false, field: 'sender', address: 'support@t1.example' })
    assert.deepEqual(await check(null, ['*@t3.example']), { ok: false, field: 'sender', address: '' })
  })

  it('checkSubmission: a Sender needs a right of its own', async () => {
    const check = (sender: string) =>
      checkSubmission(w.sharing, bob, BOB, { mailFrom: null, from: ['bob@t1.example'], sender })
    assert.equal((await check('support@t1.example')).ok, true)
    assert.deepEqual(await check('carol@t1.example'), { ok: false, field: 'sender', address: 'carol@t1.example' })
  })

  it('checkSubmission: MAIL FROM is a From address, has a right, or is the null path', async () => {
    const check = (mailFrom: string) =>
      checkSubmission(w.sharing, bob, BOB, { mailFrom, from: ['support@t1.example'], sender: null })
    assert.equal((await check('SUPPORT@t1.example')).ok, true)
    assert.equal((await check('bob@t1.example')).ok, true)
    assert.equal((await check('')).ok, true)
    assert.deepEqual(await check('carol@t1.example'), { ok: false, field: 'mail-from', address: 'carol@t1.example' })
  })
})
