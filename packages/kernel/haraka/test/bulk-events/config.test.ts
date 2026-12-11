import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import { createConfigLoader } from '@haraka/config/schema'
import { bulkEventsSchema, exporterSettings, sinksFromConfig } from '../../src/bulk-events/index.ts'
import { memoryLog } from './support/index.ts'

const log = memoryLog()
const load = async (ini: Record<string, unknown>) => {
  const config = createConfigLoader({ kind: 'objects', objects: { 'bulk-events': ini }, env: false }, log)
  return { config, cfg: (await config.load('bulk-events.ini', bulkEventsSchema)).current().value }
}
const fixture = (name: string) => path.join(import.meta.dirname, 'fixtures', name)

describe('bulk-events.ini', () => {
  it('defaults: every type, fsync on, no sink', async () => {
    const { config, cfg } = await load({})
    assert.deepEqual(await sinksFromConfig(cfg, { config, log, root: null }), [])
    const s = exporterSettings(cfg, '/srv/haraka', 3)
    assert.equal(s.dir, '/srv/haraka/queue/events/3')
    assert.deepEqual([...s.types], ['queued', 'delivered', 'deferred', 'bounced', 'expired', 'dsn', 'fbl'])
    assert.deepEqual(
      [s.fsyncMs, s.batchMax, s.batchWaitMs, s.retryMinMs, s.retryMaxMs],
      [1000, 500, 1000, 1000, 300_000],
    )
    assert.equal(exporterSettings((await load({ main: { fsync: false } })).cfg, null, 0).fsyncMs, 0)
    assert.deepEqual([cfg.webhook.gzip, cfg.s3.gzip, cfg.file.gzip], [false, true, false])
  })

  it('builds the webhook, S3, file and module sinks, in that order', async () => {
    const { config, cfg } = await load({
      main: { modules: fixture('sink-module.ts') },
      webhook: { url: 'https://hooks.example.com/ev', secret: 'k', allow: '10.0.0.0/8' },
      s3: {
        bucket: 'ev',
        endpoint: 'https://s3.example.com',
        access_key_id: 'a',
        secret_access_key: 's',
        session_token: 't',
      },
      file: { path: 'log/events.ndjson' },
    })
    const sinks = await sinksFromConfig(cfg, { config, log, root: '/srv/haraka' })
    assert.deepEqual(
      sinks.map((s) => s.name),
      ['webhook', 's3', 'file', 'kafka-root'],
    )
  })

  it('refuses an incomplete [s3], a module without createSink and an unknown type', async () => {
    const s3 = await load({ s3: { bucket: 'ev' } })
    await assert.rejects(sinksFromConfig(s3.cfg, { config: s3.config, log, root: null }), /\[s3\] needs endpoint/)
    const mod = await load({ main: { modules: fixture('not-a-sink.ts') } })
    await assert.rejects(sinksFromConfig(mod.cfg, { config: mod.config, log, root: null }), /exports no createSink/)
    assert.throws(
      () => exporterSettings({ ...s3.cfg, main: { ...s3.cfg.main, types: ['clicked'] } }, null, 0),
      /unknown type clicked/,
    )
  })
})
