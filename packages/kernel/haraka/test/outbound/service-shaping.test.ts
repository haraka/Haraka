import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import {
  clockServiceRef,
  createKernel,
  createLogger,
  dnsServiceRef,
  type HookTable,
  jsonSink,
  ServiceRegistry,
} from '#core'
import { createConfigLoader } from '@haraka/config/schema'
import { type OutboundHooks, queueStoreRef } from '#queue'
import { waitFor } from '@haraka/testing'
import type { HarakaService, ServiceContext } from 'haraka'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { memoryQueue } from '../../../../../conformance/outbound/memory-queue.ts'
import { type Sink, startSink } from '../../../../../conformance/outbound/sink.ts'
import {
  type EgressAdmin,
  egressAdminRef,
  MemoryShapingCoordinator,
  outboundHookTable,
  outboundService,
  type RecipientsEnded,
  ShapingError,
} from '../../src/outbound/index.ts'
import { enqueue } from './support/harness.ts'

const dirs: string[] = []
const sinks: Sink[] = []
after(async () => {
  await Promise.all(sinks.map((s) => s.close()))
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
})

function setup(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's-outbound-shaping-'))
  dirs.push(dir)
  const write = (name: string, text: string) => fs.writeFileSync(path.join(dir, name), text)
  for (const [name, text] of Object.entries(files)) write(name, text)
  const lines: string[] = []
  const log = createLogger({ sinks: [jsonSink((l) => lines.push(l))], level: 'debug' }, { scope: 'worker:0' })
  const services = new ServiceRegistry()
  const store = memoryQueue()
  services.provide(queueStoreRef, store)
  services.provide(dnsServiceRef, zoneResolver({ 'relay.test': { A: ['127.0.0.1'] } }))
  services.provide(clockServiceRef, { now: () => Date.now(), monotonic: () => performance.now() })
  const kernel = createKernel<OutboundHooks>({
    hooks: outboundHookTable as HookTable<OutboundHooks>,
    plugins: [],
    services,
    log,
  })
  const config = createConfigLoader({ kind: 'directory', dir, watch: false }, log)
  const ctx = { config, log, services, kernel, signal: new AbortController().signal } as unknown as ServiceContext
  return { ctx, store, lines, config, write }
}

const ini = (port: number, shaping: boolean) =>
  `[main]\nme=out.test\nlocal_mx_ok=true\npoll=20ms\n[tls]\nmode=none\n[relay]\nhost=relay.test\nport=${port}\n[shaping]\nenabled=${shaping}\n`

const egressOf = (svc: HarakaService) => svc.provides?.find((p) => p.ref === egressAdminRef)?.impl as EgressAdmin

