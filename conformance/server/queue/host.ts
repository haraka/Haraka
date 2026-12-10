import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Clock, QueueId } from '@haraka/core'
import type { AttemptEnd, Lease, QueueItem, QueueStore } from '@haraka/queue'
import { delivered, deferred, remote, request, testClock } from './kit.ts'

/** What a store module hands the host process: a store on `ref`, the data the parent named. */
export interface QueueHostModule {
  openQueue(
    ref: string,
    opts: { readonly clock: Clock; readonly onAttemptEnd: (item: QueueItem, end: AttemptEnd) => void },
  ): Promise<QueueStore>
}

export interface HostEvent {
  readonly id: QueueId
  readonly event: AttemptEnd['event']
  readonly attempt: number
}

/** The operations the parent drives over IPC. Every reply is sent only after the call resolved. */
export function hostOps(store: QueueStore) {
  const leases = new Map<string, Lease>()
  return {
    async enqueue(rcpts: string[], body: string): Promise<QueueId[]> {
      return (await store.enqueue(request({ rcpts, body }))).map((i) => i.id)
    },
    async lease(domain: string, limit: number, leaseMs: number): Promise<{ id: QueueId; token: string }[]> {
      return (await store.lease(remote(domain), limit, leaseMs)).map((l) => {
        leases.set(l.token, l)
        return { id: l.item.id, token: l.token }
      })
    },
    async finish(token: string, how: 'complete' | 'defer'): Promise<void> {
      const l = leases.get(token) as Lease
      leases.delete(token)
      if (how === 'complete') await store.complete(l, l.item.rcpts.map(delivered))
      else await store.defer(l, Date.now(), l.item.rcpts.map(deferred))
    },
    /** Leases and completes until nothing is ready for `domain`; returns the ids this process completed. */
    async drain(domain: string): Promise<QueueId[]> {
      const done: QueueId[] = []
      for (;;) {
        const got = await store.lease(remote(domain), 3, 60_000)
        if (got.length === 0) return done
        for (const l of got) {
          await store.complete(l, l.item.rcpts.map(delivered))
          done.push(l.item.id)
        }
      }
    },
  }
}

export type HostOps = ReturnType<typeof hostOps>

export interface HostChannel {
  send(message: unknown): void
  on(event: 'message', listener: (message: never) => void): void
}

/** The host process: `node host.ts <module> <ref>`, ops and events over the IPC channel. */
export async function serveQueueHost(module: string, ref: string, channel: HostChannel): Promise<QueueStore> {
  const mod = (await import(pathToFileURL(path.resolve(module)).href)) as QueueHostModule
  const store = await mod.openQueue(ref, {
    clock: testClock(),
    onAttemptEnd: (item, end) => channel.send({ event: { id: item.id, event: end.event, attempt: end.attempt } }),
  })
  const ops = hostOps(store) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
  channel.on('message', async (m: { id: number; op: string; args: unknown[] }) => {
    try {
      channel.send({
        id: m.id,
        ok: true,
        result: await (ops[m.op] as (...a: unknown[]) => Promise<unknown>)(...m.args),
      })
    } catch (err) {
      channel.send({ id: m.id, ok: false, error: (err as Error).message })
    }
  })
  channel.send({ ready: true })
  return store
}

if (import.meta.main) {
  await serveQueueHost(process.argv[2] as string, process.argv[3] as string, process as unknown as HostChannel)
}
