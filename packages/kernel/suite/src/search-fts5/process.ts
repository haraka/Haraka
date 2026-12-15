import { type ChildProcess, fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { AccountId, Cancellable, MailboxId } from 'haraka/core'
import { type Located, type SearchIndex, StoreError, type TextQuery } from '#store'
import { narrows } from './account-index.ts'
import type { Fts5Options } from './index.ts'

const HOST = path.join(import.meta.dirname, `host${path.extname(import.meta.filename)}`)

export interface Fts5Process extends SearchIndex {
  /** The first live search process pid, or null until first use / after exit. */
  pid(): number | null
  /** One pid (or null if not yet lazily forked) per shard. */
  pids(): readonly (number | null)[]
}

export interface Fts5ProcessOptions extends Fts5Options {
  /** Number of FTS5 processes sharded by account hash (default 1); each shard forks lazily on first account use. */
  readonly shards?: number
  /** `node` flags for the search process; the default inherits none. */
  readonly execArgv?: readonly string[]
  /** The search process's environment; default this process's. */
  readonly env?: NodeJS.ProcessEnv
  /** A call unanswered this long fails, and the process is restarted (default 60 s). */
  readonly callTimeoutMs?: number
}

type Reply = { readonly id: number; readonly value?: unknown; readonly error?: string }

/** Shard index of an account among `count` FTS5 processes (matches `store-sqlite`'s `shardOf`). */
export function searchShardOf(account: AccountId, count: number): number {
  return createHash('sha256').update(account).digest().readUInt32BE(0) % count
}

function startSingleFts5Process(opts: Fts5ProcessOptions): Fts5Process {
  let child: ChildProcess | null = null
  let closed = false
  let seq = 0
  const callTimeoutMs = opts.callTimeoutMs ?? 60_000
  const pending = new Map<
    number,
    { readonly child: ChildProcess; resolve: (v: unknown) => void; reject: (e: Error) => void }
  >()

  const spawn = (): ChildProcess => {
    const c = fork(HOST, [opts.dir], {
      serialization: 'advanced',
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      execArgv: [...(opts.execArgv ?? [])],
      ...(opts.env ? { env: opts.env } : {}),
    })
    c.on('message', (m: Reply) => {
      const call = pending.get(m.id)
      pending.delete(m.id)
      if (m.error !== undefined) call?.reject(new StoreError('SEARCH_UNAVAILABLE', m.error))
      else call?.resolve(m.value)
    })
    const fail = (reason: string) => {
      if (child === c) child = null
      for (const [id, call] of pending)
        if (call.child === c) {
          pending.delete(id)
          call.reject(new StoreError('SEARCH_UNAVAILABLE', reason))
        }
    }
    c.once('exit', (code, signal) => fail(`search process exited (${code ?? signal})`))
    // a fork that fails late (EMFILE, EAGAIN) reports it here; unheard, it would crash this process
    c.on('error', (err) => fail(`search process failed: ${err.message}`))
    return c
  }

  const send = <T>(c: ChildProcess, method: string, args: unknown[], signal?: Cancellable): Promise<T> => {
    if (!c.connected) return Promise.reject(new StoreError('SEARCH_UNAVAILABLE', 'search process is not connected'))
    const id = ++seq
    return new Promise<T>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', aborted)
        pending.delete(id)
      }
      const aborted = () => {
        done()
        reject(signal?.reason)
      }
      // a call stuck in the process (a runaway query) would hold every later one: fail it, start a fresh process
      const timer = setTimeout(() => {
        done()
        reject(new StoreError('SEARCH_UNAVAILABLE', `search call ${method} timed out after ${callTimeoutMs} ms`))
        if (child === c) child = null
        c.kill('SIGKILL')
      }, callTimeoutMs)
      signal?.addEventListener('abort', aborted, { once: true })
      pending.set(id, {
        child: c,
        resolve(v) {
          done()
          resolve(v as T)
        },
        reject(e) {
          done()
          reject(e)
        },
      })
      // with a callback, a closed channel (the process just exited) rejects this call instead of throwing
      // ERR_IPC_CHANNEL_CLOSED as an uncaught exception
      c.send({ id, method, args }, (err) => {
        if (!err) return
        done()
        reject(new StoreError('SEARCH_UNAVAILABLE', err.message))
      })
    })
  }

  const call = <T>(method: string, args: unknown[], signal?: Cancellable): Promise<T> => {
    if (closed) return Promise.reject(new StoreError('SEARCH_UNAVAILABLE', 'search process is closed'))
    child ??= spawn()
    return send<T>(child, method, args, signal)
  }

  return {
    name: 'fts5',
    capabilities: () => ({ substring: true, ranking: false, semantic: false, languages: [] }),
    narrows,
    async apply(account, batch, signal) {
      signal?.throwIfAborted()
      return call('apply', [account, batch], signal)
    },
    async *candidates(account: AccountId, mailbox: MailboxId | null, q: TextQuery, signal) {
      signal?.throwIfAborted()
      for (const page of await call<Located[][]>('candidates', [account, mailbox, q], signal)) {
        signal?.throwIfAborted()
        yield page
      }
    },
    watermark: (account, signal) => call('watermark', [account], signal),
    reset: (account, signal) => call('reset', [account], signal),
    pid: () => child?.pid ?? null,
    pids: () => [child?.pid ?? null],
    async close() {
      closed = true
      const c = child
      if (!c) return
      child = null
      const exited =
        c.pid === undefined || c.exitCode !== null || c.signalCode !== null
          ? Promise.resolve()
          : new Promise<void>((resolve) => c.once('exit', () => resolve()))
      await send(c, 'close', []).catch(() => undefined)
      if (c.connected) c.disconnect()
      await exited
    },
  }
}

/**
 * The FTS5 index in its own OS process or sharded pool (08 §6.2: synchronous SQLite never runs on a protocol event
 * loop). With `shards > 1`, each account hashes to one shard so multi-account indexing scales across CPU cores while
 * each account still has one writer; every shard forks lazily on first use.
 */
export function startFts5Process(opts: Fts5ProcessOptions): Fts5Process {
  const count = Math.max(1, opts.shards ?? 1)
  if (count === 1) return startSingleFts5Process(opts)
  const pool = Array.from({ length: count }, () => startSingleFts5Process(opts))
  const of = (account: AccountId) => pool[searchShardOf(account, count)] as Fts5Process
  return {
    name: 'fts5',
    capabilities: () => ({ substring: true, ranking: false, semantic: false, languages: [] }),
    narrows,
    apply: (account, batch, signal) => of(account).apply(account, batch, signal),
    candidates: (account, mailbox, q, signal) => of(account).candidates(account, mailbox, q, signal),
    watermark: (account, signal) => of(account).watermark(account, signal),
    reset: (account, signal) => of(account).reset(account, signal),
    pid: () => pool.map((p) => p.pid()).find((p) => p !== null) ?? null,
    pids: () => pool.map((p) => p.pid()),
    async close() {
      await Promise.all(pool.map((p) => p.close()))
    },
  }
}
