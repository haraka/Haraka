import diagnostics_channel from 'node:diagnostics_channel'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  type DeliveryEvent,
  type DeliveryEventType,
  type EventBatch,
  type EventSink,
  HarakaError,
  type Logger,
  type Metrics,
} from '@haraka/core'
import type { DsnChannels, RecipientsEnded } from '@haraka/outbound'
import type { LocalRecipientsEnded, QueueChannels } from '@haraka/queue'
import type { FblChannels } from '@haraka/suppression'
import { dsnEvents, type EndedType, endedEvents, fblEvents, localEvents, queuedEvents } from './schema.ts'
import { EventWal } from './wal.ts'

export interface EventExporterOptions {
  /** This process's log directory: one per process, as each writes its own. */
  readonly dir: string
  readonly sinks: readonly EventSink[]
  readonly types: ReadonlySet<DeliveryEventType>
  readonly segmentBytes: number
  readonly maxBytes: number
  /** 0: never fsync. */
  readonly fsyncMs: number
  readonly batchMax: number
  readonly batchBytes: number
  /** How long the first event of a batch waits for more. */
  readonly batchWaitMs: number
  readonly retryMinMs: number
  readonly retryMaxMs: number
  readonly log: Logger
  readonly metrics?: Metrics
  readonly now?: () => number
  readonly random?: () => number
}

export interface EventExporter {
  readonly wal: EventWal
  /** Bytes `sink` has not acknowledged. */
  backlog(sink: string): number
  /** Stops recording, lets batches in flight finish until the deadline, then stops the sinks. */
  close(deadlineMs: number): Promise<void>
}

const SINK_NAME = /^[A-Za-z0-9_-]{1,64}$/
/**
 * The log's `writeMs`. Every worker writes its own log, so each write per interval is paid once per worker; a SIGKILL
 * loses at most this much more, a power loss at most `fsyncMs` more.
 */
const WRITE_MS = 100

/**
 * Event export: subscribes to the delivery channels of the chosen `types`, appends their events to the local WAL, and
 * ships each sink its batches in order, one at a time, with backoff; a batch counts as sent once the sink acknowledges
 * it (at least once). Delivery never waits on a sink: a sink that is down builds a backlog in the WAL, and a full WAL
 * drops new events (counted).
 */
