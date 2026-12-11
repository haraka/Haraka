import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import {
  ConnectionLoans,
  ipcShapingBackend,
  MAX_ESCALATION,
  MAX_MANUAL_MS,
  manualOverride,
  parseOverrideRequest,
  SHAPING_BORROW,
  SHAPING_CLEAR,
  SHAPING_SET,
  ShapingError,
  MemoryShapingCoordinator,
  SHAPING_GRANT,
  SHAPING_OVERRIDES,
  SHAPING_REPORT,
  SHAPING_WARMUP,
  type ShapingEvent,
  type ShapingOverride,
  shapingHub,
  warmupGrant,
  warmupPeriods,
} from '../../src/outbound/index.ts'

const event = (o: Partial<ShapingEvent> = {}): ShapingEvent => ({
  rule: 'site:g/0',
  action: 'throttle',
  source: 'ip1',
  site: 'g',
  threshold: 3,
  windowMs: 60_000,
  durationMs: 600_000,
  set: { maxConnections: 1 },
  text: '421 4.7.28 slow down',
  startedAt: 0,
  ...o,
})

const noReply = () => assert.fail('no reply')

describe('warm-up grants', () => {
  const HOUR = 3_600_000
  const t = 5 * HOUR + 600_000
  const ask = (n: number, perHour: number | null, perDay: number | null) => ({ source: 'a', n, perHour, perDay })

  it('grants what both caps leave, counted at once, and says when to ask again', () => {
    assert.deepEqual(warmupGrant(ask(5, 3, 10), { hour: 1, day: 1 }, t), {
      granted: 2,
      waitMs: 0,
      sent: { hour: 3, day: 3 },
    })
    assert.deepEqual(warmupGrant(ask(5, 3, 10), { hour: 3, day: 3 }, t), {
      granted: 0,
      waitMs: HOUR - 600_000,
      sent: { hour: 3, day: 3 },
    })
    assert.deepEqual(warmupGrant(ask(5, null, 4), { hour: 0, day: 4 }, t).waitMs, 19 * HOUR - 600_000)
    assert.equal(warmupGrant(ask(5, null, null), { hour: 99, day: 99 }, t).granted, 5)
    assert.equal(warmupGrant(ask(1, 2, null), { hour: 7, day: 7 }, t).granted, 0, 'a lowered cap grants none')
    assert.deepEqual(warmupPeriods(t), { hour: 5, day: 0 })
  })

  it('the coordinator counts every grant per source, hour and day', async () => {
    const now = { t }
    const c = new MemoryShapingCoordinator(() => now.t)
    assert.equal((await c.warmup(ask(2, 3, 4))).granted, 2)
    assert.equal((await c.warmup(ask(2, 3, 4))).granted, 1)
    assert.equal((await c.warmup({ ...ask(2, 3, 4), source: 'b' })).granted, 2)
    now.t += HOUR
    assert.deepEqual(await c.warmup(ask(2, 3, 4)), { granted: 1, waitMs: 0, sent: { hour: 1, day: 4 } })
    c.close()
  })
})

