import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { definePluginFor } from '@haraka/core'
import type { DeliveryCtx, OutboundHooks, OutboundTransport, QueueItem } from '@haraka/queue'
import { type Sink, startSink } from '../../../../conformance/outbound/sink.ts'
import { waitFor } from '@haraka/testing'
import { enqueue, harness } from './support/harness.ts'

const definePlugin = definePluginFor<OutboundHooks>()
const sinks: Sink[] = []
after(() => Promise.all(sinks.map((s) => s.close())))
const zone = {
  'example.test': { MX: [{ exchange: 'mx.example.test', priority: 10 }] },
  'mx.example.test': { A: ['127.0.0.1'] },
  'src.test': { A: ['127.0.0.1'] },
}

describe('runner details', () => {
  it('binds the original txn id and tenant to delivery logs; a DSN carries ORCPT', async () => {
    const s = await startSink({
      onRcpt: (to) => (to.startsWith('bad') ? { code: 550, enhanced: '5.1.1', lines: ['no'] } : undefined),
    })
    sinks.push(s)
    const seen: object[] = []
    const spy = definePlugin({
      name: 'spy',
      hooks: { bounce: (ctx) => void seen.push((ctx as DeliveryCtx<unknown>).log.context) },
    })
    const h = harness({ zone, ports: { '*': s.port }, plugins: [spy] })
    await enqueue(h.store, {
      to: ['bad@example.test'],
      txn: 'C1.1',
      tenant: 'acme',
      rcptParams: { ORCPT: 'rfc822;Bad@Example.test' },
    })
    h.runner.start()
    await waitFor(() => s.messages.length === 1, 'DSN')
    await h.close()
    assert.deepEqual(seen[0], {
      scope: 'worker:0',
      queue_id: (seen[0] as { queue_id: string }).queue_id,
      trace_id: 'trace-1',
      txn_id: 'C1.1',
      tenant: 'acme',
      origin: 'spy',
    })
    assert.match(s.messages[0]?.body.toString() ?? '', /Original-Recipient: rfc822; Bad@Example\.test/)
    const lines = h.kit.lines.map((l) => JSON.parse(l)).filter((l) => l.origin === 'outbound')
    assert.ok(lines.length > 0)
    assert.ok(
      lines.every((l) => l.queue_id),
      JSON.stringify(lines),
    )
  })

  it('a crash that throws a non-Error still defers, with the default delay when the schedule is empty', async () => {
    const thrower: OutboundTransport = {
      name: 'thrower',
      deliver: async () => {
        throw 'a string'
      },
    }
    const h = harness({ zone, transports: [thrower], settings: { retryScheduleMs: [], quarantineAfterCrashes: 1 } })
    const [q] = await enqueue(h.store, { to: ['x@example.test'], destination: { transport: 'thrower' } })
    h.runner.start()
    await waitFor(async () => (await h.store.get((q as QueueItem).id))?.quarantined !== undefined, 'quarantine')
    await h.close()
    const item = (await h.store.get((q as QueueItem).id)) as QueueItem
    assert.match(item.quarantined?.reason as string, /a string/)
    assert.ok(item.nextAttemptAt - Date.now() > 50_000)
  })

  it('a kick during a lease round leads to one more round', async () => {
    const s = await startSink()
    sinks.push(s)
    const h = harness({ zone, ports: { '*': s.port } })
    h.runner.start()
    const dest = { class: 'remote', domain: 'example.test', transport: 'smtp', relay: null } as const
    await enqueue(h.store, { to: ['a@example.test'] })
    h.runner.kick(dest)
    h.runner.kick(dest)
    h.runner.kick(dest)
    await waitFor(() => h.store.size === 0, 'an empty queue')
    await h.close()
  })
})
