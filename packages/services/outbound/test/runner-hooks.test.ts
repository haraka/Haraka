import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { accept, definePluginFor, discard, reject, tempfail } from '@haraka/core'
import type { DeliveryCtx, OutboundHooks, QueueItem } from '@haraka/queue'
import { type Sink, type SinkOptions, startSink, testCerts } from '../../../../conformance/outbound/sink.ts'
import { waitFor } from '@haraka/testing'
import { enqueue, harness, type HarnessOptions } from './support/harness.ts'

const definePlugin = definePluginFor<OutboundHooks>()
const sinks: Sink[] = []
after(() => Promise.all(sinks.map((s) => s.close())))
async function sink(opts: SinkOptions = {}) {
  const s = await startSink(opts)
  sinks.push(s)
  return s
}

const zone = {
  'example.test': { MX: [{ exchange: 'mx.example.test', priority: 10 }] },
  'mx.example.test': { A: ['127.0.0.1'] },
  'src.test': { MX: [{ exchange: 'mx.src.test', priority: 10 }] },
  'mx.src.test': { A: ['127.0.0.1'] },
  'null.test': { MX: [{ exchange: '', priority: 0 }] },
  'servfail.test': { fail: { code: 'DNS_SERVFAIL' as const } },
  'relay.test': { A: ['127.0.0.1'] },
}

/** Every terminal event, as `hook:rcpt,rcpt`. */
function recorder() {
  const events: string[] = []
  const bounces: unknown[] = []
  /** DSNs are queue items too; their events are left out. */
  const push = (ctx: unknown, text: string) => {
    if ((ctx as DeliveryCtx<unknown>).delivery.item.destination.class !== 'dsn') events.push(text)
  }
  const plugin = definePlugin({
    name: 'recorder',
    hooks: {
      delivered: (ctx, report) => push(ctx, `delivered:${report.delivered.map((r) => r.address.address)}`),
      bounce: (ctx, err, rcpts) => {
        push(ctx, `bounce:${rcpts.map((r) => r.address.address)}`)
        bounces.push(err)
      },
      deferred: (ctx, info) => push(ctx, `deferred:${info.rcpts.map((r) => r.address.address)}`),
      delayed: (ctx, info) => push(ctx, `delayed:${info.rcpts.map((r) => r.address.address)}`),
    },
  })
  return { events, bounces, plugin }
}

async function run(
  opts: Partial<HarnessOptions> & { sink?: Sink },
  test: (h: ReturnType<typeof harness>) => Promise<void>,
) {
  const h = harness({ zone, ports: { '*': opts.sink?.port ?? 1 }, ...opts })
  try {
    await test(h)
  } finally {
    await h.close()
  }
}

describe('terminal events: each recipient exactly once per attempt (WP0 AttemptEnd)', () => {
  it('a partial delivery reports each recipient in the group it ended in', async () => {
    const s = await sink({
      onRcpt: (to) =>
        to.startsWith('bad')
          ? { code: 550, enhanced: '5.1.1', lines: ['no'] }
          : to.startsWith('later')
            ? { code: 451, enhanced: '4.3.0', lines: ['later'] }
            : undefined,
    })
    const rec = recorder()
    await run({ sink: s, plugins: [rec.plugin], settings: { retryScheduleMs: [60_000] } }, async (h) => {
      await enqueue(h.store, { to: ['ok@example.test', 'bad@example.test', 'later@example.test'] })
      h.runner.start()
      await waitFor(() => rec.events.length >= 3, 'three events')
      assert.deepEqual(rec.events.sort(), [
        'bounce:bad@example.test',
        'deferred:later@example.test',
        'delivered:ok@example.test',
      ])
      const [left] = (await h.store.list({}, { limit: 10 })).items.filter((i) => i.destination.class === 'remote')
      assert.deepEqual(
        left?.rcpts.map((r) => `${r.address.address}:${r.status}:${r.attempts}`),
        ['ok@example.test:delivered:1', 'bad@example.test:bounced:1', 'later@example.test:deferred:1'],
      )
      assert.equal(left?.attempts, 1)
    })
  })

  it('retries a deferred recipient and delivers it later, never re-sending delivered ones', async () => {
    let tries = 0
    const s = await sink({
      onRcpt: (to) =>
        to.startsWith('later') && tries++ === 0 ? { code: 451, enhanced: '4.3.0', lines: ['later'] } : undefined,
    })
    const rec = recorder()
    await run({ sink: s, plugins: [rec.plugin] }, async (h) => {
      await enqueue(h.store, { to: ['ok@example.test', 'later@example.test'] })
      h.runner.start()
      await waitFor(() => h.store.size === 0, 'item done')
      assert.deepEqual(rec.events.slice(0, 2).sort(), ['deferred:later@example.test', 'delivered:ok@example.test'])
      assert.deepEqual(rec.events[2], 'delivered:later@example.test')
      assert.deepEqual(
        s.messages.map((m) => m.to),
        [['ok@example.test'], ['later@example.test']],
      )
    })
  })
})

