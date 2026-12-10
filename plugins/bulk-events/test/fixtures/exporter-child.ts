import diagnostics_channel from 'node:diagnostics_channel'
import type { QueueId } from '@haraka/core'
import { createLogger } from '@haraka/core'
import { addressList } from '@haraka/core/public-net'
import { startEventExporter, webhookSink } from '../../src/index.ts'
import { item } from '../support/index.ts'

/** A process exporting to a webhook: `<dir> <url> <count>` publishes `count` delivered events first; 0 only ships. */
const [dir, url, count] = process.argv.slice(2) as [string, string, string]
const exporter = await startEventExporter({
  dir,
  sinks: [webhookSink({ name: 'hook', url, secret: 'k', timeoutMs: 60_000, allow: addressList(['127.0.0.0/8']) })],
  types: new Set(['delivered']),
  segmentBytes: 4096,
  maxBytes: 1 << 24,
  fsyncMs: 5,
  batchMax: 10,
  batchBytes: 1 << 20,
  batchWaitMs: 1,
  retryMinMs: 10,
  retryMaxMs: 50,
  log: createLogger({ sinks: [], level: 'error' }, { scope: 'boot' }),
})
const channel = diagnostics_channel.channel('haraka:delivery:delivered')
for (let n = 0; n < Number(count); n++) {
  channel.publish({
    item: item({ id: `Q${n}` as QueueId }),
    attempt: 1,
    messageId: null,
    recipients: [{ address: `r${n}@example.net`, reply: { code: 250, lines: ['ok'] }, host: 'mx' }],
    ip: null,
    site: null,
    source: null,
    pool: null,
  })
}
process.send?.({ ready: true })
process.on('disconnect', () => void exporter.close(0).then(() => process.exit(0)))
