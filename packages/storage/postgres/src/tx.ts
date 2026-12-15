import type pg from 'pg'

/** Serialization failure and deadlock: the transaction did nothing and may succeed when run again. */
const RETRY = new Set(['40001', '40P01'])

const ignore = () => {}

/** `err` or the pg error it wraps as its `cause` (a StoreError) is a serialization failure or deadlock. */
const retryable = (err: unknown): boolean =>
  [err, (err as { cause?: unknown } | null)?.cause].some((e) => RETRY.has(String((e as { code?: unknown })?.code)))

export interface TxOptions {
  /** Attempts after a serialization failure or deadlock. */
  readonly retries: number
  /** One REPEATABLE READ snapshot instead of READ COMMITTED. */
  readonly readOnly?: boolean
}

/**
 * Runs `fn` in one transaction on a client of `pool`, again after a serialization failure or deadlock while `retries`
 * last. Other failures are thrown as they are, for the caller to map. A client whose ROLLBACK fails has lost its
 * connection: it is destroyed, not returned to the pool.
 */
export async function inTransaction<T>(
  pool: pg.Pool,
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
      if (!retryable(err) || attempt >= opts.retries) throw err
      await new Promise((r) => setTimeout(r, Math.random() * 10 * 2 ** attempt))
    }
  }
}

function release(client: pg.PoolClient, broken?: Error): void {
  client.off('error', ignore)
  client.release(broken)
}
