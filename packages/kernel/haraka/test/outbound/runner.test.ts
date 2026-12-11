import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import { after, describe, it } from 'node:test'
import type { OutboundChannels } from '../../src/outbound/index.ts'
import { type Sink, startSink } from '../../../../../conformance/outbound/sink.ts'
import { waitFor } from '@haraka/testing'
import { enqueue, harness } from './support/harness.ts'

const zone = (extra = {}) => ({
  'example.test': { MX: [{ exchange: 'mx.example.test', priority: 10 }] },
  'mx.example.test': { A: ['127.0.0.1'] },
  'src.test': { MX: [{ exchange: 'mx.src.test', priority: 10 }] },
  'mx.src.test': { A: ['127.0.0.1'] },
  ...extra,
})

describe('runner: delivery end to end', () => {
  const sinks: Sink[] = []
  after(() => Promise.all(sinks.map((s) => s.close())))

  it('publishes each attempt with its results by outcome, the provider group, and its timings', async () => {
    const ends: OutboundChannels['haraka:delivery:end'][] = []
    const starts: OutboundChannels['haraka:delivery:start'][] = []
    const onEnd = (m: unknown) => void ends.push(m as OutboundChannels['haraka:delivery:end'])
    const onStart = (m: unknown) => void starts.push(m as OutboundChannels['haraka:delivery:start'])
    diagnostics_channel.subscribe('haraka:delivery:end', onEnd)
    diagnostics_channel.subscribe('haraka:delivery:start', onStart)
    const sink = await startSink({
      onRcpt: (to) => (to.startsWith('bad') ? { code: 550, enhanced: '5.1.1', lines: ['no such user'] } : undefined),
    })
    sinks.push(sink)
    const h = harness({
      zone: zone({
        'gmail.com': { MX: [{ exchange: 'gmail-smtp-in.l.google.com', priority: 10 }] },
        'gmail-smtp-in.l.google.com': { A: ['127.0.0.1'] },
        'retry.test': { MX: [{ exchange: 'mx.retry.test', priority: 10 }] },
        'mx.retry.test': { A: ['127.0.0.1'] },
      }),
      ports: { '*': sink.port },
    })
    const items = await enqueue(h.store, { to: ['ok@example.test', 'bad@example.test', 'x@gmail.com'] })
    h.runner.start()
    // the third attempt is the bounce DSN for bad@, on its way back to src.test
    await waitFor(() => ends.length >= 3, 'the attempts and the bounce DSN to end')
    await h.close()
    diagnostics_channel.unsubscribe('haraka:delivery:end', onEnd)
    diagnostics_channel.unsubscribe('haraka:delivery:start', onStart)
    const of = (domain: string) => starts.findIndex((s) => s.destination.domain === domain)
    assert.ok(of('example.test') >= 0 && of('gmail.com') >= 0)
    for (const domain of ['example.test', 'gmail.com']) {
      const s = starts[of(domain)]
      assert.ok(s && items.some((i) => i.id === s.queue) && s.traceId === 'trace-1', `${domain} started`)
    }
    const byQueue = new Map(ends.map((e) => [e.queue, e]))
    const summary = (domain: string) => {
      const s = starts[of(domain)] as OutboundChannels['haraka:delivery:start']
      const e = byQueue.get(s.queue) as OutboundChannels['haraka:delivery:end']
      return [e.attempt, e.provider, e.results, e.durationMs >= 0, e.queuedMs >= 0]
    }
    assert.deepEqual(summary('example.test'), [
      1,
      'other',
      { delivered: 1, bounced: 1, deferred: 0, delayed: 0 },
      true,
      true,
    ])
    assert.deepEqual(summary('gmail.com'), [
      1,
      'google',
      { delivered: 1, bounced: 0, deferred: 0, delayed: 0 },
      true,
      true,
    ])
  })

  it('delivers a message to the MX and completes the item', async () => {
    const sink = await startSink()
    sinks.push(sink)
    const h = harness({ zone: zone(), ports: { '*': sink.port } })
    await enqueue(h.store, { to: ['b@example.test', 'c@example.test'] })
    h.runner.start()
    await waitFor(() => h.store.size === 0, 'delivery')
    await h.close()
    assert.equal(sink.messages.length, 1)
    assert.deepEqual(sink.messages[0]?.to, ['b@example.test', 'c@example.test'])
    assert.match(sink.messages[0]?.body.toString() ?? '', /\r\n\.leading dot\r\n/)
    assert.equal(h.runner.counts.delivered, 1)
  })
})
