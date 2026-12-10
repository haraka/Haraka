import type pg from 'pg'

/** The extension schemas the DDL and queries name objects in (an extension lives in one schema per database). */
export interface Extensions {
  readonly trgm: string
  /** Set when the index ranks with BM25. */
  readonly bm25?: string
}

/** The folded `searchDocument` columns, quoted where they are SQL keywords. */
export const DOC_COLUMNS = {
  subject: 'subject',
  from: '"from"',
  to: '"to"',
  cc: 'cc',
  bcc: 'bcc',
  headers: 'headers',
  body: 'body',
} as const

/**
 * The text ranking sees, over the columns of table alias `t`. The cut keeps a tsvector under its 1 MB limit (the body
 * holds up to 1 MiB of text); queries repeat the expression so the planner matches the BM25 expression index.
 */
export const rankText = (t = '') => `(${t}subject || ' ' || left(${t}body, 100000))`

/**
 * `MIGRATIONS[n]` takes a schema from version n to n + 1. A released version's DDL is frozen: an upgrade appends a
 * migration. Every text column is COLLATE "C" so `LIKE` compares code points and keyset order is code-point order.
 */
export const MIGRATIONS: readonly ((s: string, ext: Extensions) => string)[] = [
  (s, ext) => `
CREATE TABLE ${s}.docs (
  account text COLLATE "C" NOT NULL,
  id text COLLATE "C" NOT NULL,
  ${Object.values(DOC_COLUMNS)
    .map((c) => `${c} text COLLATE "C" NOT NULL,`)
    .join('\n  ')}
  PRIMARY KEY (account, id)
);
${Object.entries(DOC_COLUMNS)
  .map(([name, c]) => `CREATE INDEX docs_${name}_trgm ON ${s}.docs USING gin (${c} ${ext.trgm}.gin_trgm_ops);`)
  .join('\n')}
CREATE TABLE ${s}.places (
  account text COLLATE "C" NOT NULL,
  mailbox text COLLATE "C" NOT NULL,
  uid bigint NOT NULL,
  id text COLLATE "C" NOT NULL,
  PRIMARY KEY (account, mailbox, uid)
);
CREATE INDEX places_id ON ${s}.places (account, id);
CREATE TABLE ${s}.watermark (
  account text COLLATE "C" PRIMARY KEY,
  modseq bigint NOT NULL
);
`,
]

export const SCHEMA_VERSION = MIGRATIONS.length

export type Ranking = 'tsvector' | 'bm25'

/** The ranking index, outside the numbered migrations: it follows the `ranking` option and is created when missing. */
const RANKING: Record<Ranking, (s: string, ext: Extensions) => string> = {
  tsvector: (s) => `
ALTER TABLE ${s}.docs ADD COLUMN IF NOT EXISTS tsv tsvector
  GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, ${rankText()})) STORED;
CREATE INDEX IF NOT EXISTS docs_tsv ON ${s}.docs USING gin (tsv);
`,
  bm25: (s) =>
    `CREATE INDEX IF NOT EXISTS docs_bm25 ON ${s}.docs USING bm25 (${rankText()}) WITH (text_config = 'simple');`,
}

async function extension(db: pg.PoolClient, name: string): Promise<string> {
  // in public, not the index schema: dropping one index schema must not drop the extension under the others
  await db.query(`CREATE EXTENSION IF NOT EXISTS ${name} WITH SCHEMA public`)
  const { rows } = await db.query<{ nspname: string }>(
    'SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = $1',
    [name],
  )
  return `"${(rows[0] as { nspname: string }).nspname.replaceAll('"', '""')}"`
}

/**
 * Creates the schema and extensions if needed and applies every missing migration and the ranking index, in one
 * transaction. The advisory lock is database-wide: `CREATE EXTENSION IF NOT EXISTS` races across schemas.
 */
export async function migrate(
  pool: pg.Pool,
  schema: string,
  ranking: Ranking,
): Promise<{ from: number; to: number; ext: Extensions }> {
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('haraka-search-postgres', 0))`)
    const ext: Extensions = {
      trgm: await extension(db, 'pg_trgm'),
      ...(ranking === 'bm25' ? { bm25: await extension(db, 'pg_textsearch') } : {}),
    }
    await db.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`)
    await db.query(`CREATE TABLE IF NOT EXISTS ${schema}.schema_version (version integer NOT NULL)`)
    const { rows } = await db.query<{ version: number }>(`SELECT version FROM ${schema}.schema_version`)
    const from = rows[0]?.version ?? 0
    if (from > SCHEMA_VERSION)
      throw new Error(`search schema ${schema} is at version ${from}, newer than this driver's ${SCHEMA_VERSION}`)
    for (let v = from; v < SCHEMA_VERSION; v++)
      await db.query((MIGRATIONS[v] as (typeof MIGRATIONS)[number])(schema, ext))
    if (from === 0) await db.query(`INSERT INTO ${schema}.schema_version VALUES ($1)`, [SCHEMA_VERSION])
    else await db.query(`UPDATE ${schema}.schema_version SET version = $1`, [SCHEMA_VERSION])
    const index = ranking === 'bm25' ? 'docs_bm25' : 'docs_tsv'
    // ALTER TABLE locks out readers even when it has nothing to do
    const { rows: have } = await db.query('SELECT to_regclass($1) AS rel', [`${schema}.${index}`])
    if (!have[0].rel) await db.query(RANKING[ranking](schema, ext))
    await db.query('COMMIT')
    return { from, to: SCHEMA_VERSION, ext }
  } catch (err) {
    await db.query('ROLLBACK')
    throw err
  } finally {
    db.release()
  }
}
