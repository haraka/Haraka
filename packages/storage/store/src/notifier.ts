import type { AccountId, Cancellable, MailboxId } from '@haraka/core'
import type { ChangeBeacon } from './changes.ts'

/**
 * Which mailboxes a subscriber cares about. Covers IDLE (`selected`) and RFC 5465 NOTIFY mailbox sets, so NOTIFY
 * needs no notifier redesign later (08 §2).
 */
export type MailboxSet =
  | { readonly type: 'selected'; readonly mailbox: MailboxId }
  | { readonly type: 'inboxes' }
  | { readonly type: 'personal' }
  | { readonly type: 'subscribed' }
  | { readonly type: 'subtree'; readonly mailboxes: readonly MailboxId[] }
  | { readonly type: 'mailboxes'; readonly mailboxes: readonly MailboxId[] }
  /** Account-wide: JMAP push, delivery, the mailbox list itself. */
  | { readonly type: 'account' }

/**
 * Beacons only: "account X changed up to MODSEQ m". Subscribers pull details with `changesSince` (08 §6.4).
 * Drivers: in-process, local IPC, Redis; Postgres LISTEN/NOTIFY possible. Delivery is at-least-once and may coalesce.
 * A remote notifier that may have missed beacons (first subscription, reconnect) sends `resyncBeacon(account)`.
 */
export interface Notifier {
  readonly name: string
  publish(beacon: ChangeBeacon): Promise<void>
  /** Unsubscribes when `signal` aborts or the returned function is called. */
  subscribe(
    account: AccountId,
    set: MailboxSet,
    listener: (beacon: ChangeBeacon) => void,
    signal?: Cancellable,
  ): () => void
  close(): Promise<void>
}
