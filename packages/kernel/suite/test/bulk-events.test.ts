import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { createConfigLoader } from '@haraka/config/schema'
import { backupContributorsExtensionPoint, createBackupContributors } from 'haraka/backup'
import {
  createLogger,
  type DeliveryEvent,
  metricsServiceRef,
  ServiceRegistry,
  type TraceId,
  textSink,
} from 'haraka/core'
import { createFsQueueStore } from 'haraka/queue'
import { waitFor } from '@haraka/testing'
import type { ServiceContext } from 'haraka'
import { EventWal } from 'haraka/bulk-events'
import { suite } from '../src/index.ts'
import { bulkEventsService } from '../src/bulk-events-service.ts'
import { Registry } from '../../haraka/src/metrics.ts'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-suite-events-'))
after(() => fs.rm(tmp, { recursive: true, force: true }))

function context(events: Record<string, unknown>) {
  const lines: string[] = []
  const log = createLogger({ sinks: [textSink((l) => lines.push(l))], level: 'info' }, { scope: 'worker:0' })
  const config = createConfigLoader({ kind: 'objects', objects: { 'bulk-events': events }, env: false }, log)
  const services = new ServiceRegistry()
  const metrics = new Registry()
  services.provide(metricsServiceRef, metrics)
  return { ctx: { config, log, services, me: 'mx.test', root: tmp } as unknown as ServiceContext, lines, metrics }
}

const body = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(text))
      c.close()
    },
  })

const withBackupPoint = () => {
  const registry = new ServiceRegistry()
  registry.publish('haraka', backupContributorsExtensionPoint, createBackupContributors())
  return registry
}

describe('bulk-events service', () => {
  it('is a suite service', () => {
    assert.equal(typeof suite.boot?.(withBackupPoint())['bulk-events'], 'function')
  })

  it('without a sink records nothing and says so', async () => {
    const { ctx, lines } = context({})
    const svc = await bulkEventsService(ctx)
    assert.equal(svc.name, 'bulk-events')
    assert.equal(svc.drain, undefined)
    assert.ok(lines.some((l) => l.includes('configures no sink')))
  })

  it('exports what the queue accepts to an NDJSON file, from <dir>/<worker>', async () => {
    const { ctx, lines, metrics } = context({
      main: { dir: 'events', batch_wait: '10ms', types: 'queued' },
      file: { path: 'log/events.ndjson' },
    })
    const svc = await bulkEventsService(ctx)
    const queue = createFsQueueStore({ dir: path.join(tmp, 'queue') })
    await queue.opened
    try {
      const at = (a: string) => ({
        address: a,
        user: a.split('@')[0] as string,
        host: a.split('@')[1] as string,
        original: a,
        isNull: () => false,
        format: () => `<${a}>`,
      })
      const [item] = await queue.enqueue({
        traceId: 'tr' as TraceId,
        tenant: null,
        mailFrom: at('a@example.org'),
        mailParams: {},
        rcpts: [
          {
            address: at('b@example.net'),
            params: {},
            destination: { class: 'remote', domain: 'example.net', transport: 'smtp', relay: null },
          },
        ],
        notes: {},
        origin: { session: null, txn: null, remoteIp: null, auth: null },
        dsn: {},
        body: body('Message-ID: <x1@example.org>\r\nSubject: hi\r\n\r\nbody\r\n'),
      })
      const file = path.join(tmp, 'log', 'events.ndjson')
      const events = (await waitFor(async () => {
        const text = await fs.readFile(file, 'utf8').catch(() => '')
        return text
          ? text
              .trim()
              .split('\n')
              .map((l) => JSON.parse(l) as DeliveryEvent)
          : false
      }, 'the event in the file')) as DeliveryEvent[]
      assert.deepEqual(
        events.map((e) => [e.type, e.queueId, e.messageId, e.recipient]),
        [['queued', item?.id, '<x1@example.org>', 'b@example.net']],
      )
      assert.ok(lines.some((l) => l.includes('exporting delivery events to file')))
      await waitFor(
        async () => /haraka_events_sent_total\{sink="file"\} 1/.test(await metrics.render()),
        'the sent count',
      )
      assert.ok((await fs.readdir(path.join(tmp, 'events', '0'))).includes('cursor-file.json'))
    } finally {
      await svc.drain?.(100)
      await queue.close()
    }
  })

  it('refuses a webhook URL that is not https, and an unknown event type', async () => {
    await assert.rejects(
      bulkEventsService(context({ webhook: { url: 'http://hooks.example.com/' } }).ctx),
      /\[webhook\] url must be https/,
    )
    await assert.rejects(
      bulkEventsService(context({ main: { types: 'queued,opened' }, file: { path: 'x.ndjson' } }).ctx),
      /unknown type opened/,
    )
  })

  it('the first process ships the log of a worker index that no longer runs', async () => {
    const dir = path.join(tmp, 'orphans')
    const left = await EventWal.open({
      dir: path.join(dir, '4'),
      segmentBytes: 1 << 20,
      maxBytes: 1 << 20,
      fsyncMs: 0,
      readers: [],
    })
    left.append('{"id":"left-behind"}\n')
    await left.close()
    const { ctx, lines } = context({
      main: { dir: 'orphans', batch_wait: '10ms' },
      file: { path: 'log/orphans.ndjson' },
    })
    const svc = await bulkEventsService(ctx)
    try {
      const file = path.join(tmp, 'log', 'orphans.ndjson')
      await waitFor(
        async () => (await fs.readFile(file, 'utf8').catch(() => '')).includes('left-behind'),
        'the left event',
      )
      assert.ok(lines.some((l) => l.includes('shipping the event log of worker 4, which no longer runs')))
    } finally {
      await svc.drain?.(100)
    }
  })
})