describe('MemoryShapingCoordinator', () => {
  it('fires once the threshold is met within the window', () => {
    const now = { t: 0 }
    const c = new MemoryShapingCoordinator(() => now.t)
    const seen: (readonly ShapingOverride[])[] = []
    c.subscribe((o) => seen.push(o))
    c.report(event())
    now.t = 30_000
    c.report(event())
    now.t = 70_000
    c.report(event())
    assert.equal(seen.length, 0, 'the first match left the window')
    c.report(event())
    assert.equal(seen.length, 1)
    assert.deepEqual(c.overrides(), [
      {
        id: 'site:g/0|ip1|g',
        rule: 'site:g/0',
        action: 'throttle',
        source: 'ip1',
        site: 'g',
        set: { maxConnections: 1 },
        reason: '421 4.7.28 slow down',
        createdAt: 70_000,
        expiresAt: 670_000,
        triggers: 1,
      },
    ])
    c.close()
  })

  it('scopes suspensions to a site or a source', () => {
    const c = new MemoryShapingCoordinator(() => 0)
    c.report(event({ action: 'suspend_site', threshold: 1 }))
    c.report(event({ action: 'suspend_source', threshold: 1, rule: 'default/0' }))
    assert.deepEqual(
      c.overrides().map((o) => [o.id, o.source, o.site]),
      [
        ['site:g/0|*|g', null, 'g'],
        ['default/0|ip1|*', 'ip1', null],
      ],
    )
    c.close()
  })

  it('fires once per burst: matches while its override is live, or from attempts started before it, do not count', () => {
    const now = { t: 1000 }
    const c = new MemoryShapingCoordinator(() => now.t)
    const seen: number[] = []
    c.subscribe((o) => seen.push(o.length))
    for (let i = 0; i < 70; i++) c.report(event({ startedAt: 500 }))
    assert.deepEqual(seen, [1])
    assert.deepEqual(
      c.overrides().map((o) => [o.triggers, o.createdAt, o.expiresAt]),
      [[1, 1000, 601_000]],
    )
    now.t = 601_001
    for (let i = 0; i < 3; i++) c.report(event({ startedAt: 900 }))
    assert.deepEqual(c.overrides(), [], 'replies of attempts that started before the override')
    for (let i = 0; i < 3; i++) c.report(event({ startedAt: 601_000 }))
    assert.deepEqual(
      c.overrides().map((o) => [o.triggers, o.expiresAt - o.createdAt]),
      [[2, 1_200_000]],
      'the replies recur after the override took effect: back off longer',
    )
    c.close()
  })

  it('doubles the duration of a repeat soon after the last one ended, up to a cap', () => {
    const now = { t: 0 }
    const c = new MemoryShapingCoordinator(() => now.t)
    const fire = () => {
      c.report(event({ threshold: 1, startedAt: now.t }))
      const o = c.overrides()[0] as ShapingOverride
      now.t = o.expiresAt
      return o.expiresAt - o.createdAt
    }
    assert.equal(fire(), 600_000)
    assert.equal(fire(), 1_200_000)
    for (let i = 0; i < 5; i++) fire()
    assert.equal(fire(), 600_000 * MAX_ESCALATION)
    now.t += 600_000
    assert.equal(fire(), 600_000)
    c.close()
  })

  it('publishes again when an override ends, and forgets it later', async () => {
    const c = new MemoryShapingCoordinator()
    const seen: number[] = []
    c.subscribe((o) => seen.push(o.length))
    c.report(event({ threshold: 1, durationMs: 20 }))
    assert.deepEqual(seen, [1])
    await new Promise((r) => setTimeout(r, 60))
    assert.deepEqual(seen, [1, 0])
    assert.deepEqual(c.overrides(), [])
    await new Promise((r) => setTimeout(r, 30))
    c.report(event({ threshold: 1, durationMs: 20, startedAt: Date.now() }))
    assert.equal(c.overrides()[0]?.triggers, 1)
    c.close()
  })

  it('bounds the keys it counts', () => {
    const c = new MemoryShapingCoordinator(() => 0)
    for (let i = 0; i < 10_050; i++) c.report(event({ site: `s${i}` }))
    for (let i = 0; i < 2; i++) c.report(event({ site: 's0' }))
    assert.deepEqual(c.overrides(), [], 's0 was forgotten, so its count started again')
    c.report(event({ site: 's10049' }))
    c.report(event({ site: 's10049' }))
    assert.equal(c.overrides().length, 1)
    c.close()
  })
})

