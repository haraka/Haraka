import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { DnsRecord, DoctorReport, PlannedChange } from '../../src/admin-ui/onboard.ts'
import {
  cacheNote,
  elapsed,
  failureReason,
  pollDelay,
  retryNote,
  waitDone,
  waitRows,
  written,
} from '../../src/admin-ui/publish-wait.ts'

const record = (id: string, required = true): DnsRecord => ({
  id,
  type: 'TXT',
  name: 'example.test',
  value: 'v',
  ttl: 3600,
  purpose: '',
  required,
})
const change = (id: string, kind: PlannedChange['kind'], required = true): PlannedChange => ({
  id,
  kind,
  record: record(id, required),
  found: [],
  value: 'v',
  replaces: [],
  removes: [],
  reason: '',
})
/** `ok+` is a right record an independent resolver shows; plain `ok` is right on the name servers only. */
const report = (statuses: Record<string, string>, negativeTtl?: number): DoctorReport =>
  ({
    domain: 'example.test',
    checkedAt: '',
    ok: false,
    checks: Object.entries(statuses).map(([id, s]) => ({
      id,
      status: s.replace('+', ''),
      visible: s.endsWith('+'),
      found: [],
      message: '',
      required: true,
    })),
    ...(negativeTtl === undefined ? {} : { negativeTtl }),
  }) as DoctorReport

test('the publish wait: written records, their states, when it is done, backoff and the cache note', () => {
  const changes = [
    change('mx', 'conflict'),
    change('spf', 'create'),
    change('dkim:s1', 'update'),
    change('dmarc', 'unchanged'),
    change('autoconfig', 'create', false),
  ]
  const wrote = written(changes, new Set(['mx']))
  assert.deepEqual(
    wrote.map((c) => c.id),
    ['mx', 'spf', 'dkim:s1', 'autoconfig'],
  )
  assert.deepEqual(
    written(changes, new Set()).map((c) => c.id),
    ['spf', 'dkim:s1', 'autoconfig'],
  )
  const rows = waitRows(wrote, report({ mx: 'ok+', spf: 'ok', 'dkim:s1': 'warn+', autoconfig: 'missing' }))
  assert.deepEqual(
    rows.map((r) => `${r.label} ${r.state}`),
    ['MX visible', 'SPF published', 'DKIM (s1) visible', 'Autoconfig publishing'],
  )
  assert.equal(waitDone(rows, []), false)
  const visible = waitRows(wrote, report({ mx: 'ok+', spf: 'ok+', 'dkim:s1': 'ok+' }))
  // an optional record still on its way does not hold the wait; a certificate being ordered or waiting for DNS does
  const certificate = (status: 'waiting' | 'ordering' | 'issued' | 'failed') => [
    { name: 'autoconfig.example.test', status },
  ]
  assert.equal(waitDone(visible, certificate('failed')), true)
  assert.equal(waitDone(visible, certificate('issued')), true)
  assert.equal(waitDone(visible, certificate('ordering')), false)
  assert.equal(waitDone(visible, certificate('waiting')), false)

  assert.deepEqual([0, 1, 2, 3, 4, 9].map(pollDelay), [2000, 4000, 8000, 16000, 30000, 30000])
  assert.deepEqual([0, 65_400, 305_000, -5].map(elapsed), ['0:00', '1:05', '5:05', '0:00'])
  assert.match(cacheNote(report({}, 900)), /up to 15 minutes\.$/)
  assert.match(cacheNote(report({}, 60)), /up to 1 minute\.$/)
  assert.match(cacheNote(report({})), /until its TTL runs out/)
})

test('a failed certificate is told in plain words by the CA error name, with the next attempt', () => {
  const failed = (problem: string | undefined, retryAt = '2026-12-30T22:15:00.000Z') => ({
    name: 'autoconfig.example.test',
    status: 'failed' as const,
    error: 'raw',
    retryAt,
    ...(problem ? { problem } : {}),
  })
  assert.match(failureReason(failed('dns')), /not in DNS yet/)
  for (const problem of ['connection', 'unauthorized', 'incorrectResponse'])
    assert.match(failureReason(failed(problem)), /port 80/)
  assert.match(failureReason(failed('rateLimited')), /Try again after 2026-12-30 22:15 UTC/)
  assert.equal(failureReason(failed('serverInternal')), 'The certificate order failed.')
  assert.equal(failureReason(failed(undefined)), 'The certificate order failed.')
  assert.equal(retryNote(failed('dns')), 'The server tries again at 2026-12-30 22:15 UTC.')
  assert.equal(retryNote(failed('rateLimited')), null)
  assert.equal(retryNote({ name: 'x', status: 'waiting' }), null)
})
