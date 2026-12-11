import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import fsp, { type FileHandle } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it, mock } from 'node:test'
import type { DeliveryEvent, EventBatch, EventSink, QueueId } from '#core'
import { waitFor } from '@haraka/testing'
import { type EventExporterOptions, startEventExporter } from '../../src/bulk-events/index.ts'
import { item, memoryLog, memoryMetrics, tempDir } from './support/index.ts'

/** A sink whose availability the test switches; it keeps every batch it took. */
class SwitchSink implements EventSink {
  readonly name: string
  up = true
  /** Takes the batch but fails the acknowledgement, as a receiver that stored it and then timed out. */
  loseAck = false
  readonly taken: DeliveryEvent[] = []
  calls = 0
  constructor(name = 'mem') {
    this.name = name
  }
  async send(batch: EventBatch) {
    this.calls++
    if (!this.up) throw new Error('connection refused')
    this.taken.push(...batch.events)
    if (this.loseAck) {
      this.loseAck = false
      throw new Error('timed out')
    }
  }
}

const delivered = (n: number) => ({
  item: item({ id: `Q${n}` as QueueId }),
  attempt: 1,
  messageId: '<m@x>',
  recipients: [{ address: `r${n}@example.net`, reply: { code: 250, lines: ['ok'] }, host: 'mx' }],
  ip: '192.0.2.1',
  site: null,
  source: null,
  pool: null,
})

