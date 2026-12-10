import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { type AccountId, type MailboxId, type MessageId, type Modseq, retryBusy, type Uid } from '@haraka/core'
import {
  foldText,
  type IndexBatch,
  type Located,
  SEARCH_COLUMNS,
  type SearchColumn,
  searchDocument,
  type TextQuery,
  type TextTerm,
  termColumns,
} from '@haraka/store'

export const SCHEMA_VERSION = 1

/** FTS5 column names; `from` and `to` are SQL keywords. */
const COLUMN: Readonly<Record<SearchColumn, string>> = {
  subject: 'subject',
  from: 'from_',
  to: 'to_',
  cc: 'cc',
  bcc: 'bcc',
  headers: 'headers',
  body: 'body',
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS doc (rowid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, has_text INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS place (
    mailbox TEXT NOT NULL, uid INTEGER NOT NULL, doc INTEGER NOT NULL, PRIMARY KEY (mailbox, uid)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS place_doc ON place (doc);
  CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
    ${SEARCH_COLUMNS.map((c) => COLUMN[c]).join(', ')},
    tokenize = 'trigram case_sensitive 1', content = '', contentless_delete = 1
  );
`

/** The trigram tokenizer matches nothing for a string under three characters. */
export const TRIGRAM = 3

/**
 * Longest term narrowed by FTS5 trigram MATCH: a long repeated-character query (`"a".repeat(1000)`) makes SQLite's
 * trigram phrase matcher do quadratic work on matching rows. Longer terms stay exact via the planner's scan.
 */
export const MAX_TRIGRAM_TERM_CHARS = 64

export const narrows = (term: TextTerm): boolean => {
  if (term.value.includes('\0')) return false
  const len = [...foldText(term.value)].length
  return len >= TRIGRAM && len <= MAX_TRIGRAM_TERM_CHARS
}

const phrase = (value: string) => {
  const folded = foldText(value).replaceAll('\0', '')
  const bounded = [...folded].slice(0, MAX_TRIGRAM_TERM_CHARS).join('')
  return `"${bounded.replaceAll('"', '""')}"`
}

/** An FTS5 query: a phrase on a trigram index is a substring match. */
export function matchExpression(q: TextQuery): string {
  const terms = q.terms.map(
    (t) =>
      `{${termColumns(t)
        .map((c) => COLUMN[c])
        .join(' ')}} : ${phrase(t.value)}`,
  )
  return terms.join(q.op === 'and' ? ' AND ' : ' OR ')
}

export function accountFile(dir: string, account: AccountId): string {
  const hash = createHash('sha256').update(account).digest('hex')
  return path.join(dir, hash.slice(0, 2), `${hash}.fts.sqlite`)
}

interface Statements {
  readonly watermark: StatementSync
  readonly setWatermark: StatementSync
  readonly docOf: StatementSync
  readonly addDoc: StatementSync
  readonly place: StatementSync
  readonly unplaceRange: StatementSync
  readonly unplaceBox: StatementSync
  readonly hasPlace: StatementSync
  readonly textOf: StatementSync
  readonly setText: StatementSync
  readonly addText: StatementSync
  readonly dropText: StatementSync
  readonly dropDoc: StatementSync
  readonly candidatesAll: StatementSync
  readonly candidatesBox: StatementSync
}

/** One account's index file. Synchronous: run it in a search process when calls must not block (08 §6.2). */
export class AccountIndex {
  readonly #db: DatabaseSync
  readonly #s: Statements

  constructor(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    this.#db = new DatabaseSync(file)
    // busy_timeout first: processes opening a new index together race for the WAL switch. The index is rebuilt from
    // the store after a loss, so commits need not wait for the disk.
    this.#db.exec('PRAGMA busy_timeout = 5000')
    retryBusy(() => this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL'))
    this.#db.exec(SCHEMA)
    this.#db
      .prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('version', ?), ('watermark', '0')")
      .run(String(SCHEMA_VERSION))
    const p = (sql: string) => this.#db.prepare(sql)
    // FTS5's own segment writes leave last_insert_rowid above 2^53; Node 27 throws converting it to a number in run()
    const w = (sql: string) => {
      const s = this.#db.prepare(sql)
      s.setReadBigInts(true)
      return s
    }
    this.#s = {
      watermark: p("SELECT value FROM meta WHERE key = 'watermark'"),
      setWatermark: w("UPDATE meta SET value = ? WHERE key = 'watermark'"),
      docOf: p('SELECT rowid, has_text FROM doc WHERE id = ?'),
      addDoc: p('INSERT INTO doc (id, has_text) VALUES (?, 0) RETURNING rowid'),
      place: w('INSERT OR REPLACE INTO place (mailbox, uid, doc) VALUES (?, ?, ?)'),
      unplaceRange: p('DELETE FROM place WHERE mailbox = ? AND uid BETWEEN ? AND ? RETURNING doc'),
      unplaceBox: p('DELETE FROM place WHERE mailbox = ? RETURNING doc'),
      hasPlace: p('SELECT 1 FROM place WHERE doc = ? LIMIT 1'),
      textOf: p('SELECT has_text FROM doc WHERE rowid = ?'),
      setText: w('UPDATE doc SET has_text = 1 WHERE rowid = ?'),
      addText: w(
        `INSERT INTO fts (rowid, ${SEARCH_COLUMNS.map((c) => COLUMN[c]).join(', ')}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      dropText: w('DELETE FROM fts WHERE rowid = ?'),
      dropDoc: w('DELETE FROM doc WHERE rowid = ?'),
      candidatesAll: p(
        'SELECT p.mailbox, p.uid FROM fts JOIN place p ON p.doc = fts.rowid WHERE fts MATCH ? ORDER BY p.mailbox, p.uid',
      ),
      candidatesBox: p(
        'SELECT p.mailbox, p.uid FROM fts JOIN place p ON p.doc = fts.rowid WHERE fts MATCH ? AND p.mailbox = ? ORDER BY p.mailbox, p.uid',
      ),
    }
  }

  watermark(): Modseq {
    return BigInt((this.#s.watermark.get() as { value: string }).value)
  }

  #doc(id: MessageId): { rowid: number; hasText: boolean } {
    const found = this.#s.docOf.get(id) as { rowid: number; has_text: number } | undefined
    if (found) return { rowid: found.rowid, hasText: found.has_text === 1 }
    return { rowid: (this.#s.addDoc.get(id) as { rowid: number }).rowid, hasText: false }
  }

  apply(batch: IndexBatch): Modseq {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const current = this.watermark()
      if (batch.since !== current) {
        this.#db.exec('ROLLBACK')
        return current
      }
      const touched = new Set<number>()
      const gone = (rows: unknown[]) => {
        for (const r of rows as { doc: number }[]) touched.add(r.doc)
      }
      for (const pl of batch.placements) {
        if (pl.op === 'add') this.#s.place.run(pl.mailbox, pl.uid, this.#doc(pl.id).rowid)
        else if (pl.op === 'remove')
          for (const [first, last] of pl.uids.ranges) gone(this.#s.unplaceRange.all(pl.mailbox, first, last))
        else gone(this.#s.unplaceBox.all(pl.mailbox))
      }
      for (const d of batch.docs) {
        const doc = this.#doc(d.id)
        touched.add(doc.rowid)
        if (doc.hasText) continue
        const cols = searchDocument(d.text)
        this.#s.addText.run(doc.rowid, ...SEARCH_COLUMNS.map((c) => cols[c]))
        this.#s.setText.run(doc.rowid)
      }
      for (const rowid of touched) {
        if (this.#s.hasPlace.get(rowid)) continue
        if ((this.#s.textOf.get(rowid) as { has_text: number }).has_text) this.#s.dropText.run(rowid)
        this.#s.dropDoc.run(rowid)
      }
      this.#s.setWatermark.run(String(batch.through))
      this.#db.exec('COMMIT')
      return batch.through
    } catch (err) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
      throw err
    }
  }

  /** Every candidate, ordered by mailbox then UID. */
  candidates(mailbox: MailboxId | null, q: TextQuery): Located[] {
    if (q.terms.length === 0) return []
    const valid = q.terms.filter((t) => !t.value.includes('\0') && [...foldText(t.value)].length >= TRIGRAM)
    if (q.op === 'and' ? valid.length !== q.terms.length : valid.length === 0) return []
    const match = matchExpression({ ...q, terms: valid })
    const rows = (mailbox === null ? this.#s.candidatesAll.all(match) : this.#s.candidatesBox.all(match, mailbox)) as {
      mailbox: string
      uid: number
    }[]
    return rows.map((r) => ({ mailbox: r.mailbox as MailboxId, uid: r.uid as Uid }))
  }

  /** Bytes on disk, for the benchmark. */
  size(): number {
    return (
      this.#db.prepare('SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()').get() as {
        n: number
      }
    ).n
  }

  close(): void {
    this.#db.close()
  }
}
