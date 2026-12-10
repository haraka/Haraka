import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId } from '@haraka/core'
import { messageIndexer } from '@haraka/message-index'
import { createMemoryBlobStore, createMemoryDriver, ThreadAssigner, threadIdFor, uidSet } from '@haraka/store'
import { ALICE, boxId, collect, input, message, ORIGIN, service } from '../../../../conformance/store/kit.ts'

describe('thread assignment at append', () => {
  async function setup() {
    const svc = service({ driver: createMemoryDriver(), blobs: createMemoryBlobStore() }, { indexer: messageIndexer })
    const open = async (account: AccountId) => {
      await svc.ensureAccount(account)
      const store = await svc.open(account)
      const inbox = await boxId(store, 'INBOX')
      return {
        store,
        async add(text: string) {
          const r = await store.append(inbox, [await input(store, text)], ORIGIN)
          const [m] = await collect(store.fetchMeta(inbox, uidSet(r.uids), ['ids'], {}))
          return m?.threadId
        },
      }
    }
    return open
  }

  it('threads a reply chain by its References root', async () => {
    const alice = await (await setup())(ALICE)
    const root = await alice.add(message('root'))
    const reply = await alice.add(
      message('r1', { 'In-Reply-To': '<mroot@example.com>', References: '<mroot@example.com>' }),
    )
    const deeper = await alice.add(
      message('r2', { 'In-Reply-To': '<mr1@example.com>', References: '<mroot@example.com> <mr1@example.com>' }),
    )
    assert.ok(root)
    assert.equal(reply, root)
    assert.equal(deeper, root)
    assert.notEqual(await alice.add(message('other')), root)
  })

  it('threads a reply with only In-Reply-To to the root', async () => {
    const alice = await (await setup())(ALICE)
    const root = await alice.add(message('root'))
    assert.equal(await alice.add(message('r', { 'In-Reply-To': '<mroot@example.com>' })), root)
  })

  it('joins an In-Reply-To-only reply to a recently stored parent, and evicts the oldest ids', async () => {
    const alice = await (await setup())(ALICE)
    const root = await alice.add(message('root'))
    const child = await alice.add(message('c', { 'In-Reply-To': '<mroot@example.com>' }))
    const grandchild = await alice.add(message('g', { 'In-Reply-To': '<mc@example.com>' }))
    assert.equal(child, root)
    assert.equal(grandchild, root)
    const small = new ThreadAssigner(1)
    const keys = (id: string, parent: string | null = null) => ({
      messageId: id,
      inReplyTo: parent,
      references: [],
      baseSubject: '',
      isReply: false,
      date: 0,
    })
    const z = small.assign(ALICE, keys('<z@x>'))
    assert.equal(small.assign(ALICE, keys('<a@x>', '<z@x>')), z)
    small.assign(ALICE, keys('<b@x>'))
    assert.notEqual(small.assign(ALICE, keys('<c@x>', '<a@x>')), z)
  })

  it('keeps accounts apart and gives id-less messages their own thread', async () => {
    const open = await setup()
    const alice = await open(ALICE)
    const bob = await open('bob' as AccountId)
    const a = await alice.add(message('same'))
    const b = await bob.add(message('same'))
    assert.ok(a && b)
    assert.notEqual(a, b)
    const text = 'From: x@example.com\r\nSubject: no id\r\n\r\nbody\r\n'
    const first = await alice.add(text)
    const second = await alice.add(text)
    assert.ok(first && second)
    assert.notEqual(first, second)
    assert.equal(
      threadIdFor(ALICE, {
        messageId: null,
        inReplyTo: null,
        references: [],
        baseSubject: '',
        isReply: false,
        date: 0,
      }),
      null,
    )
  })
})