describe('routing', () => {
  it('bounces a Null MX domain without connecting and sends a DSN to the sender', async () => {
    const s = await sink()
    const rec = recorder()
    await run({ sink: s, plugins: [rec.plugin] }, async (h) => {
      await enqueue(h.store, { to: ['x@null.test'] })
      h.runner.start()
      await waitFor(() => s.messages.length === 1, 'the DSN')
      assert.deepEqual(rec.events.slice(0, 1), ['bounce:x@null.test'])
      const dsn = s.messages[0]
      assert.equal(dsn?.from, '')
      assert.deepEqual(dsn?.to, ['a@src.test'])
      const text = dsn?.body.toString() ?? ''
      assert.match(text, /<x@null\.test>: 556 null\.test does not accept mail \(null MX\)\r\n/)
      // a local failure: the reason without a Remote-MTA
      assert.match(
        text,
        /Final-Recipient: rfc822; x@null\.test\r\nAction: failed\r\nStatus: 5\.1\.10\r\nDiagnostic-Code: smtp; 556 5\.1\.10 null\.test does not accept mail \(null MX\)\r\n/,
      )
      assert.match(text, /Subject: hello/)
      await waitFor(() => h.store.size === 0, 'queue empty')
      // the DSN itself (null sender) produces no further report
      assert.equal(s.messages.length, 1)
    })
  })

  it('defers on a DNS failure', async () => {
    const rec = recorder()
    await run({ plugins: [rec.plugin], settings: { retryScheduleMs: [60_000] } }, async (h) => {
      const [q] = await enqueue(h.store, { to: ['x@servfail.test'] })
      h.runner.start()
      await waitFor(() => rec.events.length === 1, 'one event')
      assert.deepEqual(rec.events, ['deferred:x@servfail.test'])
      const item = (await h.store.get((q as QueueItem).id)) as QueueItem
      assert.equal(item.rcpts[0]?.lastReply?.enhanced, '4.4.3')
      assert.ok(item.nextAttemptAt > Date.now() + 50_000)
    })
  })

  it('bounces with 5.4.7 when retries run out, with the last error in the DSN', async () => {
    const s = await sink({
      onRcpt: (to) => (to.startsWith('x') ? { code: 451, enhanced: '4.2.1', lines: ['try later'] } : undefined),
    })
    const rec = recorder()
    await run({ sink: s, plugins: [rec.plugin], settings: { retryScheduleMs: [20] } }, async (h) => {
      await enqueue(h.store, { to: ['x@example.test'] })
      h.runner.start()
      await waitFor(() => s.messages.length === 1, 'the DSN')
      assert.deepEqual(rec.events, ['deferred:x@example.test', 'bounce:x@example.test'])
      const text = s.messages[0]?.body.toString() ?? ''
      assert.match(text, /Status: 5\.4\.7/)
      assert.match(text, /delivery time expired; last error: 451 try later/)
    })
  })

  it('get_mx supplies hosts, or refuses', async () => {
    const s = await sink()
    const mxPlugin = definePlugin({
      name: 'mx',
      hooks: {
        get_mx: (_ctx, domain) => {
          if (domain === 'refused.test') return reject(550, '5.7.1', 'not here')
          if (domain === 'later.test') return tempfail(451, '4.3.0', 'later')
          return [{ exchange: 'relay.test', priority: 0, port: s.port, lmtp: false, fromDns: false }]
        },
      },
    })
    const rec = recorder()
    await run(
      { sink: s, plugins: [mxPlugin, rec.plugin], ports: {}, settings: { retryScheduleMs: [60_000] } },
      async (h) => {
        await enqueue(h.store, { to: ['a@anything.test', 'b@refused.test', 'c@later.test'] })
        h.runner.start()
        await waitFor(() => rec.events.length >= 3, 'events')
        assert.ok(rec.events.includes('delivered:a@anything.test'))
        assert.ok(rec.events.includes('bounce:b@refused.test'))
        assert.ok(rec.events.includes('deferred:c@later.test'))
        // the plugin's reason reaches the report, in the text and in Diagnostic-Code; no Remote-MTA said it
        const dsn = await waitFor(
          () => s.messages.find((m) => m.body.includes('Final-Recipient: rfc822; b@refused.test')),
          'the DSN',
        )
        const text = dsn.body.toString()
        assert.match(text, /<b@refused\.test>: 550 not here\r\n/)
        assert.match(text, /Status: 5\.7\.1\r\nDiagnostic-Code: smtp; 550 5\.7\.1 not here\r\n/)
        assert.doesNotMatch(text, /Remote-MTA/)
      },
    )
  })

  it('a get_mx host marked lmtp is delivered with LMTP', async () => {
    const s = await sink({ mode: 'lmtp' })
    const mxPlugin = definePlugin({
      name: 'mx',
      hooks: { get_mx: () => [{ exchange: 'relay.test', priority: 0, port: s.port, lmtp: true, fromDns: false }] },
    })
    const rec = recorder()
    await run({ sink: s, plugins: [mxPlugin, rec.plugin], ports: {} }, async (h) => {
      await enqueue(h.store, { to: ['a@anything.test'] })
      h.runner.start()
      await waitFor(() => rec.events.length >= 1, 'events')
      assert.deepEqual(rec.events, ['delivered:a@anything.test'])
      assert.ok(s.commands.some((c) => / LHLO /.test(c)))
    })
  })

  it('bounce discard suppresses the DSN; deferred tempfail with retryAfter replaces the retry delay', async () => {
    const s = await sink({
      onRcpt: (to) =>
        to.startsWith('bad')
          ? { code: 550, enhanced: '5.1.1', lines: ['no'] }
          : to.startsWith('later')
            ? { code: 451, enhanced: '4.3.0', lines: ['later'] }
            : undefined,
    })
    const hooks = definePlugin({
      name: 'v3like',
      hooks: {
        bounce: () => discard('no DSN'),
        deferred: () => tempfail(451, '4.4.7', 'retry', { retryAfter: 3600 }),
      },
    })
    await run({ sink: s, plugins: [hooks], settings: { retryScheduleMs: [60_000] } }, async (h) => {
      const before = Date.now()
      await enqueue(h.store, { to: ['bad@example.test', 'later@example.test'] })
      h.runner.start()
      await waitFor(() => h.runner.counts.deferred + h.runner.counts.bounced >= 2, 'two outcomes')
      const items = (await h.store.list({}, { limit: 10 })).items
      assert.deepEqual(
        items.map((i) => i.destination.class),
        ['remote'],
        'no DSN item was queued',
      )
      assert.ok((items[0]?.nextAttemptAt ?? 0) >= before + 3_500_000, 'the deferred hook set the delay')
    })
  })

  it('route sends a destination to a relay; the configured smarthost authenticates', async () => {
    const s = await sink({ auth: { user: 'u', pass: 'p' }, tls: { key: testCerts.key, cert: testCerts.cert } })
    const rec = recorder()
    await run(
      {
        sink: s,
        plugins: [rec.plugin],
        settings: { relay: { host: 'relay.test', port: s.port, auth: { user: 'u', pass: 'p' } } },
      },
      async (h) => {
        await enqueue(h.store, { to: ['x@nowhere-in-dns.test'] })
        h.runner.start()
        await waitFor(() => rec.events.length === 1, 'one event')
        assert.deepEqual(rec.events, ['delivered:x@nowhere-in-dns.test'])
        assert.equal(s.messages[0]?.authUser, 'u')
      },
    )
    const routePlugin = definePlugin({
      name: 'route',
      hooks: { route: (_ctx, d) => ({ ...d, relay: { host: 'relay.test', port: s.port } }) },
    })
    await run({ sink: s, plugins: [routePlugin] }, async (h) => {
      await enqueue(h.store, { to: ['y@nowhere-in-dns.test'] })
      h.runner.start()
      await waitFor(() => h.store.size === 0, 'an empty queue')
      assert.equal(s.messages.at(-1)?.authUser, null)
    })
  })

  it('a route refusal bounces and a route tempfail defers, without asking get_mx', async () => {
    let asked = 0
    const router = definePlugin({
      name: 'router',
      hooks: {
        route: (_ctx, d) =>
          d.domain === 'example.test'
            ? reject(550, '5.1.2', 'No route for example.test')
            : tempfail(450, '4.1.2', 'Temporary routing error for src.test'),
        get_mx: () => {
          asked++
          return undefined
        },
      },
    })
    const rec = recorder()
    await run({ plugins: [router, rec.plugin], settings: { retryScheduleMs: [60_000] } }, async (h) => {
      await enqueue(h.store, { to: ['a@example.test'] })
      await enqueue(h.store, { to: ['b@src.test'] })
      h.runner.start()
      await waitFor(() => rec.events.length >= 2, 'two outcomes')
      assert.deepEqual(rec.events.toSorted(), ['bounce:a@example.test', 'deferred:b@src.test'])
      assert.deepEqual(
        rec.bounces.map((b) => [(b as { code: number }).code, (b as { lines: string[] }).lines]),
        [[550, ['No route for example.test']]],
      )
      assert.equal(asked, 0)
    })
  })

  it('a laned item takes its hop from get_mx on each attempt, never the smarthost or DNS; no answer defers', async () => {
    const s = await sink()
    // the owner answers from its second call on: the retry comes 10 ms after the first attempt, too soon to change
    // the answer from the test
    let calls = 0
    const owner = definePlugin({
      name: 'owner',
      hooks: {
        get_mx: (ctx) =>
          ctx.delivery.item.destination.lane === 'vault' && ++calls > 1
            ? [{ exchange: 'relay.test', priority: 0, port: s.port, lmtp: false, fromDns: false }]
            : undefined,
      },
    })
    const rec = recorder()
    await run(
      {
        sink: s,
        plugins: [owner, rec.plugin],
        settings: { retryScheduleMs: [10], relay: { host: 'smarthost.invalid', port: 1 } },
      },
      async (h) => {
        await enqueue(h.store, { to: ['x@example.test'], destination: { lane: 'vault', laneKey: 'k' } })
        h.runner.start()
        await waitFor(() => rec.events.includes('delivered:x@example.test'), 'the attempt after the owner answered')
        // example.test has an MX, but a lane never falls back to DNS: without the owner's answer the first attempt
        // deferred
        assert.deepEqual(rec.events, ['deferred:x@example.test', 'delivered:x@example.test'])
        assert.deepEqual(
          s.messages.map((m) => m.to),
          [['x@example.test']],
        )
      },
    )
  })

  it('an item in the bounce lane bounces with its reason; the outbound lane goes by the smarthost', async () => {
    const s = await sink()
    const rec = recorder()
    await run(
      {
        sink: s,
        plugins: [rec.plugin],
        settings: { retryScheduleMs: [60_000], relay: { host: 'relay.test', port: s.port } },
      },
      async (h) => {
        await enqueue(h.store, {
          to: ['b@example.test'],
          destination: { lane: 'bounce', laneKey: 'sink failed' },
        })
        await enqueue(h.store, { to: ['o@nowhere-in-dns.test'], destination: { lane: 'outbound' } })
        h.runner.start()
        await waitFor(() => rec.events.length >= 2, 'two outcomes')
        assert.deepEqual(rec.events.toSorted(), ['bounce:b@example.test', 'delivered:o@nowhere-in-dns.test'])
        assert.deepEqual(rec.bounces, [{ code: 550, enhanced: '5.3.0', lines: ['sink failed'], local: true }])
      },
    )
  })

  it("an operator's bulk bounce fails each pending recipient with a DSN; send_email never sees it", async () => {
    const s = await sink()
    const rec = recorder()
    const offered: string[] = []
    const taker = definePlugin({
      name: 'esp',
      hooks: {
        send_email: (ctx) => {
          offered.push(ctx.delivery.item.rcpts[0]?.address.address as string)
          return ctx.delivery.item.destination.class === 'dsn' ? undefined : accept()
        },
      },
    })
    await run({ sink: s, plugins: [taker, rec.plugin], settings: { dsnUnverified: 'send' } }, async (h) => {
      await enqueue(h.store, { to: ['a@example.test', 'b@example.test'], campaign: 'promo' })
      await enqueue(h.store, { to: ['k@example.test'] })
      assert.equal(await h.store.bounceMatching({ campaign: 'promo' }, 'campaign cancelled'), 1)
      h.runner.start()
      await waitFor(() => rec.events.length === 2, 'two outcomes')
      await waitFor(() => s.messages.length === 1, 'the DSN')
      assert.deepEqual(rec.events.toSorted(), ['bounce:a@example.test,b@example.test', 'delivered:k@example.test'])
      assert.deepEqual(rec.bounces, [{ code: 550, enhanced: '5.3.0', lines: ['campaign cancelled'], local: true }])
      assert.deepEqual(
        offered.filter((a) => a !== 'a@src.test'),
        ['k@example.test'],
      )
      assert.deepEqual(s.messages[0]?.to, ['a@src.test'])
      assert.match(s.messages[0]?.body.toString() as string, /550 5\.3\.0 campaign cancelled/)
    })
  })

  it('defers to an unknown transport', async () => {
    const rec = recorder()
    await run({ plugins: [rec.plugin], settings: { retryScheduleMs: [60_000] } }, async (h) => {
      const [q] = await enqueue(h.store, { to: ['x@example.test'], destination: { transport: 'carrier-pigeon' } })
      h.runner.start()
      await waitFor(() => rec.events.length === 1, 'one event')
      const item = (await h.store.get((q as QueueItem).id)) as QueueItem
      assert.match(item.rcpts[0]?.lastReply?.lines[0] as string, /no outbound transport 'carrier-pigeon'/)
    })
  })
})

