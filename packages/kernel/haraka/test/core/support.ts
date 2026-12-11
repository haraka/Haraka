import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import {
  createLogger,
  createNotes,
  type DecideSpec,
  type LifecycleSpec,
  type ListenerName,
  type LogRecord,
  type Logger,
  type ObserveSpec,
  type ProvideSpec,
  type ResolvedScope,
  resolveScope,
  type ServerContext,
  type ServerInfo,
  type Session,
  type SessionContext,
  type SessionId,
  type TraceId,
  type Transaction,
  type TransactionContext,
  type TransactionId,
  type TransformSpec,
  type Verdict,
} from '#core'
import { createResultStore } from '@haraka/testing'
import type { FileHandle } from 'node:fs/promises'
import { spoolFiles } from '../../src/core/spool.ts'

/** A hook map for kernel tests: one hook of each kind and context. */
export interface TestHooks {
  init_master: LifecycleSpec<ServerContext>
  connect: DecideSpec<SessionContext, [], Verdict>
  helo: DecideSpec<SessionContext, [host: string], Verdict>
  mail: DecideSpec<TransactionContext, [from: string], Verdict | 'discard'>
  rcpt: DecideSpec<TransactionContext, [a: string, b: string, c: string], Verdict>
  lookup: ProvideSpec<SessionContext, [], string | null, 'reject' | 'tempfail'>
  capabilities: TransformSpec<SessionContext, readonly string[], [], 'reject'>
  rset: LifecycleSpec<SessionContext>
  disconnect: ObserveSpec<SessionContext>
  deny: DecideSpec<SessionContext, [denied: unknown], 'accept'>
}

export function recordLogger(level: LogRecord['level'] = 'debug'): { log: Logger; records: LogRecord[] } {
  const records: LogRecord[] = []
  return {
    log: createLogger({ sinks: [{ format: 'json', write: (r) => records.push(r) }], level }, { scope: 'worker:0' }),
    records,
  }
}

let n = 0

export function makeSession(
  log: Logger,
  opts: { scope?: ResolvedScope; relaying?: boolean; tls?: boolean } = {},
): Session {
  const id = `S${++n}` as SessionId
  const session = {
    id,
    protocol: 'smtp',
    listener: { name: 'smtp' as ListenerName, protocol: 'smtp', host: '127.0.0.1', port: 25, implicitTls: false },
    remote: { ip: '192.0.2.1', port: 1234, host: null, isPrivate: false, isLocal: false },
    local: { ip: '127.0.0.1', port: 25, host: 'mx.test' },
    proxy: null,
    tls: opts.tls ? { version: 'TLSv1.3' } : null,
    hello: { verb: 'EHLO', host: 'client.test' },
    auth: null,
    relaying: opts.relaying ?? false,
    setRelaying() {},
    tenant: null,
    traceId: 'trace' as TraceId,
    notes: createNotes('session'),
    results: createResultStore(log),
    transaction: null,
    transactionCount: 0,
    capabilities: [],
    errors: 0,
    decisions: [],
    startedAt: 0,
    scope: opts.scope ?? resolveScope({ listener: 'smtp' }),
  }
  return session as unknown as Session
}

export function makeTxn(session: Session, log: Logger, opts: { relaying?: boolean } = {}): Transaction {
  return {
    id: `${session.id}.1` as TransactionId,
    session: session.id,
    mailFrom: { address: 'a@b.test', host: 'b.test' },
    mailParams: {},
    rcpts: [],
    headers: { add() {} },
    body: null,
    notes: createNotes('transaction'),
    results: createResultStore(log),
    relaying: opts.relaying ?? false,
    tenant: null,
    traceId: session.traceId,
    scope: session.scope,
    startedAt: 0,
  } as unknown as Transaction
}

export const server: ServerInfo = { name: 'test', notes: createNotes('server'), listeners: [], worker: 0 }

/** A fresh directory under `tmp`. */
export const dir = (tmp: string): string => fs.mkdtempSync(path.join(tmp, 'd-'))

/** The bytes of a stream, read to its end. */
export const text = async (s: ReadableStream<Uint8Array>): Promise<Buffer> => {
  const parts: Uint8Array[] = []
  for await (const c of s) parts.push(c)
  return Buffer.concat(parts)
}

/** Swaps the spool's file seam for one test. */
export async function withOpen<T>(open: typeof spoolFiles.open, fn: () => Promise<T>): Promise<T> {
  const real = spoolFiles.open
  spoolFiles.open = open
  try {
    return await fn()
  } finally {
    spoolFiles.open = real
  }
}

/** A file kept under its name, so a test can read and damage what the spool wrote. */
export const visible = (name: string) => () => fsp.open(name, 'w+')

/** The real file, with every write held until `release()`. */
export function gated() {
  const realOpen = spoolFiles.open
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const open: typeof spoolFiles.open = async (d) => {
    const real = await realOpen(d)
    return new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'writev')
          return async (...args: Parameters<FileHandle['writev']>) => {
            await gate
            return target.writev(...args)
          }
        const v = Reflect.get(target, prop, receiver)
        return typeof v === 'function' ? v.bind(target) : v
      },
    })
  }
  return { open, release: () => release() }
}
