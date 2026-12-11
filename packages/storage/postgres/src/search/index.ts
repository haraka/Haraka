import type { AccountId, Cancellable, MailboxId, MessageId, Modseq, Uid } from 'haraka/core'
import {
  FIELD_SEPARATOR,
  foldText,
  type IndexBatch,
  type Located,
  type Placement,
  type RankedHit,
  type SearchIndex,
  type SearchDocument,
  searchDocument,
  type TextQuery,
  type TextTerm,
  termColumns,
} from 'haraka-suite/store'
import pg from 'pg'
import { DOC_COLUMNS, type Extensions, migrate, type Ranking, rankText } from './schema.ts'

export { MIGRATIONS, type Ranking, SCHEMA_VERSION } from './schema.ts'

export interface PostgresSearchOptions {
  readonly connectionString?: string
  /** A pool the caller owns: `close` leaves it open. */
  readonly pool?: pg.Pool
  /** The schema the tables live in: lower case, no quoting needed. */
  readonly schema?: string
  /** `bm25` needs the pg_textsearch extension (docker/Dockerfile) in `shared_preload_libraries`. */
  readonly ranking?: Ranking
}

export interface PostgresSearchIndex extends SearchIndex {
  /**
   * Bytes on disk: `total` sums the tables with their indexes and TOAST; `relations` has each table
   * (`pg_total_relation_size`) and each index (`pg_relation_size`).
   */
  sizes(): Promise<{ readonly total: number; readonly relations: Readonly<Record<string, number>> }>
  /**
   * Refreshes the planner statistics now. Autovacuum does it later; until then a bulk load (a rebuild, a benchmark)
   * is planned as an empty table, and BM25 ranking falls back to scoring every row.
   */
  analyze(): Promise<void>
}

/** The image `docker/Dockerfile` builds: postgres:17 with pg_textsearch, for `ranking: 'bm25'`. */
export const BM25_IMAGE = 'haraka-v4-s-search-pgts:local'

const PAGE = 500

/**
 * Postgres text cannot hold NUL, and pg sends a lone surrogate as U+FFFD. Both become the field separator, which
 * no exact term contains (`exactTerm`), so a term without it never matches across a replaced unit.
 */
const storable = (s: string): string => s.replace(/\0|\p{Cs}/gu, FIELD_SEPARATOR)

const likePattern = (value: string) => `%${storable(foldText(value)).replace(/[\\%_]/g, '\\$&')}%`

/** Builds one SQL fragment per term over the `d` alias, pushing the parameters it uses. */
type Predicate = (term: TextTerm, param: (v: unknown) => string) => string

const substring: Predicate = (term, param) => {
  const p = param(likePattern(term.value))
  return `(${termColumns(term)
    .map((c) => `d.${DOC_COLUMNS[c]} LIKE ${p}`)
    .join(' OR ')})`
}

function where(q: TextQuery, predicate: Predicate, param: (v: unknown) => string): string {
  if (!q.terms.length) return q.op === 'and' ? 'TRUE' : 'FALSE'
  return q.terms.map((t) => predicate(t, param)).join(q.op === 'and' ? ' AND ' : ' OR ')
}

/** The terms ranking tokenizes: subject, body and text; the others filter as substrings. */
const tokenTerm = (t: TextTerm) => t.field === 'subject' || t.field === 'body' || t.field === 'text'

/** One placement run for SQL: consecutive adds go in one statement, each later `(mailbox, uid)` winning. */
type Step =
  | { readonly op: 'add'; readonly rows: Map<string, { mailbox: MailboxId; uid: Uid; id: MessageId }> }
  | Exclude<Placement, { op: 'add' }>

function steps(placements: readonly Placement[]): Step[] {
  const out: Step[] = []
  for (const p of placements) {
    if (p.op !== 'add') {
      out.push(p)
      continue
    }
    let last = out.at(-1)
    if (last?.op !== 'add') {
      last = { op: 'add', rows: new Map() }
      out.push(last)
    }
    last.rows.set(`${p.mailbox}\n${p.uid}`, { mailbox: p.mailbox, uid: p.uid, id: p.id })
  }
  return out
}

/**
 * The 08 §6.3 SearchIndex in PostgreSQL. Each folded `searchDocument` column has a pg_trgm GIN index and is matched
 * with `LIKE '%value%'`, which is exact on folded text, so `substring` is true. Ranking (JMAP) uses a stored
 * `simple` tsvector with `ts_rank`, or pg_textsearch BM25. Docs are keyed by EMAILID; places map (mailbox, uid) to
 * it; one watermark row per account is the compare-and-set that orders racing indexers.
 */