describe('send_email and deferred hooks', () => {
  it('send_email accept: the plugin took the message', async () => {
    const rec = recorder()
    const taker = definePlugin({ name: 'esp', hooks: { send_email: () => accept() } })
    await run({ plugins: [taker, rec.plugin] }, async (h) => {
      await enqueue(h.store, { to: ['x@example.test'] })
      h.runner.start()
      await waitFor(() => h.store.size === 0, 'an empty queue')
      assert.deepEqual(rec.events, ['delivered:x@example.test'])
    })
  })

  it('send_email DELAY ends the attempt as one delayed event and keeps every recipient', async () => {
    const rec = recorder()
    let n = 0
    const delayer = definePlugin({
      name: 'delay',
      hooks: {
        send_email: () => (n++ === 0 ? tempfail(451, '4.3.0', 'not now', { retryAfter: 0.02 }) : accept()),
      },
    })
    await run({ plugins: [delayer, rec.plugin] }, async (h) => {
      await enqueue(h.store, { to: ['x@example.test', 'y@example.test'] })
      h.runner.start()
      await waitFor(() => h.store.size === 0, 'an empty queue')
      assert.deepEqual(rec.events, ['delayed:x@example.test,y@example.test', 'delivered:x@example.test,y@example.test'])
      assert.equal(h.runner.counts.delayed, 1)
    })
  })

  it('send_email tempfail without retryAfter defers with its reply', async () => {
    const rec = recorder()
    const p = definePlugin({ name: 'tf', hooks: { send_email: () => tempfail(451, '4.7.0', ['busy', 'really']) } })
    await run({ plugins: [p, rec.plugin], settings: { retryScheduleMs: [60_000] } }, async (h) => {
      await enqueue(h.store, { to: ['x@example.test'] })
      h.runner.start()
      await waitFor(() => rec.events.length === 1, 'one event')
      assert.deepEqual(rec.events, ['deferred:x@example.test'])
    })
  })

  it('deferred may discard explicitly: no retry and no DSN', async () => {
    const s = await sink({ onRcpt: () => ({ code: 451, enhanced: '4.3.0', lines: ['later'] }) })
    const dropper = definePlugin({ name: 'drop', hooks: { deferred: () => discard('drop it') } })
    await run({ sink: s, plugins: [dropper] }, async (h) => {
      await enqueue(h.store, { to: ['x@example.test'] })
      h.runner.start()
      await waitFor(() => h.store.size === 0, 'an empty queue')
      assert.equal(h.store.size, 0)
      assert.equal(s.messages.length, 0)
    })
  })

  it('hooks get ctx.delivery with the attempt and a logger bound to queue_id and trace_id', async () => {
    const seen: { attempt: number; id: string; log: object }[] = []
    const spy = definePlugin({
      name: 'spy',
      hooks: {
        send_email: (ctx) => {
          const c = ctx as DeliveryCtx<unknown>
          seen.push({ attempt: c.delivery.attempt, id: c.delivery.item.id, log: c.log.context })
          c.log.info('looked')
          return accept()
        },
      },
    })
    await run({ plugins: [spy] }, async (h) => {
      const [q] = await enqueue(h.store, { to: ['x@example.test'] })
      h.runner.start()
      await waitFor(() => h.store.size === 0, 'an empty queue')
      assert.equal(seen[0]?.attempt, 1)
      assert.equal(seen[0]?.id, (q as QueueItem).id)
      assert.deepEqual(seen[0]?.log, {
        scope: 'worker:0',
        queue_id: (q as QueueItem).id,
        trace_id: 'trace-1',
        origin: 'spy',
      })
      const line = h.kit.lines.map((l) => JSON.parse(l)).find((l) => l.msg === 'looked')
      assert.equal(line.queue_id, (q as QueueItem).id)
    })
  })
})

