import type { AccountId, Cancellable, MailboxId, MessageId, Modseq, Uid } from 'haraka/core'
import type { IndexedText } from '@haraka/message-index'
import type { Change } from './changes.ts'
import type { AccountDriver, MailStoreDriver } from './driver.ts'
import { StoreError } from './errors.ts'
import type { IndexBatch, Placement, SearchIndex } from './search.ts'
import { pages, uidSet } from './uidset.ts'

export interface SearchIndexerOptions {
  readonly driver: MailStoreDriver
  readonly index: SearchIndex
  /** Change-log entries read per batch (a larger commit comes whole). */
  readonly batchSize?: number
  /** A failed catch-up; the next kick retries from the watermark. */
  readonly onError?: (account: AccountId, err: unknown) => void
}

/** Keeps each account's SearchIndex up with its change log, after commit and off the protocol path. */
export interface SearchIndexer {
  /** Schedules a catch-up; one runs per account at a time, and a kick during a run makes it go round again. */
  kick(account: AccountId): void
  /** Brings the index up to the account's change log as of the call. */
  catchUp(account: AccountId, signal?: Cancellable): Promise<Modseq>
  /** Resolves when no catch-up is running or scheduled. */
  idle(): Promise<void>
  close(): Promise<void>
}

/** The text and EMAILID of each placed message that still exists (one expunged meanwhile is removed later in the log). */
async function read(
  d: AccountDriver,
  places: readonly { readonly mailbox: MailboxId; readonly uid: Uid }[],
  signal?: Cancellable,
): Promise<{ docs: IndexBatch['docs']; adds: Placement[] }> {
  const byBox = new Map<MailboxId, Uid[]>()
  for (const p of places) {
    const uids = byBox.get(p.mailbox)
    if (uids) uids.push(p.uid)
    else byBox.set(p.mailbox, [p.uid])
  }
  const docs: { id: MessageId; text: IndexedText }[] = []
  const adds: Placement[] = []
  for (const [mailbox, uids] of byBox) {
    try {
      for await (const page of d.meta(mailbox, uidSet(uids), ['ids', 'index'], signal))
        for (const m of page) {
          const id = m.emailId as MessageId
          docs.push({ id, text: (m.index as { text: IndexedText }).text })
          adds.push({ op: 'add', mailbox, uid: m.uid, id })
        }
    } catch (err) {
      // deleted since: its mailbox-delete comes later in the log
      if (!(err instanceof StoreError && err.code === 'STORE_NO_MAILBOX')) throw err
    }
  }
  return { docs, adds }
}

function placementsOf(changes: readonly Change[]): Placement[] {
  const out: Placement[] = []
  for (const c of changes) {
    switch (c.type) {
      case 'append':
        out.push({ op: 'add', mailbox: c.mailbox, uid: c.uid, id: c.emailId })
        break
      case 'expunge':
        out.push({ op: 'remove', mailbox: c.mailbox, uids: c.uids })
        break
      case 'mailbox-delete':
        out.push({ op: 'drop', mailbox: c.mailbox })
    }
  }
  return out
}

/** Every message as it is now, after a reset: used when the change log no longer reaches the watermark. */
async function rebuild(index: SearchIndex, d: AccountDriver, signal?: Cancellable): Promise<Modseq> {
  await index.reset(d.account, signal)
  // changes after `through` are applied again from the log: adds and removes are idempotent
  const through = await d.highestModseq(signal)
  const since = 0n
  for (const mb of await d.mailboxes(signal)) {
    const uids = await d.uids(mb.id, signal)
    for (let i = 0; i < uids.length; i += 500) {
      const { docs, adds } = await read(
        d,
        [...uids.subarray(i, i + 500)].map((uid) => ({ mailbox: mb.id, uid })),
        signal,
      )
      const at = await index.apply(d.account, { since, through: since, docs, placements: adds }, signal)
      // another indexer moved the watermark: it owns the account's index now
      if (at !== since) return at
    }
  }
  return index.apply(d.account, { since, through, docs: [], placements: [] }, signal)
}

export function createSearchIndexer(opts: SearchIndexerOptions): SearchIndexer {
  const { driver, index } = opts
  const batchSize = opts.batchSize ?? 500
  const running = new Map<AccountId, Promise<void>>()
  const again = new Set<AccountId>()
  const stop = new AbortController()

  async function step(d: AccountDriver, signal?: Cancellable): Promise<{ at: Modseq; done: boolean }> {
    const since = await index.watermark(d.account, signal)
    const r = await d.changesSince(since, batchSize, signal)
    if (r.status === 'expired') return { at: await rebuild(index, d, signal), done: true }
    if (!r.changes.length) return { at: since, done: true }
    // a commit larger than `batchSize` comes whole: its leading batches keep the watermark, so one re-applied after a
    // failure is harmless (adds and removes are idempotent), and only the last moves it
    const batches = pages(placementsOf(r.changes), batchSize)
    const last = batches.pop() ?? []
    for (const placements of batches) {
      const at = await apply(d, since, since, placements, signal)
      // another indexer moved the watermark: continue from where it got to
      if (at !== since) return { at, done: false }
    }
    // a page ends on a whole MODSEQ and `highest` is its last one (ChangesResult), so `through` splits no commit
    return { at: await apply(d, since, r.highest, last, signal), done: !r.more }
  }

  async function apply(
    d: AccountDriver,
    since: Modseq,
    through: Modseq,
    placements: Placement[],
    signal?: Cancellable,
  ): Promise<Modseq> {
    const { docs } = await read(
      d,
      placements.filter((p) => p.op === 'add'),
      signal,
    )
    return index.apply(d.account, { since, through, docs, placements }, signal)
  }

  async function catchUp(account: AccountId, signal?: Cancellable): Promise<Modseq> {
    const d = await driver.open(account, signal)
    try {
      for (;;) {
        const { at, done } = await step(d, signal)
        if (done) return at
      }
    } finally {
      await d.close()
    }
  }

  function kick(account: AccountId): void {
    if (stop.signal.aborted) return
    if (running.has(account)) {
      again.add(account)
      return
    }
    const run = (async () => {
      do {
        again.delete(account)
        await catchUp(account, stop.signal).catch((err) => {
          if (!stop.signal.aborted) opts.onError?.(account, err)
        })
      } while (again.has(account) && !stop.signal.aborted)
      running.delete(account)
    })()
    running.set(account, run)
  }

  async function idle(): Promise<void> {
    while (running.size) await Promise.all(running.values())
  }

  return {
    kick,
    catchUp,
    idle,
    async close() {
      stop.abort()
      await idle()
    },
  }
}
