import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { assertLogIds, LogCapture, marksFromChannels, writerSource } from '../../../../../tools/log-ids/index.ts'
import { type Sink, startSink, testCerts } from '../../../../../conformance/outbound/sink.ts'
import { waitFor } from '@haraka/testing'
import { enqueue, harness } from './support/harness.ts'

const sinks: Sink[] = []
after(() => Promise.all(sinks.map((s) => s.close())))

describe('log IDs (00 §3.2.14)', () => {
  it('every line of delivery, reuse, TLS, deferral and DSN carries the queue id of a started delivery', async () => {
    const s = await startSink({
      tls: { key: testCerts.key, cert: testCerts.cert },
      onRcpt: (to) => (to.startsWith('bad') ? { code: 550, enhanced: '5.1.1', lines: ['no'] } : undefined),
    })
    sinks.push(s)
    const source = writerSource('kernel')
    const capture = new LogCapture([source])
    const unmark = marksFromChannels(capture)
    const h = harness({
      zone: {
        'example.test': { MX: [{ exchange: 'mx.example.test', priority: 10 }] },
        'mx.example.test': { A: ['127.0.0.1'] },
        'src.test': { MX: [{ exchange: 'mx.example.test', priority: 10 }] },
      },
      ports: { '*': s.port },
      onLine: (l) => source.write(l),
      settings: { maxPerDestination: 1 },
    })
    await enqueue(h.store, { to: ['ok@example.test', 'bad@example.test'], txn: 'C9.1' })
    await enqueue(h.store, { to: ['two@example.test'] })
    h.runner.start()
    await waitFor(() => h.store.size === 0 && s.messages.length === 3, 'deliveries and the DSN')
    await h.close()
    unmark()
    capture.stop()
    assert.ok(capture.lines.length > 5)
    assert.ok(capture.lines.some((l) => l.includes('reusing connection')))
    assertLogIds(capture)
  })
})
