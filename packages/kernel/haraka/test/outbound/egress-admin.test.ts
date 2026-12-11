import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createTestKernel } from '@haraka/testing'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import {
  compileShaping,
  egressAdmin,
  MAX_MANUAL_OVERRIDES,
  MemoryShapingCoordinator,
  TrafficShaper,
} from '../../src/outbound/index.ts'

const log = createTestKernel({ hooks: {}, plugins: [] }).log

describe('egressAdmin', () => {
  it('bounds the live operator overrides, while one may still be replaced', async () => {
    const backend = new MemoryShapingCoordinator(() => 0)
    const shaper = new TrafficShaper({
      dns: zoneResolver({}),
      shaping: compileShaping([{ version: 1, sources: { a: {} } }]),
      backend,
      now: () => 0,
      log,
    })
    const e = egressAdmin({ shaper: () => shaper, backend, relay: (d) => d, now: () => 0 })
    for (let i = 0; i < MAX_MANUAL_OVERRIDES; i++)
      await e.setOverride({ action: 'suspend', source: 'a', site: `s${i}`, duration: '1h' })
    await assert.rejects(
      e.setOverride({ action: 'suspend', source: 'a', site: 'one-more', duration: '1h' }),
      /at most 1000 operator overrides/,
    )
    await e.setOverride({ action: 'suspend', source: 'a', site: 's0', duration: '2h' })
    backend.report({
      rule: 'default/0',
      action: 'suspend_source',
      source: 'a',
      site: 'g',
      threshold: 1,
      windowMs: 1000,
      durationMs: 1000,
      set: {},
      text: '554 listed',
      startedAt: Date.now(),
    })
    assert.equal(await e.clearOverride('admin:suspend|a|s1'), true)
    await e.quarantine('a', { reason: 'SBL' })
    assert.equal(await e.restore('a'), 2, "the automation's quarantine ends too")
    shaper.close()
    backend.close()
  })
})