describe('connection loans', () => {
  it('lends a connection only when every limit it counts against has room, in the order asked', () => {
    const loans = new ConnectionLoans<string>()
    const got: string[] = []
    const site = { key: 'site', size: 2 }
    loans.borrow('w1', 1, [{ key: 'a', size: 1 }, site], () => got.push('w1 a'))
    loans.borrow('w2', 1, [{ key: 'a', size: 1 }, site], () => got.push('w2 a'))
    loans.borrow('w3', 1, [{ key: 'b', size: 1 }, site], () => got.push('w3 b'))
    loans.borrow('w4', 1, [{ key: 'c', size: 1 }, site], () => got.push('w4 c'))
    assert.deepEqual(got, ['w1 a', 'w3 b'], 'w2 waits for path a, w4 for the site')
    loans.repay('w3', 1)
    assert.deepEqual(got, ['w1 a', 'w3 b', 'w4 c'])
    loans.repay('w3', 1)
    loans.borrow('w5', 1, [{ key: 'a', size: 1 }], () => got.push('w5 a'))
    loans.gone('w1')
    assert.deepEqual(got, ['w1 a', 'w3 b', 'w4 c', 'w2 a'], 'a worker that exits gives its loans back')
    loans.gone('w5')
    loans.repay('w2', 1)
    assert.deepEqual(got, ['w1 a', 'w3 b', 'w4 c', 'w2 a'], 'nor does it get one after')
  })

  it('an in-process coordinator lends to the shapers that share it', async () => {
    const c = new MemoryShapingCoordinator()
    const repay = await c.borrow([{ key: 'a', size: 1 }])
    let second = false
    const next = c.borrow([{ key: 'a', size: 1 }]).then((r) => {
      second = true
      return r
    })
    await new Promise((r) => setImmediate(r))
    assert.equal(second, false)
    repay()
    ;(await next)()
    c.close()
  })
})

class Pipe extends EventEmitter {
  sent: unknown[] = []
  send(msg: unknown) {
    this.sent.push(msg)
  }
  override on(ev: 'message', fn: (m: unknown) => void) {
    return super.on(ev, fn)
  }
  override off(ev: 'message', fn: (m: unknown) => void) {
    return super.off(ev, fn)
  }
}

