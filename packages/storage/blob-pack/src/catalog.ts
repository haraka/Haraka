import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { retryBusy } from '@haraka/core'

const BUSY_TIMEOUT_MS = 10_000
const SQLITE_BUSY = 5

export type SegmentState = 'active' | 'sealed' | 'dead'

export interface SegmentRow {
  readonly id: number
  readonly owner: string
  readonly state: SegmentState
  /** Every record before this offset is durable; rows point only below it. */
  readonly end: number
}

export interface Location {
  readonly segment: number
  readonly offset: number
  readonly length: number
}

export type BatchEntry =
  | { readonly kind: 'new'; readonly id: Buffer; readonly offset: number; readonly length: number }
  | {
      readonly kind: 'move'
      readonly id: Buffer
      readonly offset: number
      readonly from: { readonly segment: number; readonly offset: number }
    }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS segments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL,
  state TEXT NOT NULL,
  "end" INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS blobs (
  id BLOB PRIMARY KEY,
  segment INTEGER NOT NULL,
  "offset" INTEGER NOT NULL,
  length INTEGER NOT NULL,
  touched INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS blobs_segment ON blobs (segment, "offset");
`

/**
 * The blob index: id → (segment, offset, length) and each segment's durable end. Segment files are the truth: a row
 * is written only after its record is fsynced, so a lost commit (synchronous=NORMAL, power loss) is found again by
 * scanning the segment from `end`. Rows are inserted only in a transaction that sees their segment `active` with
 * the expected `end`, so a writer whose segment was sealed under it cannot add rows behind a compaction.
 */
const buf = (u: unknown) => {
  const a = u as Uint8Array
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength)
}

function prepare(db: DatabaseSync) {
  const p = (sql: string) => db.prepare(sql)
  return {
    lookup: p('SELECT segment, "offset", length FROM blobs WHERE id = ?'),
    touch: p('UPDATE blobs SET touched = ? WHERE id = ?'),
    insertBlob: p('INSERT OR IGNORE INTO blobs (id, segment, "offset", length, touched) VALUES (?, ?, ?, ?, ?)'),
    move: p('UPDATE blobs SET segment = ?, "offset" = ? WHERE id = ? AND segment = ? AND "offset" = ?'),
    repoint: p('UPDATE blobs SET segment = ?, "offset" = ? WHERE id = ?'),
    delete: p('DELETE FROM blobs WHERE id = ?'),
    deleteOld: p('DELETE FROM blobs WHERE id = ? AND touched < ?'),
    page: p('SELECT id FROM blobs WHERE id > ? ORDER BY id LIMIT ?'),
    oldPage: p('SELECT id, length FROM blobs WHERE id > ? AND touched < ? ORDER BY id LIMIT ?'),
    newSegment: p("INSERT INTO segments (owner, state) VALUES (?, 'active') RETURNING id"),
    adoptSegment: p("INSERT INTO segments (id, owner, state, \"end\") VALUES (?, 'adopted', 'sealed', ?)"),
    segment: p('SELECT id, owner, state, "end" FROM segments WHERE id = ?'),
    segments: p('SELECT id, owner, state, "end" FROM segments ORDER BY id'),
    advance: p('UPDATE segments SET "end" = ?, state = ? WHERE id = ? AND state = \'active\' AND "end" = ?'),
    seal: p("UPDATE segments SET state = 'sealed' WHERE id = ? AND state = 'active'"),
    recoverSeal: p('UPDATE segments SET state = \'sealed\', "end" = ? WHERE id = ?'),
    setState: p('UPDATE segments SET state = ? WHERE id = ?'),
    deleteSegment: p('DELETE FROM segments WHERE id = ?'),
    liveBytes: p('SELECT segment, SUM(length) AS live FROM blobs GROUP BY segment'),
    rowsIn: p('SELECT id, "offset", length FROM blobs WHERE segment = ? AND "offset" > ? ORDER BY "offset" LIMIT ?'),
    anyIn: p('SELECT 1 FROM blobs WHERE segment = ? LIMIT 1'),
  }
}

/**
 * The blob index: id → (segment, offset, length) and each segment's durable end. Segment files are the truth: a row
 * is written only after its record is fsynced, so a commit lost to power loss (synchronous=NORMAL) is found again by
 * scanning the segment from `end`. Rows are inserted only in a transaction that sees their segment `active` at the
 * expected `end`, so a writer whose segment was sealed under it cannot add rows behind a compaction.
 */
export class Catalog {
  readonly db: DatabaseSync
  readonly #s: ReturnType<typeof prepare>
  #busyTimeout = BUSY_TIMEOUT_MS
  #dataVersion: StatementSync
  #seenVersion: number

  /** `fsync: false`: `synchronous = OFF` (`PackBlobStoreOptions.fsync`). */
  constructor(file: string, opts: { readonly fsync?: boolean } = {}) {
    this.db = new DatabaseSync(file)
    // busy_timeout first: processes opening a new directory together race for the WAL switch and the schema.
    this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
    retryBusy(() => {
      this.db.exec(
        opts.fsync === false
          ? 'PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF'
          : 'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA checkpoint_fullfsync = ON',
      )
      this.db.exec(SCHEMA)
    })
    this.#s = prepare(this.db)
    this.#dataVersion = this.db.prepare('PRAGMA data_version')
    this.#seenVersion = this.#version()
  }

  #version(): number {
    return Number((this.#dataVersion.get() as { data_version: number }).data_version)
  }

  /**
   * True once after a commit by another connection of this catalog (SQLite's `data_version`): a process compacting
   * the directory retires a segment there, and every other process's cached read handle of it should close.
   */
  changed(): boolean {
    const version = this.#version()
    if (version === this.#seenVersion) return false
    this.#seenVersion = version
    return true
  }

  #setBusyTimeout(ms: number): void {
    if (this.#busyTimeout === ms) return
    this.db.exec(`PRAGMA busy_timeout = ${ms}`)
    this.#busyTimeout = ms
  }

  #tx<T>(fn: () => T): T {
    this.#setBusyTimeout(BUSY_TIMEOUT_MS)
    this.db.exec('BEGIN IMMEDIATE')
    return this.#commit(fn)
  }

  /** Runs `fn` in the transaction begun, then commits it; rolls it back if `fn` throws. */
  #commit<T>(fn: () => T): T {
    try {
      const r = fn()
      this.db.exec('COMMIT')
      return r
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  /** BEGIN IMMEDIATE without waiting: false while another connection holds the write lock. */
  #tryBegin(): boolean {
    this.#setBusyTimeout(0)
    try {
      this.db.exec('BEGIN IMMEDIATE')
      return true
    } catch (err) {
      if (((err as { errcode?: number }).errcode ?? 0) % 256 !== SQLITE_BUSY) throw err
      return false
    }
  }

  lookup(id: Buffer): Location | undefined {
    return this.#s.lookup.get(id) as Location | undefined
  }

  /**
   * Refreshes the age of a stored blob; false when there is none. It reads first: an UPDATE takes the catalog's write
   * lock even when no row matches, and every process storing a new blob would wait for it.
   */
  touch(id: Buffer, now: number): boolean {
    if (!this.#s.lookup.get(id)) return false
    this.#setBusyTimeout(BUSY_TIMEOUT_MS)
    return Number(this.#s.touch.run(now, id).changes) === 1
  }

  delete(id: Buffer): void {
    this.#setBusyTimeout(BUSY_TIMEOUT_MS)
    this.#s.delete.run(id)
  }

  page(after: Buffer, limit: number): Buffer[] {
    return this.#s.page.all(after, limit).map((r) => buf(r.id))
  }

  newSegment(owner: string): number {
    this.#setBusyTimeout(BUSY_TIMEOUT_MS)
    return Number((this.#s.newSegment.get(owner) as { id: number }).id)
  }

  segment(id: number): SegmentRow | undefined {
    return this.#s.segment.get(id) as SegmentRow | undefined
  }

  segments(): SegmentRow[] {
    return this.#s.segments.all() as unknown as SegmentRow[]
  }

  /** A writer gives up its active segment (close, or after a failed write): its rows stay below `end`. */
  seal(id: number): void {
    this.#setBusyTimeout(BUSY_TIMEOUT_MS)
    this.#s.seal.run(id)
  }

  /**
   * Indexes one fsynced batch written to `segment` at `[from, to)`. Null when the segment is no longer this writer's
   * (sealed by a recovery that judged the owner dead): nothing is indexed and the caller writes the batch elsewhere.
   * Otherwise one boolean per entry: a new blob was indexed (false: another writer indexed the same bytes first; its
   * age is refreshed), a move took effect (false: the row changed meanwhile).
   */
  commitBatch(
    segment: number,
    from: number,
    to: number,
    seal: boolean,
    entries: readonly BatchEntry[],
    now: number,
  ): boolean[] | null {
    return this.#tx(() => this.#batch(segment, from, to, seal, entries, now))
  }

  /**
   * `commitBatch` for a catalog several processes write: while another holds the write lock it waits on timers, so
   * the event loop keeps running. SQLite's busy handler would sleep on the loop (a millisecond and more per wait).
   */
  async commitBatchUnblocked(
    segment: number,
    from: number,
    to: number,
    seal: boolean,
    entries: readonly BatchEntry[],
    now: number,
  ): Promise<boolean[] | null> {
    for (let wait = 1; !this.#tryBegin(); wait = Math.min(wait * 2, 16)) await sleep(wait)
    return this.#commit(() => this.#batch(segment, from, to, seal, entries, now))
  }

  #batch(
    segment: number,
    from: number,
    to: number,
    seal: boolean,
    entries: readonly BatchEntry[],
    now: number,
  ): boolean[] | null {
    const s = this.#s
    if (Number(s.advance.run(to, seal ? 'sealed' : 'active', segment, from).changes) !== 1) return null
    return entries.map((e) => {
      if (e.kind === 'move')
        return Number(s.move.run(segment, e.offset, e.id, e.from.segment, e.from.offset).changes) === 1
      if (Number(s.insertBlob.run(e.id, segment, e.offset, e.length, now).changes) === 1) return true
      s.touch.run(now, e.id)
      return false
    })
  }

  /**
   * Indexes the records found in a segment without a live owner and seals it, if its row is still what the scan
   * started from: active at `expect.end`, or (`expect` null) absent, for a file whose row was lost.
   */
  recover(
    segment: number,
    expect: { readonly end: number } | null,
    end: number,
    found: readonly { readonly id: Buffer; readonly offset: number; readonly length: number }[],
    now: number,
  ): boolean {
    const s = this.#s
    return this.#tx(() => {
      const row = this.segment(segment)
      if (expect === null) {
        if (row) return false
        s.adoptSegment.run(segment, end)
      } else {
        if (row?.state !== 'active' || row.end !== expect.end) return false
        s.recoverSeal.run(end, segment)
      }
      for (const r of found) s.insertBlob.run(r.id, segment, r.offset, r.length, now)
      return true
    })
  }

  /** Sweep candidates: ids after `after` not touched since `cutoff`. */
  oldPage(after: Buffer, cutoff: number, limit: number): { id: Buffer; length: number }[] {
    return this.#s.oldPage.all(after, cutoff, limit).map((r) => ({ id: buf(r.id), length: Number(r.length) }))
  }

  /** Deletes each id still untouched since `cutoff`, in one transaction; returns how many went. */
  deleteOld(ids: readonly Buffer[], cutoff: number): boolean[] {
    const s = this.#s.deleteOld
    return this.#tx(() => ids.map((id) => Number(s.run(id, cutoff).changes) === 1))
  }

  liveBytes(): Map<number, number> {
    return new Map(this.#s.liveBytes.all().map((r) => [Number(r.segment), Number(r.live)]))
  }

  rowsIn(segment: number, after: number, limit: number): { id: Buffer; offset: number; length: number }[] {
    return this.#s.rowsIn
      .all(segment, after, limit)
      .map((r) => ({ id: buf(r.id), offset: Number(r.offset), length: Number(r.length) }))
  }

  /**
   * Marks an emptied segment dead so its file can go. synchronous=FULL makes this commit durable, and with it every
   * earlier one (the moves of its rows): a file must never be unlinked while a durable row could point into it.
   */
  retire(segment: number): boolean {
    this.db.exec('PRAGMA synchronous = FULL; PRAGMA fullfsync = ON')
    try {
      return this.#tx(() => {
        if (this.#s.anyIn.get(segment)) return false
        this.#s.setState.run('dead', segment)
        return true
      })
    } finally {
      this.db.exec('PRAGMA synchronous = NORMAL; PRAGMA fullfsync = OFF')
    }
  }

  forget(segment: number): void {
    this.#setBusyTimeout(BUSY_TIMEOUT_MS)
    this.#s.deleteSegment.run(segment)
  }

  /** Points a row at another intact copy of the same bytes (repair). */
  repoint(id: Buffer, to: { readonly segment: number; readonly offset: number }): void {
    this.#setBusyTimeout(BUSY_TIMEOUT_MS)
    this.#s.repoint.run(to.segment, to.offset, id)
  }

  hasRowsIn(segment: number): boolean {
    return this.#s.anyIn.get(segment) !== undefined
  }

  close(): void {
    this.db.close()
  }
}