export async function createPostgresSearchIndex(opts: PostgresSearchOptions = {}): Promise<PostgresSearchIndex> {
  const schema = opts.schema ?? 'haraka_search'
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error(`invalid schema name ${schema}`)
  const ranking = opts.ranking ?? 'tsvector'
  const owned = !opts.pool
  const pool = opts.pool ?? new pg.Pool({ connectionString: opts.connectionString })
  // an idle client whose server went away emits 'error' on the pool; the next checkout reconnects
  if (owned) pool.on('error', () => {})
  let ext: Extensions
  try {
    ext = (await migrate(pool, schema, ranking)).ext
  } catch (err) {
    if (owned) await pool.end()
    throw err
  }
  const S = schema

  async function transaction<T>(fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
    const db = await pool.connect()
    try {
      await db.query('BEGIN')
      const result = await fn(db)
      await db.query('COMMIT')
      return result
    } catch (err) {
      await db.query('ROLLBACK')
      throw err
    } finally {
      db.release()
    }
  }

  const watermarkOf = async (db: pg.Pool | pg.PoolClient, account: AccountId, lock = ''): Promise<Modseq> => {
    const { rows } = await db.query(`SELECT modseq FROM ${S}.watermark WHERE account = $1 ${lock}`, [account])
    return BigInt(rows[0]?.modseq ?? 0) as Modseq
  }

  async function place(db: pg.PoolClient, account: AccountId, step: Step, touched: Set<string>): Promise<void> {
    if (step.op === 'add') {
      const rows = [...step.rows.values()]
      await db.query(
        `INSERT INTO ${S}.places (account, mailbox, uid, id)
         SELECT $1, * FROM unnest($2::text[], $3::bigint[], $4::text[])
         ON CONFLICT (account, mailbox, uid) DO UPDATE SET id = EXCLUDED.id`,
        [account, rows.map((r) => r.mailbox), rows.map((r) => r.uid), rows.map((r) => r.id)],
      )
      return
    }
    const removed =
      step.op === 'drop'
        ? await db.query(`DELETE FROM ${S}.places WHERE account = $1 AND mailbox = $2 RETURNING id`, [
            account,
            step.mailbox,
          ])
        : await db.query(
            `DELETE FROM ${S}.places p USING unnest($3::bigint[], $4::bigint[]) r(lo, hi)
             WHERE p.account = $1 AND p.mailbox = $2 AND p.uid BETWEEN r.lo AND r.hi RETURNING p.id`,
            [account, step.mailbox, step.uids.ranges.map((r) => r[0]), step.uids.ranges.map((r) => r[1])],
          )
    for (const r of removed.rows) touched.add(r.id)
  }

  async function insertDocs(db: pg.PoolClient, account: AccountId, docs: IndexBatch['docs']): Promise<void> {
    if (!docs.length) return
    const byId = new Map<MessageId, SearchDocument>()
    for (const d of docs) if (!byId.has(d.id)) byId.set(d.id, searchDocument(d.text))
    const records = [...byId].map(([id, doc]) => {
      const out: Record<string, string> = { id }
      for (const [k, v] of Object.entries(doc)) out[k] = storable(v)
      return out
    })
    const cols = Object.values(DOC_COLUMNS)
    // only ids with a place get text: the rest would be deleted again at the end of the batch
    await db.query(
      `INSERT INTO ${S}.docs (account, id, ${cols.join(', ')})
       SELECT $1, u.id, ${cols.map((c) => `u.${c}`).join(', ')}
       FROM json_to_recordset($2::json) AS u(id text, ${cols.map((c) => `${c} text`).join(', ')})
       WHERE EXISTS (SELECT 1 FROM ${S}.places p WHERE p.account = $1 AND p.id = u.id)
       ON CONFLICT (account, id) DO NOTHING`,
      [account, JSON.stringify(records)],
    )
  }

  /**
   * One query read through a cursor in pages: a single plan and snapshot for the whole result. Keyset paging would
   * re-run the trigram match for every page, and with a LIMIT the planner prefers walking places in order.
   */
  async function* candidates(
    account: AccountId,
    mailbox: MailboxId | null,
    q: TextQuery,
    signal?: Cancellable,
  ): AsyncIterable<readonly Located[]> {
    signal?.throwIfAborted()
    const values: unknown[] = [account]
    const param = (v: unknown) => `$${values.push(v)}`
    const box = mailbox === null ? '' : `AND p.mailbox = ${param(mailbox)}`
    const db = await pool.connect()
    let open = true
    try {
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      // plan for the whole result, not the first rows
      await db.query('SET LOCAL cursor_tuple_fraction = 1')
      await db.query(
        `DECLARE matches NO SCROLL CURSOR FOR
         SELECT p.mailbox, p.uid FROM ${S}.places p JOIN ${S}.docs d ON d.account = p.account AND d.id = p.id
         WHERE p.account = $1 ${box} AND (${where(q, substring, param)}) ORDER BY p.mailbox, p.uid`,
        values,
      )
      for (;;) {
        signal?.throwIfAborted()
        const { rows } = await db.query<{ mailbox: MailboxId; uid: string }>(`FETCH ${PAGE} FROM matches`)
        if (rows.length) yield rows.map((r) => ({ mailbox: r.mailbox, uid: Number(r.uid) }))
        if (rows.length < PAGE) break
      }
      await db.query('COMMIT')
      open = false
    } finally {
      // a failure, or the consumer stopped early: ROLLBACK closes the cursor; a client that cannot is discarded
      if (open)
        await db.query('ROLLBACK').then(
          () => db.release(),
          (err: Error) => db.release(err),
        )
      else db.release()
    }
  }

  async function ranked(
    account: AccountId,
    mailbox: MailboxId | null,
    q: TextQuery,
    limit: number,
    signal?: Cancellable,
  ): Promise<readonly RankedHit[]> {
    signal?.throwIfAborted()
    const values: unknown[] = [account, limit]
    const param = (v: unknown) => `$${values.push(v)}`
    const doc = ext.bm25 ? `to_tsvector('simple'::regconfig, ${rankText('d.')})` : 'd.tsv'
    const tokens: Predicate = (t, p) => {
      if (!tokenTerm(t)) return substring(t, p)
      const query = `websearch_to_tsquery('simple'::regconfig, ${p(foldText(storable(t.value)))})`
      // the ranking text is subject and body: a subject term must also be in the subject
      return t.field === 'subject'
        ? `(${doc} @@ ${query} AND to_tsvector('simple'::regconfig, d.subject) @@ ${query})`
        : `${doc} @@ ${query}`
    }
    const rankQuery = q.terms
      .filter(tokenTerm)
      .map((t) => foldText(storable(t.value)))
      .join(' ')
    const box =
      mailbox === null
        ? ''
        : `AND EXISTS (SELECT 1 FROM ${S}.places p WHERE p.account = $1 AND p.id = d.id AND p.mailbox = ${param(mailbox)})`
    const filter = where(q, tokens, param)
    let score = '0'
    let order = 'd.id'
    if (rankQuery && ext.bm25) {
      // ascending on the operator itself, so the planner can take the ordered BM25 index scan
      order = `${rankText('d.')} OPERATOR(${ext.bm25}.<@>) ${ext.bm25}.to_bm25query(${param(rankQuery)}, '${S}.docs_bm25')`
      score = `-(${order})`
    } else if (rankQuery) {
      score = `ts_rank(d.tsv, websearch_to_tsquery('simple'::regconfig, ${param(rankQuery.split(' ').join(' or '))}))`
      order = 'score DESC, d.id'
    }
    const { rows } = await pool.query<{ id: MessageId; score: number }>(
      `SELECT d.id, ${score}::float8 AS score FROM ${S}.docs d
       WHERE d.account = $1 ${box} AND (${filter}) ORDER BY ${order} LIMIT $2`,
      values,
    )
    return rows.map((r) => ({ id: r.id, score: r.score }))
  }

  return {
    name: ranking === 'bm25' ? 'postgres-bm25' : 'postgres',
    capabilities: () => ({ substring: true, ranking: true, semantic: false, languages: [] }),
    // a term with NUL or a lone surrogate cannot be stored as it is (`storable`), so the planner scans for it
    narrows: (term) => term.value !== '' && !term.value.includes('\0') && term.value.isWellFormed(),
    apply: async (account, batch, signal) => {
      signal?.throwIfAborted()
      return transaction(async (db) => {
        await db.query(`INSERT INTO ${S}.watermark VALUES ($1, 0) ON CONFLICT DO NOTHING`, [account])
        const current = await watermarkOf(db, account, 'FOR UPDATE')
        if (current !== batch.since) return current
        const touched = new Set<string>()
        for (const step of steps(batch.placements)) await place(db, account, step, touched)
        await insertDocs(db, account, batch.docs)
        if (touched.size)
          await db.query(
            `DELETE FROM ${S}.docs d WHERE d.account = $1 AND d.id = ANY($2::text[])
             AND NOT EXISTS (SELECT 1 FROM ${S}.places p WHERE p.account = $1 AND p.id = d.id)`,
            [account, [...touched]],
          )
        await db.query(`UPDATE ${S}.watermark SET modseq = $2 WHERE account = $1`, [account, batch.through])
        return batch.through
      })
    },
    candidates,
    ranked,
    watermark: async (account, signal) => {
      signal?.throwIfAborted()
      return watermarkOf(pool, account)
    },
    reset: async (account, signal) => {
      signal?.throwIfAborted()
      return transaction(async (db) => {
        // the watermark row stays (at 0): it is the lock a concurrent apply() waits on
        await db.query(`UPDATE ${S}.watermark SET modseq = 0 WHERE account = $1`, [account])
        await db.query(`DELETE FROM ${S}.places WHERE account = $1`, [account])
        await db.query(`DELETE FROM ${S}.docs WHERE account = $1`, [account])
      })
    },
    async sizes() {
      const { rows } = await pool.query<{ name: string; kind: string; bytes: string }>(
        `SELECT c.relname AS name, c.relkind AS kind,
           CASE WHEN c.relkind = 'r' THEN pg_total_relation_size(c.oid) ELSE pg_relation_size(c.oid) END AS bytes
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind IN ('r', 'i') ORDER BY c.relname`,
        [S],
      )
      const total = rows.reduce((n, r) => n + (r.kind === 'r' ? Number(r.bytes) : 0), 0)
      return { total, relations: Object.fromEntries(rows.map((r) => [r.name, Number(r.bytes)])) }
    },
    async analyze() {
      await pool.query(`ANALYZE ${S}.docs, ${S}.places`)
    },
    async close() {
      if (owned) await pool.end()
    },
  }
}
