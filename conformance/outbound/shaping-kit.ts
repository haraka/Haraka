import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createLogger } from '@haraka/core'
import type { ShapingEvent, ShapingOverride } from '@haraka/outbound'
import type { ClusterShapingBackend, ClusterShapingOptions } from '@haraka/shaping-cluster'
import { waitFor } from '@haraka/testing'

/** One cluster's shared state (a schema, a key prefix), fresh for each test. */
export interface ShapingCluster {
  /** Another host's backend on this state. */
  backend(options: ClusterShapingOptions): ClusterShapingBackend
  /** Overrides held in the store, ended ones included. */
  stored(): Promise<number>
  /** Reports `event` `threshold` times from another OS process. */
  fromAnotherProcess(event: ShapingEvent): Promise<void>
  /** Has the server close every client connection. */
  dropConnections(): Promise<void>
  destroy(): Promise<void>
}

export interface ShapingStoreTarget {
  cluster(): Promise<ShapingCluster>
  /** A backend whose server does not answer. */
  unreachable(options: ClusterShapingOptions): ClusterShapingBackend
}

export const shapingEvent = (o: Partial<ShapingEvent> = {}): ShapingEvent => ({
  rule: 'site:google/0',
  action: 'throttle',
  source: 'ip1',
  site: 'google',
  threshold: 3,
  windowMs: 60_000,
  durationMs: 600_000,
  set: { maxConnections: 1 },
  text: '421 4.7.28 slow down',
  startedAt: 0,
  ...o,
})

const scopes = (o: readonly ShapingOverride[]) => o.map((x) => [x.site, x.source, x.triggers])
const held = (b: ClusterShapingBackend) => (b.overrides().length ? true : undefined)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function recorder() {
  const lines: string[] = []
  const log = createLogger(
    { sinks: [{ format: 'json', write: (r) => void lines.push(`${r.level} ${r.msg}`) }], level: 'debug' },
    { scope: 'boot' },
  )
  return { lines, log }
}

