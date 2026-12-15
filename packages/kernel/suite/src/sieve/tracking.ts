import type { AccountId, Cancellable } from 'haraka/core'
import { type AccountStore, StoreError, type StoreService } from '#store'
import { SIEVE_METADATA_ROOT } from './storage.ts'

/** RFC 7352 duplicate tracking and RFC 5230 vacation response tracking, per account. */
export interface TrackingStore {
  /** The id was recorded and has not expired. */
  seen(account: AccountId, id: string, signal?: Cancellable): Promise<boolean>
  /** Records ids; `refresh: false` keeps an unexpired entry's original expiry (RFC 7352 §3.3). */
  record(
    account: AccountId,
    marks: readonly { readonly id: string; readonly expiresAt: number; readonly refresh: boolean }[],
    signal?: Cancellable,
  ): Promise<void>
}

export interface TrackingOptions {
  /** Entries kept per account; the soonest to expire go first. Default 10 000. */
  readonly maxEntries?: number
  readonly now?: () => number
}

/** Beside the scripts, never under them: loading the scripts reads their whole subtree. */
const ENTRY = `${SIEVE_METADATA_ROOT}-tracking`

/**
 * One metadata entry per account holding `id → expiry`; expired ids are dropped on each write. Writes for one account
 * are serialised in this process; across processes a lost update can at worst repeat one response.
 */
export function metadataTrackingStore(store: StoreService, opts: TrackingOptions = {}): TrackingStore {
  const max = opts.maxEntries ?? 10_000
  const now = opts.now ?? Date.now
  const queues = new Map<AccountId, Promise<unknown>>()

  async function open(account: AccountId, signal?: Cancellable): Promise<AccountStore> {
    try {
      return await store.open(account, signal)
    } catch (err) {
      if (!(err instanceof StoreError && err.code === 'STORE_NO_MAILBOX')) throw err
      await store.ensureAccount(account, signal)
      return store.open(account, signal)
    }
  }

  async function load(s: AccountStore, signal?: Cancellable): Promise<Map<string, number>> {
    const [e] = await s.getMetadata(null, [ENTRY], { depth: 0 }, signal)
    if (!e?.value) return new Map()
    return new Map(Object.entries(JSON.parse(new TextDecoder().decode(e.value)) as Record<string, number>))
  }

  return {
    async seen(account, id, signal) {
      const s = await open(account, signal)
      try {
        return ((await load(s, signal)).get(id) ?? 0) > now()
      } finally {
        await s.close()
      }
    },

    record(account, marks, signal) {
      const work = async () => {
        if (!marks.length) return
        const s = await open(account, signal)
        try {
          const t = now()
          const map = await load(s, signal)
          for (const [id, exp] of map) if (exp <= t) map.delete(id)
          for (const m of marks) {
            const current = map.get(m.id)
            if (current === undefined || m.refresh) map.set(m.id, m.expiresAt)
          }
          const kept = [...map].toSorted((a, b) => b[1] - a[1]).slice(0, max)
          const value = new TextEncoder().encode(JSON.stringify(Object.fromEntries(kept)))
          await s.setMetadata(null, [{ name: ENTRY, value }], signal)
        } finally {
          await s.close()
        }
      }
      const prev = queues.get(account) ?? Promise.resolve()
      const next = prev.then(work, work)
      const settled = next.catch(() => undefined)
      queues.set(account, settled)
      void settled.then(() => {
        if (queues.get(account) === settled) queues.delete(account)
      })
      return next
    },
  }
}
