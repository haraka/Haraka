import type { AccountId, Cancellable } from 'haraka/core'
import { beaconMatches } from '../beacon.ts'
import type { ChangeBeacon } from '../changes.ts'
import type { MailboxSet, Notifier } from '../notifier.ts'

interface Subscriber {
  readonly set: MailboxSet
  readonly listener: (beacon: ChangeBeacon) => void
}

/**
 * Beacons within one process (single node, tests). Listeners run in a microtask, after `publish` resolved, so a
 * listener never runs inside the committing call.
 */
export function createInProcessNotifier(name = 'in-process'): Notifier {
  const byAccount = new Map<AccountId, Set<Subscriber>>()
  return {
    name,
    async publish(beacon) {
      for (const sub of byAccount.get(beacon.account) ?? []) {
        if (beaconMatches(sub.set, beacon)) queueMicrotask(() => sub.listener(beacon))
      }
    },
    subscribe(account: AccountId, set: MailboxSet, listener: (b: ChangeBeacon) => void, signal?: Cancellable) {
      const sub: Subscriber = { set, listener }
      const subs = byAccount.get(account) ?? new Set()
      byAccount.set(account, subs)
      subs.add(sub)
      const off = () => {
        subs.delete(sub)
        // a repeated call finds a newer set for the account, which is not its own
        if (!subs.size && byAccount.get(account) === subs) byAccount.delete(account)
        signal?.removeEventListener('abort', off)
      }
      if (signal?.aborted) off()
      else signal?.addEventListener('abort', off)
      return off
    },
    async close() {
      byAccount.clear()
    },
  }
}
