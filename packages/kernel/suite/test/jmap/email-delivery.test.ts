import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { MailboxId } from 'haraka/core'
import { AccountView } from '../../src/jmap/view.ts'
import { ALICE, type Harness, harness, type Json, message, only } from './support.ts'

const A = ALICE.accountId

/** RFC 8621 §1.5: EmailDelivery wakes a phone, so only mail delivered to the account's Inbox moves it. */
describe('EmailDelivery state', () => {
  let h: Harness
  let view: AccountView
  const box: Record<string, MailboxId> = {}
  before(async () => {
    h = await harness()
    view = new AccountView(await h.account())
    await view.sync()
    for (const mb of await (await h.account()).mailboxes()) box[mb.name] = mb.id
  })
  after(() => h.close())

  /** The Email and EmailDelivery states before and after `change`. */
  async function across(change: () => Promise<unknown>) {
    await view.sync()
    const before = { ...view.states }
    await change()
    await view.sync()
    return { email: view.states.Email !== before.Email, delivery: view.states.EmailDelivery !== before.EmailDelivery }
  }

  async function newestId(): Promise<string> {
    const q = only(
      await h.call([
        ['Email/query', { accountId: A, sort: [{ property: 'receivedAt', isAscending: false }], limit: 1 }, 'q'],
      ]),
    )
    return (q.ids as string[])[0] as string
  }

  it('moves for a delivery to the Inbox', async () => {
    assert.deepEqual(await across(() => h.deliver(message({ subject: 'in' }))), { email: true, delivery: true })
  })

  it('stays for a delivery that is already read', async () => {
    assert.deepEqual(await across(() => h.deliver(message({ subject: 'read' }), { flags: ['\\Seen'] })), {
      email: true,
      delivery: false,
    })
  })

  it('stays for a delivery filed to another folder, Junk or Trash', async () => {
    for (const mailbox of ['Archive', 'Junk', 'Trash'])
      assert.deepEqual(await across(() => h.deliver(message({ subject: mailbox }), { mailbox })), {
        email: true,
        delivery: false,
      })
  })

  it('stays for flags, a draft save, a Sent copy, a move, a copy and an IMAP APPEND', async () => {
    await h.deliver(message({ subject: 'to be read' }))
    const id = await newestId()
    const set = (args: Json) => h.call([['Email/set', { accountId: A, ...args }, 's']])
    assert.deepEqual(await across(() => set({ update: { [id]: { 'keywords/$seen': true } } })), {
      email: true,
      delivery: false,
    })
    for (const [name, keywords] of [
      ['Drafts', { $draft: true }],
      ['Sent', { $seen: true }],
    ] as const) {
      const created = await across(async () => {
        const r = only(
          await set({
            create: {
              c: {
                mailboxIds: { [box[name] as string]: true },
                keywords,
                from: [{ email: 'alice@example.com' }],
                subject: name,
                bodyValues: { b: { value: 'hi' } },
                textBody: [{ partId: 'b', type: 'text/plain' }],
              },
            },
          }),
        )
        assert.ok(r.created?.c, JSON.stringify(r))
      })
      assert.deepEqual(created, { email: true, delivery: false }, name)
    }
    assert.deepEqual(await across(() => set({ update: { [id]: { mailboxIds: { [box.Archive as string]: true } } } })), {
      email: true,
      delivery: false,
    })
    assert.deepEqual(await across(() => set({ update: { [id]: { [`mailboxIds/${box.INBOX}`]: true } } })), {
      email: true,
      delivery: false,
    })
    const s = await h.account()
    assert.deepEqual(
      await across(async () => {
        const w = s.blobWriter()
        await w.write(new TextEncoder().encode(message({ subject: 'appended' }).replace(/\r?\n/g, '\r\n')))
        await s.append(box.INBOX as MailboxId, [{ blob: await w.commit(), flags: [], internalDate: Date.now() }], {
          protocol: 'imap',
          session: null,
        })
      }),
      { email: true, delivery: false },
    )
  })
})