describe('outbound service with traffic shaping', () => {
  it('sends from the configured source and shows its state to operators', async () => {
    const s = await startSink()
    sinks.push(s)
    const rules = 'version: 1\nsources:\n  a:\n    address: 127.0.0.1\n    ehlo: a.out.test\n'
    const { ctx, store, config, write, lines } = setup({ 'outbound.ini': ini(s.port, true), 'shaping.yaml': rules })
    const svc = await outboundService()(ctx)
    const egress = egressOf(svc)
    await svc.start?.()
    await enqueue(store, { to: ['x@example.test'] })
    await waitFor(() => store.size === 0, 'delivery')
    assert.ok(s.commands.some((c) => c.endsWith('EHLO a.out.test')))
    const view = egress.view()
    assert.ok(view)
    assert.deepEqual(
      view.sources.map((x) => x.name),
      ['a'],
    )
    assert.deepEqual(
      view.sites.map((x) => x.site),
      [`relay:relay.test:${s.port}`],
    )
    const d = { class: 'remote', domain: 'x.example.test', transport: 'smtp', relay: null }
    assert.equal(await egress.siteOf(d), `relay:relay.test:${s.port}`, 'remote mail goes through the smarthost')

    const q = await egress.quarantine('a', { reason: 'listed on SBL', duration: '1h' })
    assert.equal(egress.view()?.sources[0]?.quarantined?.reason, 'listed on SBL')
    await assert.rejects(egress.quarantine('nope', {}), /no source 'nope'/)
    assert.equal(await egress.restore('a'), 1)
    assert.equal(await egress.restore('a'), 0)
    assert.equal(egress.view()?.sources[0]?.quarantined, null)
    assert.equal(q.expiresAt - q.createdAt, 3_600_000)
    const t = await egress.setOverride({
      action: 'throttle',
      source: 'a',
      site: 'google',
      duration: '5m',
      max_connections: 1,
    })
    assert.deepEqual(
      egress.view()?.overrides.map((o) => o.id),
      [t.id],
    )
    assert.equal(await egress.clearOverride(t.id), true)
    await assert.rejects(
      egress.setOverride({ action: 'suspend', source: 'nope', site: 'g', duration: '1m' }),
      ShapingError,
    )

    write('shaping.json', JSON.stringify({ version: 1, sources: { b: {} } }))
    await config.reload('shaping.json')
    assert.ok(lines.some((l) => l.includes('shaping.json reloaded')))
    write('shaping.json', JSON.stringify({ version: 1, pools: { p: ['nope'] } }))
    await config.reload('shaping.json')
    assert.ok(lines.some((l) => l.includes("shaping.json reload ignored: pools.p.0: no source 'nope'")))
    assert.deepEqual(
      egress
        .view()
        ?.sources.map((x) => x.name)
        .toSorted(),
      ['a', 'b'],
    )
    await svc.drain?.(100)
    await config.close()
  })

  it('is off unless enabled, and refuses to boot on bad rules', async () => {
    const off = setup({ 'outbound.ini': ini(25, false) })
    const svc = await outboundService({ shaping: { backend: new MemoryShapingCoordinator(), workers: 2 } })(off.ctx)
    const egress = egressOf(svc)
    assert.equal(egress.view(), null)
    assert.equal(await egress.siteOf({ class: 'remote', domain: 'x.test', transport: 'smtp', relay: null }), null)
    await assert.rejects(egress.quarantine('default', {}), /traffic shaping is off/)
    await svc.drain?.(10)
    await off.config.close()

    const bad = setup({ 'outbound.ini': ini(25, true), 'shaping.yaml': 'version: 1\npools:\n  p: [nope]\n' })
    await assert.rejects(async () => outboundService()(bad.ctx), /no source 'nope'/)
    await bad.config.close()
    const invalid = setup({ 'outbound.ini': ini(25, true), 'shaping.yaml': 'version: 3\n' })
    await assert.rejects(async () => outboundService()(invalid.ctx), /version: expected 1/)
    await invalid.config.close()
  })

  it('stays off when enabled by a reload with bad rules, until they are fixed', async () => {
    const { ctx, config, write, lines } = setup({
      'outbound.ini': ini(25, false),
      'shaping.yaml': 'version: 1\npools:\n  p: [nope]\n',
    })
    const svc = await outboundService()(ctx)
    write('outbound.ini', ini(25, true))
    await config.reload('outbound.ini')
    assert.equal(egressOf(svc).view(), null)
    assert.equal(egressOf(svc).view(), null)
    assert.equal(lines.filter((l) => l.includes('traffic shaping stays off until the rules are fixed')).length, 1)
    write('shaping.yaml', 'version: 1\n')
    await config.reload('shaping.yaml')
    assert.ok(egressOf(svc).view())
    write('shaping.yaml', 'version: 1\nsources: {x: {}}\n')
    await config.reload('shaping.yaml')
    await svc.drain?.(10)
    await config.close()
  })
})

describe('outbound service: operator bounce rule packs', () => {
  it('classifies with config/bounce_rules.yaml before the shipped packs, reloaded live; refuses a bad pack', async () => {
    const s = await startSink({ onRcpt: () => ({ code: 550, enhanced: '5.1.1', lines: ['no such user'] }) })
    sinks.push(s)
    const local = (category: string) =>
      `version: 1\npack: local\nrules:\n  - { category: ${category}, match: 'no such' }\n`
    const { ctx, store, config, write, lines } = setup({
      'outbound.ini': ini(s.port, false),
      'bounce_rules.yaml': local('policy'),
    })
    const seen: string[] = []
    const onBounced = (m: unknown) => {
      for (const r of (m as RecipientsEnded).recipients)
        if (r.address.endsWith('@example.test')) seen.push(`${r.address} ${r.category}`)
    }
    diagnostics_channel.subscribe('haraka:delivery:bounced', onBounced)
    const svc = await outboundService()(ctx)
    await svc.start?.()
    await enqueue(store, { to: ['a@example.test'] })
    await waitFor(() => seen.length === 1, 'the first bounce')
    write('bounce_rules.yaml', local('spam'))
    await config.reload('bounce_rules.yaml')
    assert.ok(lines.some((l) => l.includes('bounce rule packs reloaded')))
    await enqueue(store, { to: ['b@example.test'] })
    await waitFor(() => seen.length === 2, 'the second bounce')
    await svc.drain?.(100)
    await config.close()
    diagnostics_channel.unsubscribe('haraka:delivery:bounced', onBounced)
    assert.deepEqual(seen, ['a@example.test policy', 'b@example.test spam'])

    const bad = setup({ 'outbound.ini': ini(25, false), 'bounce_rules.json': '{"version": 1, "rules": [{}]}' })
    await assert.rejects(async () => outboundService()(bad.ctx), /rules\.0\.category: expected one of/)
    await bad.config.close()
  })
})