describe('shaping over IPC', () => {
  it('carries reports to the supervisor and overrides back to every worker', () => {
    const workers = [new Pipe(), new Pipe()]
    const backends = workers.map((w) => ipcShapingBackend(w))
    const hub = shapingHub(new MemoryShapingCoordinator(() => 0), (msg) => {
      for (const w of workers) w.emit('message', msg)
    })
    const seen: number[] = []
    const off = backends[1]?.subscribe((o) => seen.push(o.length)) as () => void
    backends[0]?.report(event({ threshold: 1 }))
    const report = workers[0]?.sent[0]
    assert.equal((report as { type: string }).type, SHAPING_REPORT)
    assert.equal(hub.message(report, noReply), true)
    assert.equal(hub.message({ type: 'other' }, noReply), false)
    assert.equal(hub.message({ type: SHAPING_REPORT }, noReply), false)
    assert.equal(hub.message({ type: SHAPING_WARMUP, id: 1 }, noReply), false)
    assert.equal(hub.message(null, noReply), false)
    assert.equal(backends[0]?.overrides().length, 1)
    assert.deepEqual(seen, [1])
    workers[1]?.emit('message', { type: SHAPING_OVERRIDES, overrides: 'nope' })
    workers[1]?.emit('message', 'haraka:ready')
    assert.equal(backends[1]?.overrides().length, 1)
    const late = new Pipe()
    hub.ready((m) => late.send(m))
    assert.equal((late.sent[0] as { overrides: unknown[] }).overrides.length, 1)
    off()
    for (const b of backends) b.close()
    hub.close()
    assert.equal(workers[0]?.listenerCount('message'), 0)
  })

  it('asks the supervisor for warm-up sends and gets the answer back', async () => {
    const worker = new Pipe()
    const backend = ipcShapingBackend(worker)
    const hub = shapingHub(new MemoryShapingCoordinator(() => 0), () => undefined)
    const ask = { source: 'a', n: 3, perHour: 4, perDay: null }
    const first = backend.warmup(ask)
    const second = backend.warmup(ask)
    assert.equal((worker.sent[0] as { type: string }).type, SHAPING_WARMUP)
    for (const m of worker.sent)
      assert.equal(
        hub.message(m, (r) => worker.emit('message', r)),
        true,
      )
    assert.equal((await first).granted, 3)
    assert.equal((await second).granted, 1)
    worker.emit('message', { type: SHAPING_GRANT, id: 99, grant: {} })
    const unanswered = backend.warmup(ask)
    backend.close()
    hub.close()
    assert.equal(worker.listenerCount('message'), 0)
    assert.equal((await unanswered).granted, 0)
  })

  it('lends connections of a small limit through the supervisor, and takes back those of a worker that exits', async () => {
    const workers = [new Pipe(), new Pipe()]
    const backends = workers.map((w) => ipcShapingBackend(w))
    const hub = shapingHub(new MemoryShapingCoordinator(() => 0), () => undefined)
    const replies = workers.map((w) => (m: unknown) => void w.emit('message', m))
    const pass = (i: number) => {
      const w = workers[i] as Pipe
      const reply = replies[i] as (m: unknown) => void
      for (const m of w.sent.splice(0)) assert.equal(hub.message(m, reply), true)
    }
    const limits = [{ key: 'site\0s', size: 1 }]
    const first = backends[0]?.borrow?.(limits) as Promise<() => void>
    pass(0)
    const second = backends[1]?.borrow?.(limits) as Promise<() => void>
    pass(1)
    let lent = false
    void second.then(() => {
      lent = true
    })
    const repay = await first
    await new Promise((r) => setImmediate(r))
    assert.equal(lent, false, 'one connection: the second waits')
    repay()
    pass(0)
    await second
    assert.equal(hub.message({ type: SHAPING_BORROW, id: 'x' }, noReply), false)
    const third = backends[0]?.borrow?.(limits) as Promise<() => void>
    pass(0)
    hub.gone(replies[1] as (m: unknown) => void)
    await third
    const unanswered = backends[0]?.borrow?.(limits) as Promise<() => void>
    for (const b of backends) b.close()
    hub.close()
    ;(await unanswered)()
  })

  it("uses the process's own channel by default", () => {
    const b = ipcShapingBackend()
    assert.equal(process.listenerCount('message') > 0, true)
    b.report(event())
    b.close()
  })
})

