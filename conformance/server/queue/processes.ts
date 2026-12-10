import type { ChildProcess } from 'node:child_process'
import path from 'node:path'
import { killHard, spawnServer } from '../../lib/spawn.ts'
import type { HostEvent, HostOps } from './host.ts'

const HOST = path.join(import.meta.dirname, 'host.ts')

type Remote<T> = { [K in keyof T]: T[K] extends (...a: infer A) => Promise<infer R> ? (...a: A) => Promise<R> : never }

export interface QueueHost extends Remote<HostOps> {
  readonly child: ChildProcess
  readonly events: HostEvent[]
  stop(): Promise<void>
}

/** A host child process serving `hostOps` over IPC on the store `module` opens for `ref`. */
export async function spawnQueueHost(module: string, ref: string): Promise<QueueHost> {
  const { child } = await spawnServer<Record<string, never>>({ command: process.execPath, args: [HOST, module, ref] })
  const events: HostEvent[] = []
  let next = 0
  const pending = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>()
  child.on('message', (m: { id?: number; ok?: boolean; result?: never; error?: string; event?: HostEvent }) => {
    if (m.event) {
      events.push(m.event)
      return
    }
    const p = pending.get(m.id as number)
    pending.delete(m.id as number)
    if (m.ok) p?.resolve(m.result as never)
    else p?.reject(new Error(m.error))
  })
  child.once('exit', () => {
    for (const p of pending.values()) p.reject(new Error('queue host exited'))
    pending.clear()
  })
  const call =
    (op: string) =>
    (...args: unknown[]) =>
      new Promise<never>((resolve, reject) => {
        const id = ++next
        pending.set(id, { resolve, reject })
        child.send({ id, op, args }, (err) => err && reject(err))
      })
  return {
    child,
    events,
    enqueue: call('enqueue'),
    lease: call('lease'),
    finish: call('finish'),
    drain: call('drain'),
    stop: () => killHard(child),
  }
}

export function spawnQueueHosts(module: string, ref: string, n: number): Promise<QueueHost[]> {
  return Promise.all(Array.from({ length: n }, () => spawnQueueHost(module, ref)))
}