describe('TLS policy in the runner', () => {
  const tls = { key: testCerts.key, cert: testCerts.cert }
  const POLICY = 'version: STSv1\nmode: enforce\nmx: mx.example.test\nmax_age: 600\n'
  const stsZone = {
    ...zone,
    '_mta-sts.example.test': { TXT: ['v=STSv1; id=1'] },
    'evil.test': { MX: [{ exchange: 'mx.evil.test', priority: 1 }] },
    '_mta-sts.evil.test': { TXT: ['v=STSv1; id=1'] },
    'mx.evil.test': { A: ['127.0.0.1'] },
  }

  it('enforces MTA-STS: verified TLS to a listed MX, TLS-RPT success recorded', async () => {
    const s = await sink({ tls })
    await run({ sink: s, zone: stsZone, stsFetch: async () => POLICY }, async (h) => {
      await enqueue(h.store, { to: ['x@example.test'] })
      h.runner.start()
      await waitFor(() => h.store.size === 0, 'an empty queue')
      assert.equal(s.messages[0]?.tls, true)
      const report = h.reports.report('example.test', { name: 'H', contact: 'c' })
      assert.equal(report.policies[0]?.policy['policy-type'], 'sts')
      assert.equal(report.policies[0]?.summary['total-successful-session-count'], 1)
    })
  })

  it('never delivers to an MX the enforce policy does not list', async () => {
    const s = await sink({ tls })
    const rec = recorder()
    await run(
      {
        sink: s,
        zone: stsZone,
        plugins: [rec.plugin],
        stsFetch: async () => POLICY,
        settings: { retryScheduleMs: [60_000] },
      },
      async (h) => {
        const [q] = await enqueue(h.store, { to: ['x@evil.test'] })
        h.runner.start()
        await waitFor(() => rec.events.length === 1, 'one event')
        const item = (await h.store.get((q as QueueItem).id)) as QueueItem
        assert.equal(item.rcpts[0]?.lastReply?.enhanced, '4.7.5')
        assert.equal(s.connections(), 0)
        const r = h.reports.report('evil.test', { name: 'H', contact: 'c' })
        assert.equal(r.policies[0]?.['failure-details']?.[0]?.['receiving-mx-hostname'], 'mx.evil.test')
      },
    )
  })

  it('records a policy fetch failure and delivers by the operator policy', async () => {
    const s = await sink()
    await run({ sink: s, zone: stsZone }, async (h) => {
      await enqueue(h.store, { to: ['x@example.test'] })
      h.runner.start()
      await waitFor(() => h.store.size === 0, 'an empty queue')
      const r = h.reports.report('example.test', { name: 'H', contact: 'c' })
      assert.equal(r.policies[0]?.['failure-details']?.[0]?.['result-type'], 'sts-policy-fetch-error')
    })
  })

  it('REQUIRETLS without an MTA-STS policy bounces 5.7.30 (RFC 8689 §4.2.1)', async () => {
    const s = await sink()
    await run({ sink: s }, async (h) => {
      await enqueue(h.store, { to: ['x@example.test'], mailParams: { REQUIRETLS: true } })
      h.runner.start()
      await waitFor(() => s.messages.length === 1, 'the DSN')
      assert.match(s.messages[0]?.body.toString() ?? '', /Status: 5\.7\.30/)
    })
  })

  it('tls_policy may change the policy', async () => {
    const s = await sink()
    const rec = recorder()
    const strict = definePlugin({
      name: 'strict',
      hooks: { tls_policy: (_c, p) => ({ ...p, mode: 'verify', fallbackToCleartext: false }) },
    })
    await run({ sink: s, plugins: [strict, rec.plugin], settings: { retryScheduleMs: [60_000] } }, async (h) => {
      await enqueue(h.store, { to: ['x@example.test'] })
      h.runner.start()
      await waitFor(() => rec.events.length === 1, 'one event')
      assert.deepEqual(rec.events, ['deferred:x@example.test'])
      assert.equal(s.messages.length, 0)
    })
  })
})

