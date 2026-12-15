import assert from 'node:assert/strict'
import { generateKeyPairSync, X509Certificate } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import {
  createKernel,
  createLogger,
  dnsServiceRef,
  type HookTable,
  jsonSink,
  kvServiceRef,
  clockServiceRef,
  ServiceRegistry,
} from '#core'
import { inAddressList } from '#core/public-net'
import { createConfigLoader, schema } from '@haraka/config/schema'
import { type OutboundHooks, queueStoreRef } from '#queue'
import type { ServiceContext } from 'haraka'
import { type Zone, zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { memoryQueue } from '../../../../../conformance/outbound/memory-queue.ts'
import { type Sink, startSink, testCerts } from '../../../../../conformance/outbound/sink.ts'
import {
  dkimKey,
  dkimKeyStoreRef,
  memoryKeyStore,
  outboundConfigSchema,
  outboundConfigShape,
  outboundHookTable,
  outboundService,
  socketDialer,
  type TlsReportCollector,
  tlsReportsServiceRef,
  toSettings,
  v3TlsIniSchema,
} from '../../src/outbound/index.ts'
import { waitFor } from '@haraka/testing'
import { enqueue } from './support/harness.ts'

const quietLog = createLogger({ sinks: [], level: 'emerg' }, { scope: 'config' })
const sinks: Sink[] = []
const dirs: string[] = []
after(async () => {
  await Promise.all(sinks.map((s) => s.close()))
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
})

function context(dir: string, extra: { kv?: boolean; dkim?: boolean; now?: () => number; zone?: Zone } = {}) {
  const lines: string[] = []
  const log = createLogger({ sinks: [jsonSink((l) => lines.push(l))], level: 'debug' }, { scope: 'worker:0' })
  const services = new ServiceRegistry()
  const store = memoryQueue()
  services.provide(queueStoreRef, store)
  services.provide(
    dnsServiceRef,
    zoneResolver({ 'relay.test': { A: ['127.0.0.1'] }, 'mx.example.test': { A: ['127.0.0.1'] }, ...extra.zone }),
  )
  services.provide(clockServiceRef, { now: extra.now ?? (() => Date.now()), monotonic: () => performance.now() })
  if (extra.kv) {
    const map = new Map<string, string>()
    services.provide(kvServiceRef, {
      get: async (k: string) => map.get(k) ?? null,
      set: async (k: string, v: string) => void map.set(k, v),
      incr: async () => 0,
      delete: async () => true,
    })
  }
  if (extra.dkim) {
    const { privateKey } = generateKeyPairSync('ed25519')
    services.provide(
      dkimKeyStoreRef,
      memoryKeyStore([dkimKey('out.test', 'd1', privateKey.export({ type: 'pkcs8', format: 'pem' }) as string)]),
    )
  }
  const kernel = createKernel<OutboundHooks>({
    hooks: outboundHookTable as HookTable<OutboundHooks>,
    plugins: [],
    services,
    log,
  })
  const config = createConfigLoader({ kind: 'directory', dir, watch: false }, log)
  const ctx = { config, log, services, kernel, signal: new AbortController().signal } as unknown as ServiceContext
  return { ctx, store, lines, config }
}

function configDir(ini: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's-outbound-'))
  dirs.push(dir)
  fs.writeFileSync(path.join(dir, 'ca.pem'), testCerts.ca)
  fs.writeFileSync(path.join(dir, 'outbound.ini'), ini.replaceAll('$DIR', dir))
  return dir
}

