import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import type { QueueItem } from '#queue'
import { type Sink, startSink } from '../../../../../conformance/outbound/sink.ts'
import { basePolicy, readHeaderBlock, tlsRequiredNo } from '../../src/outbound/index.ts'
import { waitFor } from '@haraka/testing'
import { enqueue, harness, message } from './support/harness.ts'

const stream = (s: string, chunk = 5) => {
  let i = 0
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (i >= s.length) return c.close()
      c.enqueue(Buffer.from(s.slice(i, i + chunk)))
      i += chunk
    },
  })
}

describe('TLS-Required: No (RFC 8689 §5)', () => {
  it('reads the header block and finds the field, folded or not, in any case', async () => {
    assert.equal(await readHeaderBlock(stream('A: 1\r\nB: 2\r\n\r\nbody')), 'A: 1\r\nB: 2')
    assert.equal(await readHeaderBlock(stream('A: 1\nB: 2\n\nbody')), 'A: 1\nB: 2')
    assert.equal(await readHeaderBlock(stream('A: 1')), 'A: 1')
    assert.equal((await readHeaderBlock(stream('X: '.padEnd(100, 'x')), 10)).length >= 10, true)
    assert.ok(tlsRequiredNo('Subject: x\r\nTLS-Required: No'))
    assert.ok(tlsRequiredNo('tls-required:no\r\nX: y'))
    assert.ok(tlsRequiredNo('TLS-Required:\r\n No'))
    assert.ok(!tlsRequiredNo('TLS-Required: Yes'))
    assert.ok(!tlsRequiredNo('X-TLS-Required: No'))
    assert.ok(!tlsRequiredNo('Subject: TLS-Required: No please'))
  })

  it('waives MTA-STS, but never REQUIRETLS', () => {
    const settings = { mode: 'opportunistic' as const, verifyDomains: [], noTlsDomains: [], mtaSts: true }
    const sts = { id: '1', mode: 'enforce' as const, mx: ['mx.x'], maxAge: 60, fetchedAt: 0, text: [] }
    const waived = basePolicy('x.test', settings, sts, false, true)
    assert.deepEqual(
      [waived.mode, waived.source, waived.mtaSts, waived.fallbackToCleartext],
      ['opportunistic', 'tls-required:no', undefined, true],
    )
    assert.equal(basePolicy('x.test', settings, sts, true, true).mode, 'mta-sts')
    // the waiver is recorded even without an MTA-STS policy: the transport skips DANE on it
    assert.equal(basePolicy('x.test', settings, null, false, true).source, 'tls-required:no')
    assert.equal(basePolicy('x.test', settings, null, false, false).source, 'config:outbound.ini')
  })

  const sinks: Sink[] = []
  after(() => Promise.all(sinks.map((s) => s.close())))

  it('delivers to an MX the MTA-STS policy does not list when the message says TLS-Required: No', async () => {
    const s = await startSink()
    sinks.push(s)
    const zone = {
      'evil.test': { MX: [{ exchange: 'mx.evil.test', priority: 1 }] },
      '_mta-sts.evil.test': { TXT: ['v=STSv1; id=1'] },
      'mx.evil.test': { A: ['127.0.0.1'] },
    }
    const POLICY = 'version: STSv1\nmode: enforce\nmx: mx.elsewhere.test\nmax_age: 600\n'
    const h = harness({
      zone,
      ports: { '*': s.port },
      stsFetch: async () => POLICY,
      settings: { retryScheduleMs: [60_000] },
    })
    await enqueue(h.store, { to: ['a@evil.test'], body: `TLS-Required: No\r\n${message('waived')}` })
    const [held] = await enqueue(h.store, { to: ['b@evil.test'] })
    h.runner.start()
    await waitFor(() => s.messages.length === 1 && h.runner.counts.deferred === 1, 'one delivered, one deferred')
    assert.match(s.messages[0]?.body.toString() ?? '', /Subject: waived/)
    assert.equal((await h.store.get((held as QueueItem).id))?.rcpts[0]?.lastReply?.enhanced, '4.7.5')
    await h.close()
  })
})