describe('DSNs by NOTIFY (RFC 3461)', () => {
  it('NOTIFY=NEVER sends no bounce; NOTIFY=SUCCESS to a peer without DSN sends a relayed report', async () => {
    const reports = await sink()
    const plain = await sink({
      dsn: false,
      onRcpt: (to) => (to.startsWith('bad') ? { code: 550, enhanced: '5.1.1', lines: ['no'] } : undefined),
    })
    await run({ zone, ports: { 'mx.example.test': plain.port, 'mx.src.test': reports.port } }, async (h) => {
      await enqueue(h.store, { to: ['bad@example.test'], rcptParams: { NOTIFY: 'NEVER' } })
      await enqueue(h.store, { to: ['ok@example.test'], rcptParams: { NOTIFY: 'SUCCESS' }, dsn: { envid: 'ENV9' } })
      h.runner.start()
      await waitFor(() => reports.messages.length === 1 && h.store.size === 0, 'one DSN')
      const text = reports.messages[0]?.body.toString() ?? ''
      assert.match(text, /Action: relayed/)
      assert.match(text, /Original-Envelope-Id: ENV9/)
    })
  })

  it('a delay DSN goes out once when a message is older than delay_notice', async () => {
    const reports = await sink()
    let n = 0
    const slow = await sink({
      onRcpt: () => (n++ < 2 ? { code: 451, enhanced: '4.3.0', lines: ['later'] } : undefined),
    })
    await run(
      {
        zone,
        ports: { 'mx.example.test': slow.port, 'mx.src.test': reports.port },
        settings: { delayNoticeMs: 1, retryScheduleMs: [30, 30, 30] },
      },
      async (h) => {
        await enqueue(h.store, { to: ['x@example.test'], rcptParams: { NOTIFY: 'DELAY,FAILURE' } })
        h.runner.start()
        await waitFor(() => slow.messages.length === 1 && h.store.size === 0, 'delivery')
        assert.equal(reports.messages.length, 1)
        assert.match(
          reports.messages[0]?.body.toString() ?? '',
          /Action: delayed\r\nStatus: 4\.3\.0\r\nRemote-MTA: dns; mx\.example\.test\r\nDiagnostic-Code: smtp; 451 4\.3\.0 later/,
        )
      },
    )
  })
})
