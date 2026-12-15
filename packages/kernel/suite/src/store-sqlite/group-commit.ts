import type { DatabaseSync } from 'node:sqlite'
import type { Cancellable } from 'haraka/core'
import { StoreError } from '#store'

export interface GroupCommitStats {
  commits: number
  calls: number
}

interface Waiter {
  readonly resolve: () => void
  readonly reject: (err: unknown) => void
}

interface Group {
  readonly waiters: Waiter[]
  joined: boolean
}

interface RoundEntry {
  /** COMMITs one group; false when the commit failed (its calls are already rejected, and `join` resolves at once). */
  readonly commit: () => boolean
  /** Makes that commit durable, off the loop. */
  readonly sync: () => Promise<void>
  readonly resolve: () => void
  readonly reject: (err: unknown) => void
}

/**
 * Rounds of commits and their syncs, shared by every account file of a driver. A round commits every group that is
 * ready, then syncs those files together; groups that become ready meanwhile wait for the next round. No COMMIT
 * runs while a sync is in flight: on APFS a write during an F_FULLFSYNC (of any file) stalls for milliseconds, and a
 * stalled loop stops reading requests.
 */
export class CommitRounds {
  #due: RoundEntry[] = []
  #flushing: Promise<void> | null = null
  #scheduled = false

  /** Runs `commit` in the next round; resolves once its `sync` is done. */
  join(commit: () => boolean, sync: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.#due.push({ commit, sync, resolve, reject })
      this.#schedule()
    })
  }

  #schedule(): void {
    if (this.#flushing || this.#scheduled) return
    this.#scheduled = true
    // One turn later, so the groups of every account that closed in this turn share the round.
    setImmediate(() => {
      this.#scheduled = false
      this.#round()
    })
  }

  #round(): void {
    const committed: RoundEntry[] = []
    for (const e of this.#due.splice(0)) {
      if (e.commit()) committed.push(e)
      // unsettled, its group would stay pending in `GroupCommit`, and every later read and `drain` would wait on it
      else e.resolve()
    }
    if (!committed.length) return
    this.#flushing = Promise.all(
      committed.map((e) =>
        e.sync().then(
          () => e.resolve(),
          (err: unknown) => e.reject(err),
        ),
      ),
    ).then(() => undefined)
    void this.#flushing.then(() => {
      this.#flushing = null
      if (this.#due.length) this.#schedule()
    })
  }
}

/**
 * One writer per account file with group commit (08 §6.2). The first call of a group opens a transaction; every
 * call that arrives before the group closes runs in it, each in its own savepoint (`Tables.atomic`). The group
 * closes with one COMMIT, and its calls resolve only once that commit is durable: nothing is sent before it (trial
 * build RESULTS §3.2). Reads join the group too, so a read never reports state that a failed commit then loses.
 *
 * Without `durable`, COMMIT's own fsync is the durability point. With it (see `createSqliteDriver`'s `fullfsync`),
 * a closed group waits for the next round, keeps taking calls until then, and resolves after `durable.sync`; so a
 * group spans every request that arrived during the previous sync. A failed sync poisons the instance: the commit
 * may be lost, so every later call fails until the file is reopened.
 */
export class GroupCommit {
  db: DatabaseSync
  readonly windowMs: number
  readonly stats: GroupCommitStats = { commits: 0, calls: 0 }
  readonly #durable: { readonly rounds: CommitRounds; readonly sync: () => Promise<void> } | undefined
  #group: Group | null = null
  #failed: StoreError | null = null
  readonly #pending = new Set<Promise<void>>()

  constructor(
    db: DatabaseSync,
    windowMs = 2,
    durable?: { readonly rounds: CommitRounds; readonly sync: () => Promise<void> },
  ) {
    this.db = db
    this.windowMs = windowMs
    this.#durable = durable
  }

  run<T>(fn: () => T, signal?: Cancellable): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (this.#failed) return Promise.reject(this.#failed)
    const group = this.#group ?? this.#open()
    this.stats.calls++
    let result: T
    try {
      result = fn()
    } catch (err) {
      return Promise.reject(err)
    }
    return new Promise<T>((resolve, reject) => {
      group.waiters.push({ resolve: () => resolve(result), reject })
    })
  }

  /**
   * Read-only call: runs directly when no write group is open or awaiting durability, avoiding BEGIN IMMEDIATE /
   * COMMIT and setImmediate latency. While a write group is open, joins it so reads never observe uncommitted writes;
   * while an earlier commit's sync is in flight, waits for it so reads never observe state that a failed sync loses.
   */
  read<T>(fn: () => T, signal?: Cancellable): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (this.#failed) return Promise.reject(this.#failed)
    if (this.#group) return this.run(fn, signal)
    if (this.#pending.size) return Promise.all(this.#pending).then(() => this.read(fn, signal))
    try {
      return Promise.resolve(fn())
    } catch (err) {
      return Promise.reject(err)
    }
  }

  /**
   * The group stays open while calls keep arriving, one loop turn at a time, for at most `windowMs`. Requests from a
   * store-process socket arrive a buffer per turn (8 KiB on macOS), so closing on the first turn would commit them
   * a few at a time.
   */
  #open(): Group {
    this.db.exec('BEGIN IMMEDIATE')
    const group: Group = { waiters: [], joined: false }
    this.#group = group
    const deadline = performance.now() + this.windowMs
    let seen = 0
    const tick = () => {
      if (group.waiters.length > seen && performance.now() < deadline) {
        seen = group.waiters.length
        setImmediate(tick)
      } else this.#close(group)
    }
    setImmediate(tick)
    return group
  }

  #close(group: Group): void {
    if (this.#group !== group || group.joined) return
    if (!this.#durable) {
      if (this.#commit(group)) for (const w of group.waiters) w.resolve()
      return
    }
    group.joined = true
    const done = this.#durable.rounds
      .join(() => this.#commit(group), this.#durable.sync)
      .then(
        () => {
          for (const w of group.waiters) w.resolve()
        },
        (cause: unknown) => {
          this.#failed = new StoreError('STORE_UNAVAILABLE', 'fsync failed; reopen the store', {
            cause,
            temporary: true,
          })
          for (const w of group.waiters) w.reject(this.#failed)
        },
      )
    this.#pending.add(done)
    void done.then(() => this.#pending.delete(done))
  }

  #commit(group: Group): boolean {
    if (this.#group === group) this.#group = null
    try {
      this.db.exec('COMMIT')
    } catch (cause) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      const err = new StoreError('STORE_UNAVAILABLE', 'commit failed', { cause, temporary: true })
      for (const w of group.waiters) w.reject(err)
      return false
    }
    this.stats.commits++
    return true
  }

  /** No group open and no commit awaiting its sync: the connection can close. */
  get idle(): boolean {
    return this.#group === null && this.#pending.size === 0
  }

  get failed(): boolean {
    return this.#failed !== null
  }

  /** Goes on over a new connection to the file, once `idle`; a failed sync's poison goes with the old connection. */
  reconnect(db: DatabaseSync): void {
    this.db = db
    this.#failed = null
  }

  /** Closes an open group now (tests; `drain` for close). */
  flush(): void {
    if (this.#group) this.#close(this.#group)
  }

  /** Commits the open group and waits until every commit is durable (close). */
  async drain(): Promise<void> {
    this.flush()
    await Promise.all(this.#pending)
  }
}
