import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import { after, describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import type { OutboundTransport, QueueItem } from '#queue'
import type { DsnChannels, OutboundChannels, RecipientsEnded } from '../../src/outbound/index.ts'
import { type Sink, startSink } from '../../../../../conformance/outbound/sink.ts'
import { enqueue, harness } from './support/harness.ts'

const zone = {
  'example.test': { MX: [{ exchange: 'mx.example.test', priority: 10 }] },
  'mx.example.test': { A: ['127.0.0.1'] },
  'src.test': { MX: [{ exchange: 'mx.src.test', priority: 10 }] },
  'mx.src.test': { A: ['127.0.0.1'] },
}

type Seen = { channel: string; msg: RecipientsEnded & Partial<{ nextAttemptAt: number }> }
const names = ['delivered', 'deferred', 'bounced', 'expired'].map((n) => `haraka:delivery:${n}`)

function listen() {
  const seen: Seen[] = []
  const dsns: DsnChannels['haraka:dsn:queued'][] = []
  const fns = names.map(
    (channel) => [channel, (m: unknown) => void seen.push({ channel, msg: m as Seen['msg'] })] as const,
  )
  const onDsn = (m: unknown) => void dsns.push(m as DsnChannels['haraka:dsn:queued'])
  for (const [c, fn] of fns) diagnostics_channel.subscribe(c, fn)
  diagnostics_channel.subscribe('haraka:dsn:queued', onDsn)
  return {
    seen,
    dsns,
    stop() {
      for (const [c, fn] of fns) diagnostics_channel.unsubscribe(c, fn)
      diagnostics_channel.unsubscribe('haraka:dsn:queued', onDsn)
    },
  }
}

const brief = (s: Seen) => [
  s.channel.slice('haraka:delivery:'.length),
  s.msg.recipients.map((r) => `${r.address} ${r.reply.code} ${r.host}${r.category ? ` ${r.category}` : ''}`).join(','),
]

describe('runner: recipient outcome channels', () => {
  const sinks: Sink[] = []
  after(() => Promise.all(sinks.map((s) => s.close())))

  it('publishes delivered, bounced and deferred recipients with the Message-ID, and the DSN', async () => {
    const sink = await startSink({
      onRcpt: (to) =>
        to.startsWith('bad')
          ? { code: 550, enhanced: '5.1.1', lines: ['no such user'] }
          : to.startsWith('later')
            ? { code: 451, enhanced: '4.2.0', lines: ['try later'] }
            : undefined,
    })
    sinks.push(sink)
    const l = listen()
    const ends: OutboundChannels['haraka:delivery:end'][] = []
    const onEnd = (m: unknown) => void ends.push(m as OutboundChannels['haraka:delivery:end'])
    diagnostics_channel.subscribe('haraka:delivery:end', onEnd)
    const h = harness({ zone, ports: { '*': sink.port } })
    const [item] = await enqueue(h.store, { to: ['ok@example.test', 'bad@example.test', 'later@example.test'] })
    h.runner.start()
    await waitFor(() => l.seen.length >= 3 && l.dsns.length >= 1, 'outcomes and the bounce DSN')
    const stored = await h.store.get(item?.id as QueueItem['id'])
    await h.close()
    l.stop()
    diagnostics_channel.unsubscribe('haraka:delivery:end', onEnd)
    const first = l.seen.filter((s) => s.msg.item.id === item?.id && s.msg.attempt === 1)
    assert.deepEqual(first.map(brief).sort(), [
      ['bounced', 'bad@example.test 550 mx.example.test invalid_recipient'],
      ['deferred', 'later@example.test 451 mx.example.test transient'],
      ['delivered', 'ok@example.test 250 mx.example.test'],
    ])
    assert.deepEqual(
      stored?.rcpts.map((r) => [r.address.address, r.status, r.category]),
      [
        ['ok@example.test', 'delivered', undefined],
        ['bad@example.test', 'bounced', 'invalid_recipient'],
        ['later@example.test', 'deferred', 'transient'],
      ],
    )
    assert.deepEqual(ends.find((e) => e.queue === item?.id)?.failures, {
      bounced: { invalid_recipient: 1 },
      deferred: { transient: 1 },
    })
    for (const s of first) {
      assert.equal(s.msg.messageId, '<m1@src.test>')
      assert.equal(s.msg.ip, '127.0.0.1')
      assert.equal(s.msg.site, null)
      assert.equal(s.msg.source, null)
      assert.equal(s.msg.pool, null)
    }
    assert.ok((first.find((s) => s.channel.endsWith('deferred'))?.msg.nextAttemptAt ?? 0) > Date.now() - 1000)
    const dsn = l.dsns[0] as DsnChannels['haraka:dsn:queued']
    assert.deepEqual(
      [dsn.item.id, dsn.action, dsn.recipients, dsn.messageId],
      [item?.id, 'failed', ['bad@example.test'], '<m1@src.test>'],
    )
    assert.equal(dsn.queued[0]?.destination.class, 'dsn')
  })

  it('takes the Message-ID from the body as the transport sends it, without opening the body again', async () => {
    const sink = await startSink()
    sinks.push(sink)
    const l = listen()
    const h = harness({ zone, ports: { '*': sink.port } })
    const [item] = await enqueue(h.store, { to: ['ok@example.test'] })
    let opened = 0
    const body = h.store.body.bind(h.store)
    h.store.body = (...args) => {
      opened++
      return body(...args)
    }
    h.runner.start()
    await waitFor(() => l.seen.some((s) => s.msg.item.id === item?.id), 'the outcome')
    await h.close()
    l.stop()
    assert.equal(l.seen.find((x) => x.msg.item.id === item?.id)?.msg.messageId, '<m1@src.test>')
    assert.equal(opened, 1, 'one read of the queued body: the delivery')
  })

  it('publishes recipients out of queue lifetime as expired, not bounced', async () => {
    const sink = await startSink({ onRcpt: () => ({ code: 451, enhanced: '4.2.0', lines: ['try later'] }) })
    sinks.push(sink)
    const l = listen()
    const h = harness({ zone, ports: { '*': sink.port }, settings: { maxAgeMs: 1 } })
    const [item] = await enqueue(h.store, { to: ['slow@example.test'] })
    h.runner.start()
    await waitFor(() => l.seen.some((s) => s.msg.item.id === item?.id), 'the outcome')
    await h.close()
    l.stop()
    const mine = l.seen.filter((s) => s.msg.item.id === item?.id)
    assert.deepEqual(mine.map(brief), [['expired', 'slow@example.test 550 mx.example.test transient']])
    assert.equal(mine[0]?.msg.recipients[0]?.reply.enhanced, '5.4.7')
  })

  it('publishes a crashed attempt as deferred with the internal error', async () => {
    const l = listen()
    const thrower: OutboundTransport = {
      name: 'thrower',
      deliver() {
        throw new Error('boom')
      },
    }
    const h = harness({ zone, transports: [thrower] })
    const [item] = await enqueue(h.store, { to: ['x@example.test'], destination: { transport: 'thrower' } })
    h.runner.start()
    await waitFor(() => l.seen.some((s) => s.msg.item.id === item?.id), 'the outcome')
    await h.close()
    l.stop()
    const s = l.seen.find((x) => x.msg.item.id === item?.id) as Seen
    assert.deepEqual(brief(s), ['deferred', 'x@example.test 451 null transient'])
    assert.equal(s.msg.messageId, '<m1@src.test>')
  })

  it('names the MX site, egress source and pool under traffic shaping', async () => {
    const sink = await startSink()
    sinks.push(sink)
    const l = listen()
    const h = harness({
      zone,
      ports: { '*': sink.port },
      shaping: { sources: { a: { address: '127.0.0.1', ehlo: 'a.out.test' } } },
    })
    const [item] = await enqueue(h.store, { to: ['ok@example.test'] })
    h.runner.start()
    await waitFor(() => l.seen.some((s) => s.msg.item.id === item?.id), 'the outcome')
    await h.close()
    l.stop()
    const s = l.seen.find((x) => x.msg.item.id === item?.id) as Seen
    assert.deepEqual(
      [s.channel, s.msg.site, s.msg.source, s.msg.pool],
      ['haraka:delivery:delivered', 'mx:mx.example.test', 'a', 'default'],
    )
  })

  it('an unreadable body costs the event its Message-ID, not the attempt its record', async () => {
    const l = listen()
    const lines: string[] = []
    const thrower: OutboundTransport = {
      name: 'thrower',
      deliver() {
        throw new Error('boom')
      },
    }
    const h = harness({ zone, transports: [thrower], onLine: (line) => void lines.push(line) })
    const [item] = await enqueue(h.store, { to: ['x@example.test'], destination: { transport: 'thrower' } })
    h.store.body = () => Promise.reject(new Error('gone'))
    h.runner.start()
    await waitFor(() => l.seen.some((s) => s.msg.item.id === item?.id), 'the outcome')
    await h.close()
    l.stop()
    assert.equal(l.seen.find((x) => x.msg.item.id === item?.id)?.msg.messageId, null)
    assert.ok(lines.some((x) => x.includes(`Message-ID of ${item?.id} unread: gone`)))
  })
})
