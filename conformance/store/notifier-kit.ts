import { randomUUID } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { AccountId, MailboxId } from 'haraka/core'
import type { ChangeBeacon, MailboxSet, Notifier } from 'haraka-suite/store'
import { bounded } from '@haraka/testing'

export interface NotifierUnderTest {
  /** may be the same notifier as `subscriber` (in-process) or another client of the same bus */
  readonly publisher: Notifier
  readonly subscriber: Notifier
  destroy(): Promise<void>
}

const account = (label: string) => `${label}-${randomUUID()}` as AccountId
const mailbox = (label: string) => label as MailboxId
const beacon = (acct: AccountId, mbox: string | null, modseq = 1n): ChangeBeacon => ({
  account: acct,
  mailbox: mbox as MailboxId | null,
  modseq,
  types: ['append'],
})
/** a resync beacon (types: []) carries no change; drivers may send it at any time */
const real = (b: ChangeBeacon) => b.types.length > 0

/**
 * Waits until everything published before it reached the subscriber and every subscription made before it is
 * active: it subscribes to a fresh account and publishes there until a beacon arrives. Correct for any bus that keeps
 * the order of one connection's frames.
 */
export async function settle({ publisher, subscriber }: NotifierUnderTest): Promise<void> {
  const acct = account('barrier')
  const controller = new AbortController()
  const arrived = new Promise<void>((resolve) =>
    subscriber.subscribe(acct, { type: 'account' }, (b) => real(b) && resolve(), controller.signal),
  )
  const send = () => void publisher.publish(beacon(acct, null))
  send()
  const timer = setInterval(send, 20)
  try {
    await bounded(arrived, 'a barrier beacon')
  } finally {
    clearInterval(timer)
    controller.abort()
  }
}

function recorder(n: Notifier, acct: AccountId, set: MailboxSet, signal?: AbortSignal) {
  const got: ChangeBeacon[] = []
  const off = n.subscribe(acct, set, (b) => real(b) && got.push(b), signal)
  return { got, off }
}

/** The tests every Notifier must pass unchanged. */
export function notifierConformance(name: string, create: () => Promise<NotifierUnderTest>): void {
  describe(`Notifier conformance: ${name}`, () => {
    let sut: NotifierUnderTest
    before(async () => {
      sut = await create()
    })
    after(() => sut.destroy())

    it('delivers a beacon to the subscribers whose mailbox set matches', async () => {
      const acct = account('match')
      const sub = sut.subscriber
      const sets = {
        selectedA: recorder(sub, acct, { type: 'selected', mailbox: mailbox('A') }),
        selectedB: recorder(sub, acct, { type: 'selected', mailbox: mailbox('B') }),
        mailboxes: recorder(sub, acct, { type: 'mailboxes', mailboxes: [mailbox('A'), mailbox('C')] }),
        subtree: recorder(sub, acct, { type: 'subtree', mailboxes: [mailbox('C')] }),
        inboxes: recorder(sub, acct, { type: 'inboxes' }),
        account: recorder(sub, acct, { type: 'account' }),
      }
      await settle(sut)
      await sut.publisher.publish(beacon(acct, 'A', 5n))
      await sut.publisher.publish(beacon(acct, null, 6n))
      await settle(sut)
      const modseqs = Object.fromEntries(Object.entries(sets).map(([k, r]) => [k, r.got.map((b) => b.modseq)]))
      assert.deepEqual(modseqs, {
        selectedA: [5n, 6n],
        selectedB: [6n],
        mailboxes: [5n, 6n],
        subtree: [6n],
        inboxes: [5n, 6n],
        account: [5n, 6n],
      })
    })

    it('never delivers beacons of another account', async () => {
      const mine = recorder(sut.subscriber, account('mine'), { type: 'account' })
      await settle(sut)
      await sut.publisher.publish(beacon(account('other'), null))
      await settle(sut)
      assert.deepEqual(mine.got, [])
    })

    it('keeps the beacon intact: a MODSEQ above 2^53, the mailbox and the change types', async () => {
      const acct = account('exact')
      const r = recorder(sut.subscriber, acct, { type: 'account' })
      await settle(sut)
      const sent: ChangeBeacon = {
        account: acct,
        mailbox: mailbox('Ünïcode/box'),
        modseq: 2n ** 63n - 1n,
        types: ['flags', 'expunge'],
      }
      await sut.publisher.publish(sent)
      await settle(sut)
      assert.deepEqual(r.got, [sent])
    })

    it('stops delivery on unsubscribe and on signal abort; an aborted signal never subscribes', async () => {
      const acct = account('stop')
      const set: MailboxSet = { type: 'account' }
      const kept = recorder(sut.subscriber, acct, set)
      const unsubscribed = recorder(sut.subscriber, acct, set)
      const controller = new AbortController()
      const aborted = recorder(sut.subscriber, acct, set, controller.signal)
      const never = recorder(sut.subscriber, acct, set, AbortSignal.abort())
      await settle(sut)
      await sut.publisher.publish(beacon(acct, null, 1n))
      await settle(sut)
      unsubscribed.off()
      unsubscribed.off()
      controller.abort()
      aborted.off()
      never.off()
      await sut.publisher.publish(beacon(acct, null, 2n))
      await settle(sut)
      assert.deepEqual(
        [kept, unsubscribed, aborted, never].map((r) => r.got.map((b) => b.modseq)),
        [[1n, 2n], [1n], [1n], []],
      )
    })

    it('delivers again after the last subscriber of an account left and a new one came', async () => {
      const acct = account('again')
      const first = recorder(sut.subscriber, acct, { type: 'account' })
      await settle(sut)
      first.off()
      const second = recorder(sut.subscriber, acct, { type: 'account' })
      await settle(sut)
      await sut.publisher.publish(beacon(acct, null, 9n))
      await settle(sut)
      assert.deepEqual(first.got, [])
      assert.deepEqual(
        second.got.map((b) => b.modseq),
        [9n],
      )
    })

    it('closes: publish still resolves, nothing is delivered', async () => {
      const acct = account('closed')
      const r = recorder(sut.subscriber, acct, { type: 'account' })
      await settle(sut)
      await sut.subscriber.close()
      await sut.publisher.close()
      await sut.publisher.publish(beacon(acct, null))
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.deepEqual(r.got, [])
    })
  })
}