describe('event exporter', () => {
  const dirs: { remove(): Promise<void> }[] = []
  after(() => Promise.all(dirs.map((d) => d.remove())))
  const start = async (sinks: EventSink[], over: Partial<EventExporterOptions> = {}) => {
    const t = await tempDir()
    dirs.push(t)
    const log = memoryLog()
    const metrics = memoryMetrics()
    const exporter = await startEventExporter({
      dir: `${t.dir}/0`,
      sinks,
      types: new Set(['queued', 'delivered', 'deferred', 'bounced', 'expired', 'dsn', 'fbl']),
      segmentBytes: 1 << 20,
      maxBytes: 1 << 24,
      fsyncMs: 5,
      batchMax: 500,
      batchBytes: 1 << 20,
      batchWaitMs: 5,
      retryMinMs: 5,
      retryMaxMs: 20,
      log,
      metrics,
      random: () => 1,
      ...over,
    })
    return { exporter, log, metrics }
  }

  it('records every channel it subscribes to and ships the events in order', async () => {
    const sink = new SwitchSink()
    const { exporter, metrics } = await start([sink])
    diagnostics_channel.channel('haraka:queue:queued').publish({ items: [item()], messageId: '<m@x>' })
    for (const t of ['delivered', 'deferred', 'bounced', 'expired'])
      diagnostics_channel.channel(`haraka:delivery:${t}`).publish({ ...delivered(1), nextAttemptAt: 0 })
    diagnostics_channel
      .channel('haraka:dsn:queued')
      .publish({ item: item(), action: 'failed', recipients: ['b@example.net'], messageId: null, queued: [] })
    diagnostics_channel.channel('haraka:fbl:report').publish({
      report: { feedbackType: 'abuse', recipients: ['c@example.net'], txn: null },
      tenant: null,
      session: 'S',
      txn: 'S.1',
    })
    await waitFor(() => sink.taken.length === 7, 'seven events shipped')
    await exporter.close(100)
    assert.deepEqual(
      sink.taken.map((e) => e.type),
      ['queued', 'delivered', 'deferred', 'bounced', 'expired', 'dsn', 'fbl'],
    )
    assert.equal(metrics.value('events_written_total', { type: 'delivered' }), 1)
    assert.equal(metrics.value('events_sent_total', { sink: 'mem' }), 7)
    assert.equal(metrics.value('events_backlog_bytes', { sink: 'mem' }), 0)
    // unsubscribed: nothing more is recorded
    diagnostics_channel.channel('haraka:delivery:delivered').publish(delivered(2))
    assert.equal(metrics.value('events_written_total', { type: 'delivered' }), 1)
  })

  it('subscribes only to the chosen types', async () => {
    const sink = new SwitchSink()
    const { exporter, metrics } = await start([sink], { types: new Set(['bounced']) })
    diagnostics_channel.channel('haraka:delivery:delivered').publish(delivered(1))
    diagnostics_channel.channel('haraka:delivery:bounced').publish(delivered(2))
    await waitFor(() => sink.taken.length === 1, 'the bounce shipped')
    await exporter.close(100)
    assert.equal(sink.taken[0]?.type, 'bounced')
    assert.equal(metrics.value('events_written_total', { type: 'delivered' }), 0)
  })

  it('records local deliveries of the chosen types', async () => {
    const sink = new SwitchSink()
    const { exporter } = await start([sink], { types: new Set(['delivered', 'bounced']) })
    const local = (type: string, address: string) =>
      diagnostics_channel.channel('haraka:delivery:local').publish({
        type,
        item: item({ destination: { class: 'local', domain: 'here.test', transport: 'store', relay: null } }),
        attempt: 1,
        messageId: null,
        recipients: [{ address, reply: { code: 250, lines: ['ok'] }, account: 'a1', mailbox: 'INBOX' }],
      })
    local('deferred', 'd@here.test')
    local('delivered', 'b@here.test')
    local('bounced', 'c@here.test')
    await waitFor(() => sink.taken.length === 2, 'two local events shipped')
    await exporter.close(100)
    assert.deepEqual(
      sink.taken.map((e) => [e.type, e.recipient, e.local?.mailbox]),
      [
        ['delivered', 'b@here.test', 'INBOX'],
        ['bounced', 'c@here.test', 'INBOX'],
      ],
    )
  })

  it('under a steady flow a batch that is not full still waits batchWait for company', async () => {
    const sizes: number[] = []
    const slow: EventSink = {
      name: 'slow',
      async send(batch) {
        sizes.push(batch.events.length)
        await new Promise((resolve) => setTimeout(resolve, 20))
      },
    }
    const { exporter } = await start([slow], { batchWaitMs: 150 })
    for (let n = 0; n < 100; n++) {
      diagnostics_channel.channel('haraka:delivery:delivered').publish(delivered(n))
      await new Promise((resolve) => setTimeout(resolve, 4))
    }
    await waitFor(() => sizes.reduce((a, b) => a + b, 0) === 100, 'every event shipped')
    await exporter.close(100)
    assert.ok(sizes.length <= 6, `${sizes.length} batches: ${sizes.join(',')}`)
  })

  it('a sink that is down builds a backlog, delivery goes on, and it catches up in order once back', async () => {
    const down = new SwitchSink('down')
    const ok = new SwitchSink('ok')
    down.up = false
    const { exporter, metrics, log } = await start([down, ok], { batchMax: 7 })
    for (let n = 0; n < 50; n++) diagnostics_channel.channel('haraka:delivery:delivered').publish(delivered(n))
    await waitFor(() => ok.taken.length === 50 && down.calls >= 3, 'the healthy sink done, the other retrying')
    assert.ok(exporter.backlog('down') > 0)
    assert.equal(metrics.value('events_backlog_bytes', { sink: 'down' }), 0, 'set once acknowledged')
    assert.ok(metrics.value('event_batches_failed_total', { sink: 'down' }) >= 3)
    assert.ok(
      log.lines.some((l) => l.level === 'warn' && /event sink down: connection refused; retrying in \d+ms/.test(l.msg)),
    )
    down.up = true
    await waitFor(() => down.taken.length === 50, 'the backlog shipped')
    await exporter.close(100)
    assert.deepEqual(
      down.taken.map((e) => e.recipient),
      ok.taken.map((e) => e.recipient),
    )
    assert.equal(exporter.backlog('down'), 0)
  })

  it('a batch whose acknowledgement was lost is sent again with the same event ids', async () => {
    const sink = new SwitchSink()
    sink.loseAck = true
    const { exporter } = await start([sink])
    for (let n = 0; n < 3; n++) diagnostics_channel.channel('haraka:delivery:delivered').publish(delivered(n))
    await waitFor(() => sink.taken.length >= 6, 'sent twice')
    await exporter.close(100)
    const ids = sink.taken.map((e) => e.id)
    assert.deepEqual(ids.slice(0, 3), ids.slice(3, 6))
    assert.equal(new Set(ids).size, 3)
  })

  it('a full log drops new events and counts them; once sent, the log takes events again', async () => {
    const sink = new SwitchSink()
    sink.up = false
    const { exporter, metrics } = await start([sink], { maxBytes: 1000 })
    for (let n = 0; n < 10; n++) diagnostics_channel.channel('haraka:delivery:delivered').publish(delivered(n))
    const kept = metrics.value('events_written_total', { type: 'delivered' })
    assert.ok(kept > 0 && kept < 10)
    assert.equal(metrics.value('events_dropped_total', { reason: 'full' }), 10 - kept)
    sink.up = true
    await waitFor(() => sink.taken.length === kept && exporter.wal.size === 0, 'the kept events shipped')
    diagnostics_channel.channel('haraka:delivery:delivered').publish(delivered(10))
    await waitFor(() => sink.taken.length === kept + 1, 'a new event taken and shipped')
    await exporter.close(100)
  })

  it('a failed write or a malformed message drops events, counted, logged at most once a minute', async () => {
    const sink = new SwitchSink()
    const { exporter, metrics, log } = await start([sink])
    const probe = await fsp.open(path.join(os.tmpdir(), `bulk-events-probe-${process.pid}`), 'w')
    const proto = Object.getPrototypeOf(probe) as { write: FileHandle['write'] }
    await probe.close()
    await fsp.rm(path.join(os.tmpdir(), `bulk-events-probe-${process.pid}`))
    const m = mock.method(proto, 'write', () => Promise.reject(new Error('disk gone')))
    try {
      diagnostics_channel.channel('haraka:delivery:delivered').publish(delivered(1))
      diagnostics_channel.channel('haraka:delivery:delivered').publish(delivered(2))
      await exporter.wal.flushed()
    } finally {
      m.mock.restore()
    }
    diagnostics_channel.channel('haraka:delivery:delivered').publish({ item: null })
    diagnostics_channel.channel('haraka:delivery:delivered').publish(delivered(3))
    await waitFor(() => sink.taken.length === 1, 'the third shipped')
    await exporter.close(100)
    assert.equal(metrics.value('events_dropped_total', { reason: 'error' }), 3)
    assert.deepEqual(
      log.lines.filter((l) => /event log write failed/.test(l.msg)).map((l) => l.msg),
      ['event log write failed; events are dropped while it fails'],
    )
  })

  it('close lets a batch in flight finish until the deadline, then aborts it', async () => {
    let release: (() => void) | null = null
    const slow: EventSink = {
      name: 'slow',
      send: (_b, signal) =>
        new Promise<void>((resolve, reject) => {
          release = resolve
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        }),
    }
    const { exporter } = await start([slow])
    diagnostics_channel.channel('haraka:delivery:delivered').publish(delivered(1))
    await waitFor(() => release !== null, 'in flight')
    const closing = exporter.close(10_000)
    ;(release as unknown as () => void)()
    await closing
    assert.equal(exporter.backlog('slow'), 0, 'acknowledged before the close')

    const stuck: EventSink = {
      name: 'stuck',
      send: (_b, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    }
    const second = await start([stuck])
    diagnostics_channel.channel('haraka:delivery:delivered').publish(delivered(1))
    await new Promise((r) => setTimeout(r, 30))
    await second.exporter.close(20)
    assert.ok(second.exporter.backlog('stuck') > 0, 'kept for the next start')
  })

  it('a batch read as close begins is left for the next start, not sent', async () => {
    let sends = 0
    const stuck: EventSink = {
      name: 'stuck',
      send: (_b, signal) => {
        sends++
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
      },
    }
    const { exporter } = await start([stuck])
    // close lands while the sink's next batch is being read: it has begun, and stopped the sinks, by the time the
    // read returns
    const read = exporter.wal.read.bind(exporter.wal)
    let closing: Promise<void> | undefined
    exporter.wal.read = async (...args: Parameters<typeof read>) => {
      const batch = await read(...args)
      if (batch !== null) {
        closing ??= exporter.close(20)
        await new Promise((r) => setImmediate(r))
      }
      return batch
    }
    diagnostics_channel.channel('haraka:delivery:delivered').publish(delivered(1))
    await waitFor(() => closing !== undefined, 'the close')
    await closing
    assert.equal(sends, 0)
    assert.ok(exporter.backlog('stuck') > 0, 'kept for the next start')
  })

  it('refuses a sink name unfit for a file name, and two sinks of one name', async () => {
    await assert.rejects(start([new SwitchSink('../x')]), /event sink name/)
    await assert.rejects(start([new SwitchSink('a'), new SwitchSink('a')]), /two event sinks named a/)
  })

  it('a damaged log line is skipped with an error instead of wedging the sink', async () => {
    const sink = new SwitchSink()
    const { exporter, log } = await start([sink])
    exporter.wal.append('{"broken\n')
    diagnostics_channel.channel('haraka:delivery:delivered').publish(delivered(1))
    await waitFor(() => sink.taken.length === 1, 'the good event shipped')
    await exporter.close(100)
    assert.ok(log.lines.some((l) => /event log line unreadable, skipped: \{"broken/.test(l.msg)))
  })
})
