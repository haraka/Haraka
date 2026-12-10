import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  type Address,
  createLogger,
  type Logger,
  type LogRecord,
  type Metrics,
  type QueueId,
  type TraceId,
} from '@haraka/core'
import type { QueueItem } from '@haraka/queue'

export const address = (a: string): Address => {
  const at = a.lastIndexOf('@')
  return {
    address: a,
    user: at < 0 ? null : a.slice(0, at),
    host: at < 0 ? null : a.slice(at + 1),
    original: a,
    isNull: () => a === '',
    format: () => `<${a}>`,
  }
}

export function item(over: Partial<QueueItem> = {}, rcpts = ['b@example.net']): QueueItem {
  return {
    id: 'Q1' as QueueId,
    traceId: 't1' as TraceId,
    tenant: null,
    destination: { class: 'remote', domain: 'example.net', transport: 'smtp', relay: null },
    mailFrom: address('a@example.org'),
    mailParams: {},
    rcpts: rcpts.map((r) => ({ address: address(r), params: {}, status: 'pending' as const, attempts: 0 })),
    notes: {},
    origin: { session: null, txn: null, remoteIp: null, auth: null },
    size: 10,
    queuedAt: 0,
    nextAttemptAt: 0,
    attempts: 0,
    tlsPolicy: null,
    tlsAttempts: [],
    dsn: {},
    priority: 0,
    ...over,
  }
}

/** A real logger whose records the test reads. */
export function memoryLog(): Logger & { readonly lines: LogRecord[] } {
  const lines: LogRecord[] = []
  const log = createLogger(
    { sinks: [{ format: 'text', write: (r) => void lines.push(r) }], level: 'debug' },
    { scope: 'boot' },
  )
  return Object.assign(log, { lines })
}

/** Metrics that keep each counter and gauge by name and labels. */
export function memoryMetrics(): Metrics & { value(name: string, labels?: Record<string, string>): number } {
  const values = new Map<string, number>()
  const key = (name: string, labels: Record<string, string> = {}) => `${name}${JSON.stringify(labels)}`
  const add =
    (name: string) =>
    (labels?: Record<string, string>, by = 1) =>
      void values.set(key(name, labels), (values.get(key(name, labels)) ?? 0) + by)
  return {
    counter: (name) => ({ inc: add(name) }),
    gauge: (name) => ({
      set: (v, labels) => void values.set(key(name, labels), v),
      inc: add(name),
      dec: (labels, by = 1) => add(name)(labels, -by),
    }),
    histogram: () => ({ observe: () => undefined }),
    value: (name, labels) => values.get(key(name, labels)) ?? 0,
  }
}

/** A temp directory the test removes in `after`, also on failure. */
export async function tempDir(): Promise<{ dir: string; remove(): Promise<void> }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-bulk-events-'))
  return { dir, remove: () => fs.rm(dir, { recursive: true, force: true }) }
}