describe('outboundService', () => {
  it('an empty outbound.ini is valid', () => {
    const r = schema(outboundConfigShape)['~standard'].validate({})
    assert.ok(!('issues' in r && r.issues), JSON.stringify(r))
    const s = toSettings((r as { value: Parameters<typeof toSettings>[0] }).value, 'host.test')
    assert.equal(s.me, 'host.test')
    assert.equal(s.retryScheduleMs.length, 25)
    // RFC 5321 §4.5.4.1: give up after 4-5 days (v3 3.5.1 #3699 moved to 5 days)
    const days = s.retryScheduleMs.reduce((a, b) => a + b) / 86_400_000
    assert.ok(days > 4.9 && s.retryScheduleMs.reduce((a, b) => a + b) < s.maxAgeMs, `${days} days`)
    assert.equal(s.relay, null)
    assert.equal(toSettings((r as { value: Parameters<typeof toSettings>[0] }).value).me, os.hostname())
  })

  it('reads [fairness] weights and refuses a malformed one', () => {
    const settings = (weights: string[]) => {
      const r = schema(outboundConfigShape)['~standard'].validate({ fairness: { weights } })
      return toSettings((r as { value: Parameters<typeof toSettings>[0] }).value, 'host.test')
    }
    assert.deepEqual(
      settings(['acme:3', 'acme/promo:1', '/news:2']).fairWeights,
      new Map([
        ['acme', 3],
        ['acme/promo', 1],
        ['/news', 2],
      ]),
    )
    assert.equal(settings([]).fairWeights?.size, 0)
    for (const bad of ['acme', ':3', 'acme:0', 'acme:1.5', 'acme:1001', 'acme:x'])
      assert.throws(() => settings([bad]), { code: 'CONFIG_INVALID' }, bad)
  })

  it("reads v3 outbound.ini keys with v3's meaning; v4's own key wins", async () => {
    const settingsOf = async (ini: string) => {
      const config = createConfigLoader({ kind: 'directory', dir: configDir(ini), watch: false }, quietLog)
      try {
        return toSettings((await config.load('outbound.ini', outboundConfigSchema)).current().value, 'host.test')
      } finally {
        await config.close()
      }
    }
    const v3 = await settingsOf(
      'disabled=true\nenable_tls=false\nconcurrency_max=7\ninet_prefer=v6\nconnect_timeout=12\npool_timeout=50\n' +
        'temp_fail_intervals=1m,5m*2\n',
    )
    assert.deepEqual(
      [v3.enabled, v3.tls.mode, v3.maxConnections, v3.preference, v3.timeouts.connectMs, v3.pool.idleMs],
      [false, 'none', 7, 'prefer-ipv6', 12_000, 50_000],
    )
    assert.deepEqual(v3.retryScheduleMs, [60_000, 300_000, 300_000])
    assert.deepEqual((await settingsOf('maxTempFailures=4\n')).retryScheduleMs, [64_000, 128_000, 256_000])
    assert.deepEqual((await settingsOf('temp_fail_intervals=none\nmaxTempFailures=4\n')).retryScheduleMs, [])
    const both = await settingsOf('disabled=yes\nenable_tls=0\n[main]\nenabled=true\n[tls]\nmode=verify\n')
    assert.deepEqual([both.enabled, both.tls.mode], [true, 'verify'])
    const kept = await settingsOf('enable_tls=true\ndisabled=false\ninet_prefer=default\n')
    assert.deepEqual([kept.enabled, kept.tls.mode, kept.preference], [true, 'opportunistic', 'prefer-ipv4'])
    // v3 #3677: `tls` wins over `enable_tls`; v3's `verified` is v4's `verify`
    const modes = await Promise.all(
      ['none', 'opportunistic', 'required', 'verified', 'Required\nenable_tls=false'].map((m) =>
        settingsOf(`tls=${m}\n`),
      ),
    )
    assert.deepEqual(
      modes.map((s) => s.tls.mode),
      ['none', 'opportunistic', 'required', 'verify', 'required'],
    )
    assert.equal((await settingsOf('tls=verified\n[tls]\nmode=none\n')).tls.mode, 'none')
    await assert.rejects(settingsOf('tls=sometimes\n'), /expected one of none, opportunistic, required, verify/)
  })

  it('reads v3 tls.ini [outbound] host lists for the domain and MX host lists; outbound.ini keys win', async () => {
    const settingsOf = async (ini: string, tlsIni: string) => {
      const dir = configDir(ini)
      fs.writeFileSync(path.join(dir, 'tls.ini'), tlsIni)
      const config = createConfigLoader({ kind: 'directory', dir, watch: false }, quietLog)
      try {
        const outbound = (await config.load('outbound.ini', outboundConfigSchema)).current().value
        return toSettings(outbound, 'host.test', (await config.load('tls.ini', v3TlsIniSchema)).current().value)
      } finally {
        await config.close()
      }
    }
    const v3 = await settingsOf(
      '',
      '[main]\nforce_tls_hosts[]=ignored.test\n[outbound]\nno_tls_hosts[]=10.0.0.0/8\nno_tls_hosts[]=Old.test\nforce_tls_hosts[]=bank.test\n',
    )
    assert.deepEqual([v3.tls.noTlsDomains, v3.tls.verifyDomains], [['10.0.0.0/8', 'old.test'], ['bank.test']])
    assert.ok(inAddressList(v3.tlsHosts.noTls.addresses, '10.1.2.3'))
    assert.deepEqual([...v3.tlsHosts.noTls.names, ...v3.tlsHosts.verify.names], ['old.test', 'bank.test'])
    const inherited = await settingsOf('', '[main]\nforce_tls_hosts=mx.bank.test\n')
    assert.deepEqual([...inherited.tlsHosts.verify.names], ['mx.bank.test'])
    const own = await settingsOf(
      '[tls]\nverify_hosts=mx.own.test\nno_tls_domains=\n',
      '[outbound]\nno_tls_hosts[]=old.test\nforce_tls_hosts[]=bank.test\n',
    )
    assert.deepEqual(
      [[...own.tlsHosts.verify.names], own.tls.verifyDomains, own.tls.noTlsDomains, [...own.tlsHosts.noTls.names]],
      [['mx.own.test'], ['bank.test'], [], ['old.test']],
    )
  })

  it('presents the tls.ini [outbound] client certificate to an MX that asks; outbound.ini [tls] key, cert win', async () => {
    const s = await startSink({
      tls: { key: testCerts.key, cert: testCerts.cert },
      implicitTls: true,
      requestClientCert: true,
    })
    sinks.push(s)
    const dir = configDir(
      `[main]\nme=out.test\nlocal_mx_ok=true\npoll=50ms\n[tls]\nca=$DIR/ca.pem\n[relay]\nhost=relay.test\nport=${s.port}\nimplicit_tls=true\n`,
    )
    fs.writeFileSync(path.join(dir, 'client.key'), testCerts.selfKey)
    fs.writeFileSync(path.join(dir, 'client.pem'), testCerts.selfCert)
    fs.writeFileSync(
      path.join(dir, 'tls.ini'),
      '[main]\nkey=tls_key.pem\n[outbound]\nkey=client.key\ncert=client.pem\n',
    )
    const { ctx, store, config } = context(dir)
    const svc = await outboundService()(ctx)
    await svc.start?.()
    await enqueue(store, { to: ['x@example.test'] })
    await waitFor(() => store.size === 0, 'delivery')
    assert.equal(s.messages[0]?.clientCert, new X509Certificate(testCerts.selfCert).fingerprint256)
    await svc.drain?.(100)
    await config.close()

    fs.writeFileSync(path.join(dir, 'outbound.ini'), '[tls]\nkey=missing.key\ncert=client.pem\n')
    const again = context(dir)
    await assert.rejects(async () => outboundService()(again.ctx), /outbound client certificate: no missing\.key/)
    await again.config.close()
    fs.writeFileSync(path.join(dir, 'other.pem'), testCerts.cert)
    fs.writeFileSync(path.join(dir, 'outbound.ini'), '[tls]\nkey=client.key\ncert=other.pem\n')
    const mismatched = context(dir)
    await assert.rejects(async () => outboundService()(mismatched.ctx), /outbound client certificate: .*mismatch/)
    await mismatched.config.close()
    fs.writeFileSync(path.join(dir, 'outbound.ini'), '[tls]\ncert=client.pem\n')
    fs.rmSync(path.join(dir, 'tls.ini'))
    const half = context(dir)
    await assert.rejects(async () => outboundService()(half.ctx), /set both key and cert/)
    await half.config.close()
  })

  it('delivers through the configured smarthost with AUTH and STARTTLS verify, and drains', async () => {
    const s = await startSink({ auth: { user: 'u', pass: 'p' }, tls: { key: testCerts.key, cert: testCerts.cert } })
    sinks.push(s)
    const dir = configDir(
      `[main]\nme=out.test\n[tls]\nverify_domains=Bank.test\nno_tls_domains=old.test\nlocal_mx_ok=true\npoll=50ms\n[tls]\nmode=verify\nca=$DIR/ca.pem\n[relay]\nhost=relay.test\nport=${s.port}\nuser=u\npass=p\n`,
    )
    const { ctx, store, lines, config } = context(dir, { kv: true })
    const svc = await outboundService({ hostname: 'ignored.test' })(ctx)
    assert.equal(svc.name, 'outbound')
    assert.equal(svc.provides?.[0]?.ref, tlsReportsServiceRef)
    await svc.start?.()
    await enqueue(store, { to: ['x@example.test'] })
    await waitFor(() => store.size === 0, 'delivery')
    assert.equal(s.messages[0]?.authUser, 'u')
    assert.equal(s.messages[0]?.tls, true)
    assert.ok(s.commands.some((c) => c.endsWith('EHLO out.test')))
    assert.match(svc.health?.()[0]?.detail as string, /1 attempts/)

    fs.writeFileSync(path.join(dir, 'outbound.ini'), '[retry]\nschedule=1m*0\n')
    await config.reload('outbound.ini')
    assert.ok(lines.some((l) => l.includes('outbound.ini reload ignored')))
    fs.writeFileSync(path.join(dir, 'outbound.ini'), '[main]\nme=new.test\n')
    await config.reload('outbound.ini')
    fs.writeFileSync(path.join(dir, 'tls.ini'), '[outbound]\nno_tls_hosts[]=10.0.0.0/99\n')
    await config.reload('tls.ini')
    assert.ok(lines.some((l) => l.includes('tls.ini reload ignored')))
    await svc.drain?.(100)
    await config.close()
  })

  it('collects TLS-RPT results only while [tls_rpt] is enabled', async () => {
    const s = await startSink({ tls: { key: testCerts.key, cert: testCerts.cert } })
    sinks.push(s)
    const ini = (enabled: boolean) =>
      `[main]\nme=out.test\nlocal_mx_ok=true\npoll=20ms\n[pool]\nmax_messages=1\n[tls]\nca=$DIR/ca.pem\n[tls_rpt]\nenabled=${enabled}\n[relay]\nhost=relay.test\nport=${s.port}\n`
    const dir = configDir(ini(false))
    const { ctx, store, config } = context(dir)
    const svc = await outboundService()(ctx)
    const collector = svc.provides?.[0]?.impl as TlsReportCollector
    await svc.start?.()
    await enqueue(store, { to: ['x@off.test'] })
    await waitFor(() => store.size === 0, 'delivery while off')
    assert.deepEqual(collector.domains(), [])
    fs.writeFileSync(path.join(dir, 'outbound.ini'), ini(true).replaceAll('$DIR', dir))
    await config.reload('outbound.ini')
    await enqueue(store, { to: ['x@on.test'] })
    await waitFor(() => store.size === 0, 'delivery while on')
    assert.deepEqual(collector.domains(), ['on.test'])
    await svc.drain?.(100)
    await config.close()
  })

  it('outbound.ini enabled=false on reload stops new deliveries, lets one in flight finish, and true resumes', async () => {
    const s = await startSink({})
    sinks.push(s)
    const ini = (enabled: boolean) =>
      `[main]\nenabled=${enabled}\nme=out.test\nlocal_mx_ok=true\npoll=20ms\n[tls]\nmode=none\n[relay]\nhost=relay.test\nport=${s.port}\n`
    const dir = configDir(ini(true))
    const { ctx, store, lines, config } = context(dir)
    const svc = await outboundService()(ctx)
    await svc.start?.()
    await enqueue(store, { to: ['first@example.test'] })
    await waitFor(() => s.commands.some((c) => c.includes('MAIL FROM')), 'an attempt in flight')
    fs.writeFileSync(path.join(dir, 'outbound.ini'), ini(false))
    await config.reload('outbound.ini')
    await waitFor(() => store.size === 0, 'the attempt in flight delivered')
    assert.ok(lines.some((l) => l.includes('outbound delivery disabled')))

    await enqueue(store, { to: ['second@example.test'] })
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(store.size, 1)
    assert.equal(s.messages.length, 1)

    fs.writeFileSync(path.join(dir, 'outbound.ini'), ini(true))
    await config.reload('outbound.ini')
    await waitFor(() => store.size === 0, 'delivery resumed')
    assert.equal(s.messages.length, 2)
    await svc.drain?.(100)
    // a reload after drain starts nothing
    await config.reload('outbound.ini')
    await config.close()
  })

  it('speaks implicit TLS to a relay on a submissions port (RFC 8314)', async () => {
    const s = await startSink({ implicitTls: true, tls: { key: testCerts.key, cert: testCerts.cert } })
    sinks.push(s)
    const dir = configDir(
      `[main]\nme=out.test\nlocal_mx_ok=true\npoll=50ms\n[tls]\nmode=verify\nca=$DIR/ca.pem\n[relay]\nhost=relay.test\nport=${s.port}\nimplicit_tls=true\n`,
    )
    const { ctx, store, config } = context(dir)
    const svc = await outboundService()(ctx)
    await svc.start?.()
    await enqueue(store, { to: ['x@example.test'] })
    await waitFor(() => store.size === 0, 'delivery')
    assert.equal(s.messages[0]?.tls, true)
    assert.ok(!s.commands.some((c) => c.endsWith('STARTTLS')))
    await svc.drain?.(100)
    await config.close()
  })

  it('DKIM-signs the DSNs it sends when a key store is provided', async () => {
    const s = await startSink({
      onRcpt: (to) => (to.startsWith('bad') ? { code: 550, enhanced: '5.1.1', lines: ['no'] } : undefined),
    })
    sinks.push(s)
    const dir = configDir(
      `[main]\nme=out.test\nlocal_mx_ok=true\npoll=50ms\n[relay]\nhost=relay.test\nport=${s.port}\n`,
    )
    const { ctx, store, config } = context(dir, { dkim: true })
    const svc = await outboundService()(ctx)
    await svc.start?.()
    await enqueue(store, { to: ['bad@example.test'] })
    await waitFor(() => s.messages.length === 1 && store.size === 0, 'the DSN')
    assert.match(s.messages[0]?.body.toString() ?? '', /^DKIM-Signature: ?v=1; a=ed25519-sha256;[\s\S]*d=out\.test;/)
    await svc.drain?.(100)
    await config.close()
  })

  it('signs DSNs from a host name with the key of its parent domain; without a key store they go unsigned', async () => {
    const s = await startSink({
      onRcpt: (to) => (to.startsWith('bad') ? { code: 550, enhanced: '5.1.1', lines: ['no'] } : undefined),
    })
    sinks.push(s)
    const dir = configDir(
      `[main]\nme=mx.mail.out.test\nlocal_mx_ok=true\npoll=50ms\n[relay]\nhost=relay.test\nport=${s.port}\n`,
    )
    const { ctx, store, config } = context(dir, { dkim: true })
    const svc = await outboundService()(ctx)
    await svc.start?.()
    await enqueue(store, { to: ['bad@example.test'] })
    await waitFor(() => s.messages.length === 1 && store.size === 0, 'the DSN')
    const dsn = s.messages[0]?.body.toString() ?? ''
    assert.match(dsn, /^From: Mail Delivery System <MAILER-DAEMON@mx\.mail\.out\.test>\r$/m)
    assert.match(dsn, /^DKIM-Signature: ?v=1; a=ed25519-sha256;[\s\S]*d=out\.test;/)
    await svc.drain?.(100)
    await config.close()

    // no key store and no keys in dkim_sign.ini keys_dir: unsigned, as v3, and nothing to warn about
    const unsigned = context(dir)
    const plain = await outboundService({ configDir: dir })(unsigned.ctx)
    assert.ok(!unsigned.lines.some((l) => l.includes('DKIM')), unsigned.lines.join('\n'))
    await plain.drain?.(10)
    await unsigned.config.close()
  })

  it('without a key store service, DSNs sign with the keys in dkim_sign.ini keys_dir, as dkim_sign does', async () => {
    const s = await startSink({
      onRcpt: (to) => (to.startsWith('bad') ? { code: 550, enhanced: '5.1.1', lines: ['no'] } : undefined),
    })
    sinks.push(s)
    const dir = configDir(
      `[main]\nme=out.test\nlocal_mx_ok=true\npoll=50ms\n[relay]\nhost=relay.test\nport=${s.port}\n`,
    )
    fs.mkdirSync(path.join(dir, 'dkim', 'out.test'), { recursive: true })
    const { privateKey } = generateKeyPairSync('ed25519')
    fs.writeFileSync(
      path.join(dir, 'dkim', 'out.test', 'k1.pem'),
      privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    )
    const { ctx, store, config } = context(dir)
    const svc = await outboundService({ configDir: dir })(ctx)
    await svc.start?.()
    await enqueue(store, { to: ['bad@example.test'] })
    await waitFor(() => s.messages.length === 1 && store.size === 0, 'the DSN')
    assert.match(
      s.messages[0]?.body.toString() ?? '',
      /^DKIM-Signature: ?v=1; a=ed25519-sha256;[\s\S]*d=out\.test; s=k1;/,
    )
    await svc.drain?.(100)
    await config.close()
  })

  it('sends the TLS-RPT reports at the UTC day boundary when enabled', async () => {
    const dir = configDir('[main]\nenabled=false\nme=out.test\n[tls_rpt]\nenabled=true\n')
    const midnight = Date.UTC(2026, 10, 30)
    let now = midnight - 40
    const { ctx, store, lines, config } = context(dir, {
      now: () => now,
      zone: { '_smtp._tls.a.test': { TXT: ['v=TLSRPTv1; rua=mailto:rpt@a.test'] } },
    })
    const svc = await outboundService()(ctx)
    const collector = svc.provides?.[0]?.impl as TlsReportCollector
    collector.record({
      domain: 'a.test',
      policy: null,
      attempt: { at: 1, mx: 'mx.a.test', ip: '192.0.2.1', policy: 'opportunistic', result: 'success' },
    })
    await svc.start?.()
    now = midnight + 1
    await waitFor(() => store.size === 1, 'the report mail')
    assert.ok(lines.some((l) => l.includes('TLS-RPT for a.test to mailto:rpt@a.test: queued as')))
    await svc.drain?.(10)
    await config.close()
  })

  it('drops the TLS-RPT results at the UTC day boundary when disabled', async () => {
    const dir = configDir('[main]\nenabled=false\nme=out.test\n')
    const midnight = Date.UTC(2026, 10, 30)
    let now = midnight - 40
    const { ctx, store, config } = context(dir, { now: () => now })
    const svc = await outboundService()(ctx)
    const collector = svc.provides?.[0]?.impl as TlsReportCollector
    collector.record({
      domain: 'a.test',
      policy: null,
      attempt: { at: 1, mx: 'mx.a.test', ip: '192.0.2.1', policy: 'opportunistic', result: 'success' },
    })
    await svc.start?.()
    now = midnight + 1
    await waitFor(() => collector.domains().length === 0, 'the reset')
    assert.equal(store.size, 0)
    await svc.drain?.(10)
    await config.close()
  })

  it('uses a validating resolver for DANE when one is configured', async () => {
    const dir = configDir('[main]\nenabled=false\n[tls]\ndane=true\ndane_resolver=[::1]:5353\n')
    const { ctx, config } = context(dir)
    const svc = await outboundService()(ctx)
    await svc.start?.()
    await svc.drain?.(10)
    await config.close()
    const r = schema(outboundConfigShape)['~standard'].validate({ tls: { dane: 'true' } })
    assert.equal(toSettings((r as { value: Parameters<typeof toSettings>[0] }).value).tls.dane, false)
  })

  it('stays idle when disabled', async () => {
    const dir = configDir('[main]\nenabled=false\n')
    const { ctx, store, lines } = context(dir)
    const svc = await outboundService({
      transports: [{ name: 'esp', deliver: async () => ({ results: [], report: null }) }],
      ca: [testCerts.ca],
      dialer: socketDialer,
    })(ctx)
    await svc.start?.()
    await enqueue(store, { to: ['x@example.test'] })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(store.size, 1)
    assert.ok(lines.some((l) => l.includes('outbound delivery disabled')))
    await svc.drain?.(10)
  })
})