describe('operator overrides', () => {
  it('parses a request as a rules file writes limits, and scopes it by its action', () => {
    assert.deepEqual(
      parseOverrideRequest({ action: 'throttle', source: 'ip1', site: 'google', duration: '15m', max_connections: 2 }),
      {
        action: 'throttle',
        source: 'ip1',
        site: 'google',
        set: { maxConnections: 2 },
        durationMs: 900_000,
        reason: '',
      },
    )
    const r = parseOverrideRequest({
      action: 'suspend_site',
      source: 'ignored',
      site: 'mx:a.test,b.test',
      duration: 60_000,
    })
    assert.deepEqual([r.source, r.site, r.durationMs], [null, 'mx:a.test,b.test', 60_000])
    assert.equal(parseOverrideRequest({ action: 'suspend_source', source: 'ip1', duration: '1h' }).site, null)
    assert.deepEqual(manualOverride(r, 1000), {
      id: 'admin:suspend_site|*|mx:a.test,b.test',
      rule: 'admin',
      action: 'suspend_site',
      source: null,
      site: 'mx:a.test,b.test',
      set: {},
      reason: '',
      createdAt: 1000,
      expiresAt: 61_000,
      triggers: 1,
    })
  })

  it('refuses a bad request: unbounded TTLs, control characters, unknown keys, limits that do not apply', () => {
    const ok = { action: 'suspend', source: 'ip1', site: 'g', duration: '1h' }
    for (const bad of [
      null,
      [],
      { ...ok, action: 'drop' },
      { ...ok, source: '../x' },
      { ...ok, source: undefined },
      { ...ok, site: '' },
      { ...ok, site: 'a b' },
      { ...ok, site: 'x'.repeat(1001) },
      { ...ok, reason: 'a\r\nb' },
      { ...ok, reason: 'x'.repeat(201) },
      { ...ok, reason: 5 },
      { ...ok, duration: 0 },
      { ...ok, duration: 'soon' },
      { ...ok, duration: MAX_MANUAL_MS + 1 },
      { ...ok, duration: '31d' },
      { ...ok, max_connections: 1 },
      { ...ok, colour: 'red' },
      { ...ok, action: 'throttle' },
      { ...ok, action: 'throttle', max_connections: 0 },
    ])
      assert.throws(() => parseOverrideRequest(bad), ShapingError, JSON.stringify(bad))
  })

  it('a coordinator publishes, replaces and clears them', async () => {
    const c = new MemoryShapingCoordinator(() => 0)
    const seen: number[] = []
    c.subscribe((o) => seen.push(o.length))
    const o = manualOverride(parseOverrideRequest({ action: 'suspend_source', source: 'ip1', duration: '1h' }), 0)
    await c.set(o)
    await c.set({ ...o, reason: 'again' })
    assert.deepEqual(
      c.overrides().map((x) => x.reason),
      ['again'],
    )
    assert.equal(await c.clear(o.id), true)
    assert.equal(await c.clear(o.id), false)
    assert.deepEqual(seen, [1, 1, 0, 0])
    c.report(event({ threshold: 1 }))
    assert.equal(await c.clear('site:g/0|ip1|g'), true, 'an automated override can be cleared too')
    c.close()
  })

  it('reach the supervisor from a worker, which shows its own change at once', async () => {
    const worker = new Pipe()
    const other = new Pipe()
    const b = ipcShapingBackend(worker)
    const hub = shapingHub(new MemoryShapingCoordinator(() => 0), (msg) => other.emit('message', msg))
    const o = manualOverride(parseOverrideRequest({ action: 'suspend_source', source: 'ip1', duration: '1h' }), 0)
    await b.set(o)
    assert.deepEqual(b.overrides(), [o])
    assert.deepEqual(worker.sent.at(-1), { type: SHAPING_SET, override: o })
    const others = ipcShapingBackend(other)
    assert.equal(hub.message(worker.sent.at(-1), noReply), true)
    assert.deepEqual(others.overrides(), [o])
    assert.equal(await b.clear(o.id), true)
    assert.equal(await b.clear(o.id), false)
    assert.deepEqual(b.overrides(), [])
    assert.deepEqual(worker.sent.at(-1), { type: SHAPING_CLEAR, id: o.id })
    assert.equal(hub.message(worker.sent.at(-1), noReply), true)
    assert.deepEqual(others.overrides(), [])
    assert.equal(hub.message({ type: SHAPING_SET, override: null }, noReply), false)
    assert.equal(hub.message({ type: SHAPING_CLEAR, id: 5 }, noReply), false)
    b.close()
    others.close()
    hub.close()
  })

  it('a failed write in the supervisor does not take it down', async () => {
    const failing = Object.assign(new MemoryShapingCoordinator(), {
      set: () => Promise.reject(new Error('db away')),
      clear: () => Promise.reject(new Error('db away')),
    })
    const hub = shapingHub(failing, () => {})
    assert.equal(hub.message({ type: SHAPING_SET, override: { id: 'x' } }, noReply), true)
    assert.equal(hub.message({ type: SHAPING_CLEAR, id: 'x' }, noReply), true)
    await new Promise((r) => setImmediate(r))
    hub.close()
  })
})