export async function startEventExporter(o: EventExporterOptions): Promise<EventExporter> {
  const names = o.sinks.map((s) => s.name)
  for (const name of names) {
    if (!SINK_NAME.test(name)) throw new HarakaError('CONFIG_INVALID', `event sink name ${JSON.stringify(name)}`)
    if (names.indexOf(name) !== names.lastIndexOf(name))
      throw new HarakaError('CONFIG_INVALID', `two event sinks named ${name}`)
  }
  const wal: EventWal = await EventWal.open({
    dir: o.dir,
    segmentBytes: o.segmentBytes,
    maxBytes: o.maxBytes,
    fsyncMs: o.fsyncMs,
    writeMs: WRITE_MS,
    readers: names,
    onError: (err, lines) => failure(err, lines),
  })
  const now = o.now ?? Date.now
  const random = o.random ?? Math.random
  const log = o.log
  const written = o.metrics?.counter('events_written_total', 'Delivery events written to the export log', ['type'])
  const dropped = o.metrics?.counter('events_dropped_total', 'Delivery events not exported', ['reason'])
  const sent = o.metrics?.counter('events_sent_total', 'Delivery events a sink acknowledged', ['sink'])
  const failed = o.metrics?.counter('event_batches_failed_total', 'Event batches a sink failed to take', ['sink'])
  const backlog = o.metrics?.gauge('events_backlog_bytes', 'Exported event bytes a sink has not acknowledged', ['sink'])
  const walBytes = o.metrics?.gauge('events_log_bytes', 'Bytes of the event export log on disk')

  let loggedAt = Number.NEGATIVE_INFINITY
  function failure(err: Error, lost: number): void {
    dropped?.inc({ reason: 'error' }, lost)
    // a full disk fails every write: one line a minute says so
    if (now() - loggedAt < 60_000) return
    loggedAt = now()
    log.error('event log write failed; events are dropped while it fails', err)
  }
  const record = (make: () => readonly DeliveryEvent[]) => {
    let events: readonly DeliveryEvent[] = []
    try {
      events = make()
      if (events.length === 0) return
      if (!wal.append(events.map((e) => `${JSON.stringify(e)}\n`).join(''))) {
        dropped?.inc({ reason: 'full' }, events.length)
        return
      }
    } catch (err) {
      // a subscriber that throws takes the publishing process down (diagnostics_channel), so nothing leaves here
      failure(err as Error, events.length || 1)
      return
    }
    written?.inc({ type: (events[0] as DeliveryEvent).type }, events.length)
    walBytes?.set(wal.size)
  }

  const subscriptions: [string, (m: unknown) => void][] = []
  if (o.types.has('queued'))
    subscriptions.push([
      'haraka:queue:queued',
      (m) => record(() => queuedEvents(m as QueueChannels['haraka:queue:queued'], now())),
    ])
  const ended = ['delivered', 'deferred', 'bounced', 'expired'] as const satisfies readonly EndedType[]
  for (const type of ended) {
    if (o.types.has(type))
      subscriptions.push([
        `haraka:delivery:${type}`,
        (m) => record(() => endedEvents(type, m as RecipientsEnded, now())),
      ])
  }
  if (ended.some((t) => o.types.has(t)))
    subscriptions.push([
      'haraka:delivery:local',
      (m) => {
        if (o.types.has((m as LocalRecipientsEnded).type)) record(() => localEvents(m as LocalRecipientsEnded, now()))
      },
    ])
  if (o.types.has('dsn'))
    subscriptions.push([
      'haraka:dsn:queued',
      (m) => record(() => dsnEvents(m as DsnChannels['haraka:dsn:queued'], now())),
    ])
  if (o.types.has('fbl'))
    subscriptions.push([
      'haraka:fbl:report',
      (m) => record(() => fblEvents(m as FblChannels['haraka:fbl:report'], now())),
    ])
  for (const [name, fn] of subscriptions) diagnostics_channel.subscribe(name, fn)

  const stop = new AbortController()
  const inflight = new Set<Promise<void>>()
  const pause = (ms: number) => sleep(ms, undefined, { signal: stop.signal }).catch(() => undefined)
  const ship = async (sink: EventSink) => {
    let failures = 0
    while (!stop.signal.aborted) {
      try {
        const batch = await wal.read(sink.name, o.batchMax, o.batchBytes)
        if (batch === null) {
          await wal.wait(stop.signal)
          await pause(o.batchWaitMs)
          continue
        }
        // close stopped the sinks during the read: a send now would start after its deadline and never be aborted
        if (stop.signal.aborted) return
        const sending = sink.send(parse(batch.ndjson, log), stop.signal)
        inflight.add(sending)
        try {
          await sending
        } finally {
          inflight.delete(sending)
        }
        await wal.ack(sink.name, batch.end)
        failures = 0
        sent?.inc({ sink: sink.name }, batch.count)
        backlog?.set(wal.backlog(sink.name), { sink: sink.name })
        walBytes?.set(wal.size)
        // under a steady flow the next batch would hold only what arrived during this send: a request, a cursor write
        // and an fsync for a handful of events
        if (!batch.more) await pause(o.batchWaitMs)
      } catch (err) {
        if (stop.signal.aborted) return
        failures++
        failed?.inc({ sink: sink.name })
        const delay = Math.min(o.retryMaxMs, o.retryMinMs * 2 ** (failures - 1)) * (0.5 + random() / 2)
        log.warn(`event sink ${sink.name}: ${(err as Error).message}; retrying in ${Math.round(delay)}ms`)
        await pause(delay)
      }
    }
  }
  for (const sink of o.sinks) backlog?.set(wal.backlog(sink.name), { sink: sink.name })
  walBytes?.set(wal.size)
  const loops = o.sinks.map(ship)

  return {
    wal,
    backlog: (sink) => wal.backlog(sink),
    async close(deadlineMs) {
      for (const [name, fn] of subscriptions) diagnostics_channel.unsubscribe(name, fn)
      let timer: NodeJS.Timeout | undefined
      const late = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, deadlineMs)
      })
      await Promise.race([Promise.allSettled([...inflight]), late])
      clearTimeout(timer)
      stop.abort()
      await Promise.all(loops)
      for (const sink of o.sinks) await sink.close?.()
      await wal.close()
    },
  }
}

/** A batch from log lines; a line that does not parse (a damaged disk) is left out with an error, so it cannot wedge a sink. */
function parse(ndjson: string, log: Logger): EventBatch {
  const events: DeliveryEvent[] = []
  let clean = true
  for (const line of ndjson.split('\n')) {
    if (line === '') continue
    try {
      events.push(JSON.parse(line) as DeliveryEvent)
    } catch {
      clean = false
      log.error(`event log line unreadable, skipped: ${line.slice(0, 80)}`)
    }
  }
  return { events, ndjson: clean ? ndjson : events.map((e) => `${JSON.stringify(e)}\n`).join('') }
}