/** The behaviour every `ShapingStore` behind `ClusterShapingBackend` must show unchanged. */
export function shapingStoreConformance(name: string, target: ShapingStoreTarget): void {
  async function withBackends(
    n: number,
    fn: (b: ClusterShapingBackend[], c: ShapingCluster, clock: { t: number }) => Promise<void>,
    start = Date.now(),
  ): Promise<void> {
    const cluster = await target.cluster()
    // a test moves the clock forward only: a poll still running from before a jump back would delete, as ended,
    // the counts made after it
    const clock = { t: start }
    const backends = Array.from({ length: n }, () => cluster.backend({ pollMs: 30, now: () => clock.t }))
    try {
      for (const b of backends) await b.ready
      await fn(backends, cluster, clock)
    } finally {
      for (const b of backends) b.close()
      await Promise.all(backends.map((b) => b.ended))
      await cluster.destroy()
    }
  }

  describe(`shaping store conformance: ${name}`, () => {
    it('matches from two hosts count together; every host gets the override', async () =>
      withBackends(2, async ([a, b]) => {
        const seen: (readonly ShapingOverride[])[] = []
        b?.subscribe((o) => seen.push(o))
        a?.report(shapingEvent())
        a?.report(shapingEvent())
        await sleep(100)
        assert.deepEqual(b?.overrides(), [])
        b?.report(shapingEvent())
        await waitFor(() => held(a as ClusterShapingBackend), 'host a holds the override')
        await waitFor(() => (seen.length ? true : undefined), 'host b is told')
        assert.deepEqual(scopes(a?.overrides() ?? []), [['google', 'ip1', 1]])
        assert.deepEqual(scopes(seen.at(-1) ?? []), [['google', 'ip1', 1]])
      }))

    it('a repeat after the override ended escalates; an ended override is dropped, and forgotten after one more duration', async () =>
      withBackends(1, async ([a], cluster, clock) => {
        const b = a as ClusterShapingBackend
        const lists: (readonly ShapingOverride[])[] = []
        const off = b.subscribe((o) => lists.push(o))
        const once = shapingEvent({ threshold: 1, durationMs: 1000, action: 'suspend_site' })
        b.report(once)
        await waitFor(() => held(b), 'the first override')
        assert.deepEqual(scopes(b.overrides()), [['google', null, 1]])
        clock.t += 1000
        await waitFor(() => (lists.at(-1)?.length === 0 ? true : undefined), 'the first override ended')
        b.report({ ...once, startedAt: clock.t })
        await waitFor(() => (b.overrides()[0]?.triggers === 2 ? true : undefined), 'the escalated override')
        const o = b.overrides()[0] as ShapingOverride
        assert.equal(o.expiresAt - o.createdAt, 2000)
        clock.t += 2001
        assert.deepEqual(b.overrides(), [])
        await waitFor(() => (lists.at(-1)?.length === 0 ? true : undefined), 'subscribers see it end')
        assert.equal(await cluster.stored(), 1)
        clock.t += 2000
        await waitFor(
          async () => ((await cluster.stored()) === 0 ? true : undefined),
          'the forgotten override is deleted',
        )
        off()
      }))

    it('matches one host reports at once all count', async () =>
      withBackends(1, async ([a]) => {
        const b = a as ClusterShapingBackend
        // two warm-up counts at once leave two open connections, so the reports below run side by side
        await Promise.all(['x', 'y'].map((source) => b.warmup({ source, n: 1, perHour: null, perDay: null })))
        const e = shapingEvent({ threshold: 4 })
        for (let i = 0; i < 4; i++) b.report(e)
        await waitFor(() => held(b), 'the override')
      }))

    it('a burst from every host fires a rule once; replies of attempts started before it do not fire it again', async () =>
      withBackends(3, async (hosts, _cluster, clock) => {
        const e = shapingEvent({ threshold: 2, durationMs: 1000 })
        const first = hosts[0] as ClusterShapingBackend
        for (let i = 0; i < 6; i++) for (const h of hosts) h.report(e)
        await waitFor(() => held(first), 'the override')
        await sleep(150)
        const o = first.overrides()[0] as ShapingOverride
        assert.deepEqual([o.triggers, o.expiresAt - o.createdAt], [1, 1000])
        clock.t = o.expiresAt
        for (const h of hosts) h.report(e)
        await sleep(150)
        assert.deepEqual(first.overrides(), [])
        for (const h of hosts) {
          h.report({ ...e, startedAt: clock.t })
        }
        await waitFor(() => (first.overrides()[0]?.triggers === 2 ? true : undefined), 'fired again, escalated')
      }))

    it('matches outside the window do not count', async () =>
      withBackends(1, async ([a], _cluster, clock) => {
        const b = a as ClusterShapingBackend
        const e = shapingEvent({ threshold: 2, windowMs: 1000 })
        b.report(e)
        await sleep(50)
        clock.t += 1001
        b.report(e)
        await sleep(100)
        assert.deepEqual(b.overrides(), [])
        b.report(e)
        await waitFor(() => held(b), 'the override')
      }))

    it('a report written after a later one does not count that later match', async () =>
      withBackends(1, async ([a], _cluster, clock) => {
        const b = a as ClusterShapingBackend
        const e = shapingEvent({ threshold: 2, windowMs: 1000 })
        const start = clock.t
        clock.t = start + 1001
        b.report(e)
        await sleep(50)
        clock.t = start
        b.report(e)
        await sleep(100)
        assert.deepEqual(b.overrides(), [])
      }))

    it("quarantine: a source's matches at every site count together and suspend it everywhere", async () =>
      withBackends(2, async ([a, b]) => {
        const e = shapingEvent({ action: 'suspend_source', threshold: 2, set: {} })
        a?.report(e)
        b?.report({ ...e, site: 'yahoo' })
        await waitFor(() => held(a as ClusterShapingBackend), 'the quarantine')
        assert.deepEqual(scopes(a?.overrides() ?? []), [[null, 'ip1', 1]])
        assert.equal(a?.overrides()[0]?.action, 'suspend_source')
      }))

    it("an operator's override reaches every host at once, and clearing it ends it everywhere", async () =>
      withBackends(2, async ([a, b], _cluster, clock) => {
        const o: ShapingOverride = {
          id: 'admin:suspend_source|ip1|*',
          rule: 'admin',
          action: 'suspend_source',
          source: 'ip1',
          site: null,
          set: {},
          reason: 'SBL',
          createdAt: clock.t,
          expiresAt: clock.t + 3_600_000,
          triggers: 1,
        }
        await a?.set(o)
        assert.deepEqual(a?.overrides(), [o], 'the host that made it shows it at once')
        await waitFor(() => held(b as ClusterShapingBackend), 'host b holds it')
        await a?.set({ ...o, reason: 'still listed' })
        await waitFor(
          () => (b?.overrides()[0]?.reason === 'still listed' ? true : undefined),
          'the new one replaces it',
        )
        assert.equal(await b?.clear(o.id), true)
        assert.deepEqual(b?.overrides(), [])
        assert.equal(await b?.clear(o.id), false)
        await waitFor(() => (a?.overrides().length === 0 ? true : undefined), 'host a lets it go')
      }))

    it('the override list is ordered by id', async () =>
      withBackends(1, async ([a]) => {
        a?.report(shapingEvent({ rule: 'site:google/1', threshold: 1 }))
        a?.report(shapingEvent({ rule: 'site:google/0', threshold: 1 }))
        await waitFor(() => (a?.overrides().length === 2 ? true : undefined), 'both overrides')
        assert.deepEqual(
          a?.overrides().map((o) => o.rule),
          ['site:google/0', 'site:google/1'],
        )
      }))

    it("hosts share a source's warm-up caps: grants add up to no more than either cap", async () =>
      withBackends(
        3,
        async (hosts, _cluster, clock) => {
          const ask = { source: 'ip1', n: 4, perHour: 10, perDay: 12 }
          const grants = await Promise.all(hosts.map((h) => h.warmup(ask)))
          assert.equal(
            grants.reduce((a, g) => a + g.granted, 0),
            10,
          )
          const none = await (hosts[0] as ClusterShapingBackend).warmup(ask)
          assert.deepEqual(none, { granted: 0, waitMs: 1_800_000, sent: { hour: 10, day: 10 } })
          assert.equal((await (hosts[1] as ClusterShapingBackend).warmup({ ...ask, source: 'ip2' })).granted, 4)
          clock.t += 3_600_000
          assert.deepEqual(await (hosts[2] as ClusterShapingBackend).warmup(ask), {
            granted: 2,
            waitMs: 0,
            sent: { hour: 2, day: 12 },
          })
          assert.equal((await (hosts[0] as ClusterShapingBackend).warmup(ask)).granted, 0, 'the day cap')
        },
        Date.parse('2026-12-01T10:30:00Z'),
      ))

    it("a host whose clock runs ahead does not end another host's warm-up day early", async () => {
      const cluster = await target.cluster()
      const midnight = Date.parse('2026-12-02T00:00:00Z')
      const behind = { t: midnight - 1000 }
      const ahead = { t: midnight - 500 }
      const hosts = [behind, ahead].map((clock) => cluster.backend({ pollMs: 30, now: () => clock.t }))
      const [b, a] = hosts as [ClusterShapingBackend, ClusterShapingBackend]
      try {
        for (const h of hosts) await h.ready
        const ask = { source: 'ip1', n: 5, perHour: null, perDay: 10 }
        assert.equal((await b.warmup(ask)).granted, 5)
        assert.equal((await a.warmup({ ...ask, n: 3 })).granted, 3)
        ahead.t = midnight + 500
        // the day ends for the host ahead: its polls and the expiry it set fall due
        await sleep(600)
        assert.deepEqual(await b.warmup(ask), { granted: 2, waitMs: 0, sent: { hour: 10, day: 10 } })
      } finally {
        for (const h of hosts) h.close()
        await Promise.all(hosts.map((h) => h.ended))
        await cluster.destroy()
      }
    })

    it('two processes share overrides', async () =>
      withBackends(1, async ([a], cluster) => {
        await cluster.fromAnotherProcess(shapingEvent({ threshold: 2 }))
        await waitFor(() => held(a as ClusterShapingBackend), 'the other process fired the rule')
        assert.deepEqual(scopes(a?.overrides() ?? []), [['google', 'ip1', 1]])
      }))

    it('clusters on separate state do not share overrides', async () =>
      withBackends(1, async ([a]) =>
        withBackends(1, async ([b]) => {
          a?.report(shapingEvent({ threshold: 1 }))
          await waitFor(() => held(a as ClusterShapingBackend), 'the override')
          await sleep(100)
          assert.deepEqual(b?.overrides(), [])
        }),
      ))

    it('connections the server drops are replaced', async () =>
      withBackends(1, async ([a], cluster) => {
        await cluster.dropConnections()
        // a report sent before this host saw its connection close fails with it, and is logged and dropped
        await sleep(100)
        a?.report(shapingEvent({ threshold: 1 }))
        await waitFor(() => held(a as ClusterShapingBackend), 'the override after reconnecting')
      }))

    it('an unreachable server: ready rejects, reports are logged and dropped, nothing throws', async () => {
      const { lines, log } = recorder()
      const b = target.unreachable({ log })
      await assert.rejects(b.ready)
      b.report(shapingEvent())
      await waitFor(() => (lines.some((l) => l.startsWith('warn shaping database')) ? true : undefined), 'the warning')
      assert.deepEqual(b.overrides(), [])
      const ask = { source: 'ip1', n: 1, perHour: null, perDay: 5 }
      assert.deepEqual(await b.warmup(ask), { granted: 0, waitMs: 1000 }, 'no grant without the shared count')
      lines.length = 0
      await assert.rejects(b.set({ ...({} as ShapingOverride), id: 'x' }))
      await assert.rejects(b.clear('x'))
      assert.equal(
        lines.filter((l) => l.startsWith('warn shaping database')).length,
        2,
        "an operator's change that failed is logged",
      )
      b.close()
      b.close()
      b.report(shapingEvent())
      assert.equal((await b.warmup(ask)).granted, 0)
      await b.ended
    })
  })
}
