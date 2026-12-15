import { StoreError } from 'haraka-suite/store'
import pg from 'pg'

/** Postgres SQLSTATEs the driver retries: the transaction did nothing and may succeed when run again. */
const RETRY = new Set(['40001', '40P01'])
/** Classes 08 (connection), 53 (resources), 57 (operator intervention) and lock timeouts: the database is away. */
const UNAVAILABLE = /^(08|53|57)|^55P03$/
/** Errors pg raises itself (no SQLSTATE) when a connection is lost or cannot be made. */
const LOST =
  /Connection terminated|timeout exceeded when trying to connect|connect E[A-Z]+|Client has encountered a connection error/

/** The escape for strings jsonb cannot hold (NUL, lone surrogates): MARK, then each UTF-16 unit as 4 hex digits. */
const MARK = '\uE000'

const needsEscape = (s: string) => s.includes('\0') || !s.isWellFormed() || s.startsWith(MARK)

function escapeUnits(s: string): string {
  let out = MARK
  for (let i = 0; i < s.length; i++) out += s.charCodeAt(i).toString(16).padStart(4, '0')
  return out
}

/** Units per `fromCharCode` call: one argument per unit, and a call takes about 120k at most. */
const UNITS_PER_CALL = 8192

function unescapeUnits(s: string): string {
  const parts: string[] = []
  for (let at = MARK.length; at < s.length; at += 4 * UNITS_PER_CALL) {
    const units: number[] = []
    const end = Math.min(s.length, at + 4 * UNITS_PER_CALL)
    for (let i = at; i < end; i += 4) units.push(Number.parseInt(s.slice(i, i + 4), 16))
    parts.push(String.fromCharCode(...units))
  }
  return parts.join('')
}

/** JSON text for a jsonb parameter; `fromJsonb` undoes the string escape. */
export const toJsonb = (value: unknown): string =>
  JSON.stringify(value, (_k, v) => (typeof v === 'string' && needsEscape(v) ? escapeUnits(v) : v))

export const fromJsonb = (text: string): unknown =>
  JSON.parse(text, (_k, v) => (typeof v === 'string' && v.startsWith(MARK) ? unescapeUnits(v) : v))

const INT8 = 20
const JSONB = 3802

/** int8 as bigint (MODSEQ needs all 63 bits; callers narrow UIDs and counts with Number), jsonb with the escape. */
export const types: pg.CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: string) => {
    if (oid === INT8) return BigInt
    if (oid === JSONB) return fromJsonb
    return pg.types.getTypeParser(oid, format as 'text')
  }) as pg.CustomTypesConfig['getTypeParser'],
}

const sqlState = (err: unknown): string | undefined => {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

/** Maps a pg failure to the StoreError contract 10 requires; StoreErrors and aborts pass through. */
export function storeError(err: unknown): unknown {
  if (err instanceof StoreError || !(err instanceof Error)) return err
  const code = sqlState(err)
  const fail = (c: ConstructorParameters<typeof StoreError>[0], temporary = false) =>
    new StoreError(c, `postgres: ${err.message}`, { cause: err, temporary })
  if (err instanceof pg.DatabaseError) {
    const state = code as string
    // only a mailbox name can collide by request; any other constraint is a broken UID/MODSEQ/row invariant
    if (state === '23505' && (err as pg.DatabaseError).constraint === 'mailboxes_aid_name_key')
      return fail('STORE_EXISTS')
    if (state.startsWith('23')) return fail('STORE_INVARIANT')
    if (state === '42P01' || state === '3F000' || state === '42703') return fail('STORE_SCHEMA')
    if (state.startsWith('22')) return fail('STORE_CANNOT')
    return fail('STORE_UNAVAILABLE', UNAVAILABLE.test(state) || RETRY.has(state))
  }
  if (code?.startsWith('E') || LOST.test(err.message)) return fail('STORE_UNAVAILABLE', true)
  return err
}

/** For pg 'error' events whose failure also reaches the waiting query or the next checkout. */
export const ignore = () => {}

export type Db = pg.Pool
export type Tx = pg.PoolClient | pg.Pool

/** One statement; failures come back as StoreErrors with the pg error as `cause`. */
export async function rows<R>(db: Tx, text: string, values: readonly unknown[] = []): Promise<R[]> {
  try {
    return (await db.query(text, values as unknown[])).rows as R[]
  } catch (err) {
    throw storeError(err)
  }
}

export async function row<R>(db: Tx, text: string, values: readonly unknown[] = []): Promise<R | undefined> {
  return (await rows<R>(db, text, values))[0]
}

export interface TxOptions {
  /** Attempts after a serialization failure or deadlock. */
  readonly retries: number
  readonly readOnly?: boolean
}

/**
 * Runs `fn` in one transaction and retries it on 40001/40P01. Writers run READ COMMITTED and serialise on row locks
 * (mailbox rows, then the account row); readers get one REPEATABLE READ snapshot.
 */
export async function transaction<T>(
  pool: Db,
  opts: TxOptions,
  fn: (tx: pg.PoolClient) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    let client: pg.PoolClient | undefined
    try {
      client = await pool.connect()
      // a checked-out client whose server goes away emits 'error' besides failing the query; unheard, it would crash
      client.on('error', ignore)
      await client.query(opts.readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN')
      const result = await fn(client)
      await client.query('COMMIT')
      release(client)
      return result
    } catch (err) {
      if (client)
        await client.query('ROLLBACK').then(
          () => release(client as pg.PoolClient),
          (broken: Error) => release(client as pg.PoolClient, broken),
        )
      const state = sqlState(err instanceof StoreError ? err.cause : err)
      if (!RETRY.has(state ?? '') || attempt >= opts.retries) throw storeError(err)
      await new Promise((r) => setTimeout(r, Math.random() * 10 * 2 ** attempt))
    }
  }
}

/** Back to the pool; a client that failed ROLLBACK is destroyed. */
function release(client: pg.PoolClient, broken?: Error): void {
  client.off('error', ignore)
  client.release(broken)
}

/** A single statement outside a transaction. */
export async function query<R>(pool: Db, text: string, values: readonly unknown[] = [], signal?: AbortSignal) {
  signal?.throwIfAborted()
  return rows<R>(pool, text, values)
}
