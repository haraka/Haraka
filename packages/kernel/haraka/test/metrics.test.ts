import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { openSpoolBytes, Spool } from '#core/spool'
import { definePlugin, metricsServiceRef, reject } from 'haraka'
import { MAX_SERIES, Registry, renderSnapshot, subscribeMetrics } from '../src/metrics.ts'
import { collectProcessMetrics } from '../src/process-metrics.ts'
import { Client, memoryQueue, start, tlsCert, tlsKey } from './support.ts'

const probe = definePlugin({
  name: 'probe',
  hooks: {
    ehlo: async (_ctx, host) => {
      await new Promise((r) => setImmediate(r))
      return host === 'bad.helo' ? reject(550, '5.7.1', 'bad helo') : undefined
    },
  },
})

const tick = () => new Promise((r) => setImmediate(r))

describe('metrics through the server', () => {
  it('counts sessions, hooks, decisions, message sizes and the queue', async () => {
    const queue = memoryQueue()
    const s = await start({ plugins: ['probe'] }, { plugins: [probe], queue })
    try {
      const c = await Client.connect(s.port)
      await c.read()
      assert.equal(await c.send('EHLO client.test').then((r) => r.split('\n')[0]?.slice(0, 3)), '250')
      assert.equal(await c.send('EHLO bad.helo'), '550 bad helo')
      assert.equal(await c.send('EHLO client.test').then((r) => r.split('\n')[0]?.slice(0, 3)), '250')
      assert.equal(await c.send('MAIL FROM:<a@b.test>'), '250 2.1.0 <a@b.test> OK')
      assert.equal(await c.send('RCPT TO:<x@example.com>'), '250 2.1.5 <x@example.com> OK')
      const message = 'Subject: t\r\n\r\nhello\r\n'
      assert.match(await c.send('DATA'), /^354 /)
      assert.match(await c.send(`${message}.`), /^250 /)
      await c.send('QUIT')
      await tick()
      const registry = s.server.services.find(metricsServiceRef) as Registry
      const text = await registry.render()
      assert.match(text, /haraka_sessions_total\{protocol="smtp"\} 1\n/)
      assert.match(text, /haraka_sessions_active\{protocol="smtp"\} 0\n/)
      assert.match(text, /haraka_session_duration_seconds_count\{protocol="smtp"\} 1\n/)
      assert.match(text, /haraka_hook_duration_seconds_count\{plugin="probe",hook="ehlo"\} 3\n/)
      assert.match(text, /haraka_decisions_total\{plugin="probe",hook="ehlo",reason="returned",code="550"\} 1\n/)
      assert.doesNotMatch(text, /plugin="probe",hook="ehlo",reason="returned",code=""/)
      assert.match(text, /haraka_message_size_bytes_count\{outcome="queued"\} 1\n/)
      assert.match(text, new RegExp(`haraka_message_size_bytes_sum\\{outcome="queued"\\} ${message.length}\n`))
      assert.match(text, /haraka_queue_depth\{class="local",state="ready"\} 1\n/)
      assert.match(text, /haraka_queue_bytes [1-9]\d*\n/)
      assert.match(text, /haraka_queue_oldest_queued_seconds [0-9.]+\n/)
      assert.match(text, /haraka_spool_bytes 0\n/)
      assert.match(text, /haraka_node_memory_rss_bytes [1-9]/)
    } finally {
      await s.stop()
    }
  })

  it('event-loop lag: a stall shows in the sample that waited for it, not in every later one', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    let clock = 0
    const registry = new Registry()
    const stop = collectProcessMetrics(registry, () => clock)
    try {
      await registry.collect()
      // the first tick runs 1.5 s late, the next three on time after it
      for (const at of [2500, 3500, 4500, 5500]) {
        clock = at
        t.mock.timers.tick(1000)
      }
      const lag = registry.snapshot().find((f) => f.name === 'haraka_node_event_loop_lag_seconds')
      assert.equal(lag?.type, 'histogram')
      if (lag?.type !== 'histogram') return
      const [, s] = lag.series[0] as (typeof lag.series)[number]
      assert.deepEqual([s.count, s.sum], [4, 1.5])
    } finally {
      stop()
    }
  })

  it('a spool pause is counted, and the open spool bytes follow the spool files', async () => {
    const registry = new Registry()
    const stop = subscribeMetrics(registry)
    try {
      diagnostics_channel.channel('haraka:spool:pause').publish({ session: 'S1' })
      const text = renderSnapshot(registry.snapshot())
      assert.match(text, /haraka_spool_pauses_total 1\n/)
    } finally {
      stop()
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-metrics-spool-'))
    try {
      const spool = new Spool(dir)
      spool.write(Buffer.alloc(5000))
      assert.equal(openSpoolBytes(), 5000)
      spool.write(Buffer.alloc(100))
      assert.equal(openSpoolBytes(), 5100)
      await spool.close()
      assert.equal(openSpoolBytes(), 0)
      await spool.close()
      assert.equal(openSpoolBytes(), 0)
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  })

  it('process gauges: memory at once, event-loop lag and GC from the first scrape on', async () => {
    const registry = new Registry()
    const stop = collectProcessMetrics(registry)
    try {
      const first = renderSnapshot(await registry.collect())
      assert.match(first, /haraka_node_memory_heap_used_bytes [1-9]/)
      assert.match(first, /haraka_node_memory_external_bytes [0-9]/)
      assert.doesNotMatch(first, /haraka_node_event_loop_lag_seconds_count/)
      // enough short-lived objects for a collection or two while the observer runs
      const junk: unknown[][] = []
      for (let i = 0; i < 40; i++) {
        junk.push(Array.from({ length: 50_000 }, (_, j) => ({ i, j, s: `string ${j}` })))
        await tick()
      }
      assert.equal(junk.length, 40)
      await new Promise((r) => setTimeout(r, 1100))
      const second = renderSnapshot(await registry.collect())
      assert.match(second, /haraka_node_event_loop_lag_seconds_count \d+/)
      assert.match(second, /haraka_node_gc_runs_total\{kind="(minor|major|incremental)"\} [1-9]/)
      assert.match(second, /haraka_node_gc_pause_seconds_count\{kind="(minor|major|incremental)"\} [1-9]/)
    } finally {
      stop()
    }
  })

  it('counts TLS handshakes, their failures, refused connections and backpressure pauses', async () => {
    const registry = new Registry()
    const stop = subscribeMetrics(registry)
    try {
      diagnostics_channel.channel('haraka:tls:handshake').publish({
        side: 'inbound',
        version: 'TLSv1.3',
        group: 'X25519MLKEM768',
        durationMs: 12.5,
      })
      diagnostics_channel.channel('haraka:tls:handshake').publish({
        side: 'outbound',
        version: 'TLSv1.3',
        group: 'X25519',
        durationMs: 30,
      })
      diagnostics_channel
        .channel('haraka:tls:handshake:failed')
        .publish({ side: 'inbound', error: 'EPROTO', durationMs: 3 })
      diagnostics_channel
        .channel('haraka:tls:handshake:failed')
        .publish({ side: 'inbound', error: 'timeout', durationMs: 10000 })
      diagnostics_channel
        .channel('haraka:listener:refused')
        .publish({ protocol: 'smtp', reason: 'max_connections_per_ip' })
      diagnostics_channel.channel('haraka:listener:refused').publish({ protocol: 'imap', reason: 'max_connections' })
      diagnostics_channel
        .channel('haraka:connection:pause')
        .publish({ session: 'S1', side: 'inbound', reason: 'write' })
      diagnostics_channel
        .channel('haraka:connection:pause')
        .publish({ session: 'S2', side: 'outbound', reason: 'buffer' })
      const text = renderSnapshot(registry.snapshot())
      assert.match(text, /haraka_tls_handshakes_total\{side="inbound",version="TLSv1.3",group="X25519MLKEM768"\} 1\n/)
      assert.match(text, /haraka_tls_handshakes_total\{side="outbound",version="TLSv1.3",group="X25519"\} 1\n/)
      assert.match(text, /haraka_tls_handshake_failures_total\{side="inbound",error="EPROTO"\} 1\n/)
      assert.match(text, /haraka_tls_handshake_failures_total\{side="inbound",error="timeout"\} 1\n/)
      assert.match(text, /haraka_tls_handshake_duration_seconds_sum\{side="inbound"\} 0\.0125\n/)
      assert.match(text, /haraka_listener_refused_total\{protocol="smtp",reason="max_connections_per_ip"\} 1\n/)
      assert.match(text, /haraka_listener_refused_total\{protocol="imap",reason="max_connections"\} 1\n/)
      assert.match(text, /haraka_connection_pauses_total\{side="inbound",reason="write"\} 1\n/)
      assert.match(text, /haraka_connection_pauses_total\{side="outbound",reason="buffer"\} 1\n/)
    } finally {
      stop()
    }
  })

  it('counts auth attempts and bans by scope, never by address or user', async () => {
    const registry = new Registry()
    const stop = subscribeMetrics(registry)
    try {
      diagnostics_channel.channel('haraka:auth').publish({
        session: 'S1',
        protocol: 'smtp',
        mechanism: 'PLAIN',
        result: 'ok',
      })
      diagnostics_channel.channel('haraka:auth').publish({
        session: 'S1',
        protocol: 'imap',
        mechanism: 'LOGIN',
        result: 'bad-credentials',
      })
      diagnostics_channel.channel('haraka:auth').publish({
        session: 'S1',
        protocol: 'imap',
        mechanism: 'SCRAM-SHA-256',
        result: 'too-many-attempts',
      })
      diagnostics_channel.channel('haraka:auth:impersonation').publish({ session: 'S1', protocol: 'imap' })
      diagnostics_channel.channel('haraka:ban').publish({ event: 'banned', scope: 'ip', origin: 'auto' })
      diagnostics_channel.channel('haraka:ban').publish({ event: 'banned', scope: 'account', origin: 'auto' })
      diagnostics_channel.channel('haraka:ban').publish({ event: 'hit', scope: 'ip' })
      diagnostics_channel.channel('haraka:ban').publish({ event: 'lifted', scope: 'ip' })
      const text = renderSnapshot(registry.snapshot())
      assert.match(text, /haraka_auth_attempts_total\{protocol="smtp",mechanism="PLAIN",result="ok"\} 1\n/)
      assert.match(text, /haraka_auth_attempts_total\{protocol="imap",mechanism="LOGIN",result="bad-credentials"\} 1\n/)
      assert.match(
        text,
        /haraka_auth_attempts_total\{protocol="imap",mechanism="SCRAM-SHA-256",result="too-many-attempts"\} 1\n/,
      )
      assert.match(text, /haraka_auth_impersonations_total\{protocol="imap"\} 1\n/)
      assert.match(text, /haraka_bans_total\{scope="ip",origin="auto"\} 1\n/)
      assert.match(text, /haraka_bans_total\{scope="account",origin="auto"\} 1\n/)
      assert.match(text, /haraka_ban_hits_total\{scope="ip"\} 1\n/)
      assert.match(text, /haraka_bans_lifted_total\{scope="ip"\} 1\n/)
      assert.doesNotMatch(text, /S1|192\.0\.2/)
    } finally {
      stop()
    }
  })

  it('counts SPF, DKIM, ARC and DMARC results (skipped too) and DKIM signing', async () => {
    const registry = new Registry()
    const stop = subscribeMetrics(registry)
    try {
      const check = (plugin: string, findings: Record<string, unknown>, skip?: string) =>
        diagnostics_channel
          .channel('haraka:check')
          .publish({ plugin, hook: 'data_post', findings, skip, session: 'S1', txn: 'S1.1' })
      check('spf', { mfrom: 'pass', domain: 'example.com' })
      check('spf', { mfrom: 'fail', domain: 'example.com' })
      check('spf', {}, 'when')
      check('dkim', { result: 'pass', pass: ['a.test'], fail: ['b.test', 'c.test'], signatures: 3 })
      check('dkim', { result: 'none', pass: [], fail: [], signatures: 0 })
      check('dmarc', { result: 'fail', policy: 'reject', disposition: 'reject' })
      check('arc', { result: 'none', instance: 0 })
      check('dnsbl', { listed: true })
      diagnostics_channel.channel('haraka:dkim:sign').publish({
        session: 'S2',
        txn: 'S2.1',
        result: 'signed',
        algorithms: ['rsa-sha256', 'ed25519-sha256'],
      })
      diagnostics_channel
        .channel('haraka:dkim:sign')
        .publish({ session: 'S2', txn: 'S2.1', result: 'no-key', algorithms: [] })
      const text = renderSnapshot(registry.snapshot())
      assert.match(text, /haraka_mail_auth_results_total\{check="spf",result="pass"\} 1\n/)
      assert.match(text, /haraka_mail_auth_results_total\{check="spf",result="fail"\} 1\n/)
      assert.match(text, /haraka_mail_auth_results_total\{check="spf",result="skipped"\} 1\n/)
      assert.match(text, /haraka_mail_auth_results_total\{check="dkim",result="pass"\} 1\n/)
      assert.match(text, /haraka_mail_auth_results_total\{check="dmarc",result="fail"\} 1\n/)
      assert.match(text, /haraka_mail_auth_results_total\{check="arc",result="none"\} 1\n/)
      assert.match(text, /haraka_dkim_signatures_verified_total\{result="pass"\} 1\n/)
      assert.match(text, /haraka_dkim_signatures_verified_total\{result="fail"\} 2\n/)
      assert.doesNotMatch(text, /dnsbl|example\.com|a\.test/)
      assert.match(text, /haraka_dkim_signing_total\{result="signed"\} 1\n/)
      assert.match(text, /haraka_dkim_signing_total\{result="no-key"\} 1\n/)
      assert.match(text, /haraka_dkim_signatures_added_total\{algorithm="rsa-sha256"\} 1\n/)
      assert.match(text, /haraka_dkim_signatures_added_total\{algorithm="ed25519-sha256"\} 1\n/)
    } finally {
      stop()
    }
  })

  it('counts delivery attempts and recipients by outcome and provider, with latency', async () => {
    const registry = new Registry()
    const stop = subscribeMetrics(registry)
    try {
      const end = diagnostics_channel.channel('haraka:delivery:end')
      const start = diagnostics_channel.channel('haraka:delivery:start')
      start.publish({ queue: 'Q1', attempt: 1, destination: { domain: 'gmail.com' }, traceId: 'T1' })
      start.publish({ queue: 'Q9' })
      const mid = renderSnapshot(registry.snapshot())
      assert.match(mid, /haraka_delivery_active\{step="outbound"\} 1\n/)
      assert.match(mid, /haraka_delivery_active\{step="local"\} 1\n/)
      start.publish({ queue: 'Q2', attempt: 2, destination: { domain: 'other.test' }, traceId: 'T2' })
      end.publish({
        queue: 'Q1',
        attempt: 1,
        traceId: 'T1',
        provider: 'google',
        durationMs: 1500,
        queuedMs: 90_000,
        results: { delivered: 2, bounced: 1, deferred: 0, delayed: 0 },
        failures: { bounced: { invalid_recipient: 1 }, deferred: {} },
      })
      end.publish({
        queue: 'Q2',
        attempt: 2,
        traceId: 'T2',
        provider: 'other',
        durationMs: 500,
        queuedMs: 3_600_000,
        results: { delivered: 0, bounced: 0, deferred: 1, delayed: 0 },
        failures: { bounced: {}, deferred: { rate_limit: 1 } },
      })
      end.publish({
        queue: 'Q9',
        traceId: 'T9',
        durationMs: 20,
        queuedMs: 5000,
        outcomes: new Map([
          ['a@x', { outcome: 'stored' }],
          [
            'b@x',
            { outcome: 'rejected', reply: { code: 550, lines: ['no'] }, dsn: { action: 'failed', status: '5.1.1' } },
          ],
        ]),
      })
      const text = renderSnapshot(registry.snapshot())
      assert.match(text, /haraka_delivery_attempts_total\{step="outbound",result="delivered",provider="google"\} 1\n/)
      assert.match(text, /haraka_delivery_attempts_total\{step="outbound",result="bounced",provider="google"\} 1\n/)
      assert.match(text, /haraka_delivery_attempts_total\{step="outbound",result="deferred",provider="other"\} 1\n/)
      assert.match(text, /haraka_delivery_recipients_total\{step="outbound",result="delivered",provider="google"\} 2\n/)
      assert.match(text, /haraka_delivery_recipients_total\{step="outbound",result="bounced",provider="google"\} 1\n/)
      assert.match(text, /haraka_delivery_recipients_total\{step="outbound",result="deferred",provider="other"\} 1\n/)
      assert.match(
        text,
        /haraka_delivery_failures_total\{result="bounced",category="invalid_recipient",provider="google"\} 1\n/,
      )
      assert.match(
        text,
        /haraka_delivery_failures_total\{result="deferred",category="rate_limit",provider="other"\} 1\n/,
      )
      assert.match(text, /haraka_delivery_attempts_total\{step="local",result="stored",provider="local"\} 1\n/)
      assert.match(text, /haraka_delivery_recipients_total\{step="local",result="rejected",provider="local"\} 1\n/)
      assert.match(text, /haraka_delivery_active\{step="outbound"\} 0\n/)
      assert.match(text, /haraka_delivery_active\{step="local"\} 0\n/)
      assert.match(text, /haraka_delivery_attempt_duration_seconds_sum\{step="outbound"\} 2\n/)
      assert.match(text, /haraka_delivery_attempt_duration_seconds_count\{step="local"\} 1\n/)
      // queued-to-delivered time: delivered recipients only, by provider
      assert.match(text, /haraka_delivery_latency_seconds_count\{provider="google"\} 1\n/)
      assert.match(text, /haraka_delivery_latency_seconds_sum\{provider="google"\} 90\n/)
      assert.match(text, /haraka_delivery_latency_seconds_count\{provider="local"\} 1\n/)
      assert.doesNotMatch(text, /haraka_delivery_latency_seconds_count\{provider="other"\}/)
      assert.doesNotMatch(text, /gmail|Q1|T1/)
    } finally {
      stop()
    }
  })

  it('counts DNS lookups by type and result with their time', async () => {
    const registry = new Registry()
    const stop = subscribeMetrics(registry)
    try {
      const lookup = diagnostics_channel.channel('haraka:dns:lookup')
      lookup.publish({ type: 'MX', result: 'ok', durationMs: 25 })
      lookup.publish({ type: 'MX', result: 'ok', durationMs: 5 })
      lookup.publish({ type: 'TXT', result: 'nxdomain', durationMs: 12 })
      lookup.publish({ type: 'PTR', result: 'temperror', durationMs: 1 })
      lookup.publish({ type: 'TLSA', result: 'error', error: 'DNS_UNSUPPORTED', durationMs: 0 })
      const text = renderSnapshot(registry.snapshot())
      assert.match(text, /haraka_dns_lookups_total\{type="MX",result="ok"\} 2\n/)
      assert.match(text, /haraka_dns_lookups_total\{type="TXT",result="nxdomain"\} 1\n/)
      assert.match(text, /haraka_dns_lookups_total\{type="TLSA",result="error"\} 1\n/)
      assert.match(text, /haraka_dns_lookup_duration_seconds_count\{type="MX"\} 2\n/)
      assert.match(text, /haraka_dns_lookup_duration_seconds_sum\{type="MX"\} 0\.03\d*\n/)
    } finally {
      stop()
    }
  })

  it('counts commands of every protocol by status with their time', async () => {
    const registry = new Registry()
    const stop = subscribeMetrics(registry)
    try {
      const command = diagnostics_channel.channel('haraka:command')
      command.publish({ protocol: 'imap', command: 'FETCH', status: 'OK', durationMs: 4, session: 'S1', txn: null })
      command.publish({ protocol: 'imap', command: 'FETCH', status: 'OK', durationMs: 6, session: 'S1', txn: null })
      command.publish({ protocol: 'pop3', command: 'RETR', status: 'ok', durationMs: 20, session: 'S2', txn: null })
      command.publish({
        protocol: 'jmap',
        command: 'Email/query',
        status: 'ok',
        durationMs: 12,
        session: 'S3',
        txn: null,
      })
      command.publish({ protocol: 'dav', command: 'PROPFIND', status: '207', durationMs: 30, session: 'S4', txn: null })
      const text = renderSnapshot(registry.snapshot())
      assert.match(text, /haraka_commands_total\{protocol="imap",command="FETCH",status="OK"\} 2\n/)
      assert.match(text, /haraka_commands_total\{protocol="pop3",command="RETR",status="ok"\} 1\n/)
      assert.match(text, /haraka_commands_total\{protocol="jmap",command="Email\/query",status="ok"\} 1\n/)
      assert.match(text, /haraka_commands_total\{protocol="dav",command="PROPFIND",status="207"\} 1\n/)
      assert.match(text, /haraka_command_duration_seconds_count\{protocol="imap",command="FETCH"\} 2\n/)
      assert.match(text, /haraka_command_duration_seconds_sum\{protocol="imap",command="FETCH"\} 0\.01\d*\n/)
      assert.doesNotMatch(text, /S1|S2/)
    } finally {
      stop()
    }
  })

  it('keeps at most MAX_SERIES series per family; label sets past it fold into an `other` series', () => {
    const registry = new Registry()
    const counter = registry.counter('cap_test_total', 'capped', ['command'])
    const gauge = registry.gauge('cap_test_gauge', 'capped', ['command'])
    const histogram = registry.histogram('cap_test_seconds', 'capped', [1], ['command'])
    for (let i = 0; i < MAX_SERIES + 5; i++) {
      counter.inc({ command: `X${i}` })
      gauge.set(i, { command: `X${i}` })
      histogram.observe(0.5, { command: `X${i}` })
    }
    counter.inc({ command: 'X0' }, 2)
    const families = new Map(registry.snapshot().map((f) => [f.name, f]))
    const values = (name: string) => {
      const f = families.get(name)
      return new Map(f?.type === 'histogram' ? f.series.map(([k, s]) => [k, s.count]) : f?.values)
    }
    const counts = values('haraka_cap_test_total')
    assert.equal(counts.size, MAX_SERIES + 1)
    assert.equal(counts.get('X0'), 3)
    assert.equal(counts.get('other'), 5)
    assert.equal(counts.has(`X${MAX_SERIES}`), false)
    assert.equal(values('haraka_cap_test_gauge').size, MAX_SERIES + 1)
    assert.equal(values('haraka_cap_test_gauge').get('other'), MAX_SERIES + 4)
    assert.equal(values('haraka_cap_test_seconds').size, MAX_SERIES + 1)
    assert.equal(values('haraka_cap_test_seconds').get('other'), 5)
  })

  it('counts store RPC calls by method and result with their time', async () => {
    const registry = new Registry()
    const stop = subscribeMetrics(registry)
    try {
      const rpc = diagnostics_channel.channel('haraka:store:rpc')
      rpc.publish({ method: 'appendRaw', result: 'ok', durationMs: 8 })
      rpc.publish({ method: 'appendRaw', result: 'ok', durationMs: 4 })
      rpc.publish({ method: 'status', result: 'error', error: 'STORE_NO_MAILBOX', durationMs: 1 })
      rpc.publish({ method: 'mailboxes', result: 'unavailable', error: 'STORE_UNAVAILABLE', durationMs: 50 })
      const text = renderSnapshot(registry.snapshot())
      assert.match(text, /haraka_store_rpc_total\{method="appendRaw",result="ok"\} 2\n/)
      assert.match(text, /haraka_store_rpc_total\{method="status",result="error"\} 1\n/)
      assert.match(text, /haraka_store_rpc_total\{method="mailboxes",result="unavailable"\} 1\n/)
      assert.match(text, /haraka_store_rpc_duration_seconds_count\{method="appendRaw"\} 2\n/)
      assert.match(text, /haraka_store_rpc_duration_seconds_sum\{method="appendRaw"\} 0\.012\n/)
    } finally {
      stop()
    }
  })

  it('counts HTTP requests by mount, method and status with their time', async () => {
    const registry = new Registry()
    const stop = subscribeMetrics(registry)
    try {
      const request = diagnostics_channel.channel('haraka:http:request')
      request.publish({ mount: '/jmap', method: 'POST', status: '200', durationMs: 40 })
      request.publish({ mount: '/jmap', method: 'POST', status: '200', durationMs: 60 })
      request.publish({ mount: '/webmail', method: 'GET', status: 'aborted', durationMs: 5 })
      request.publish({ mount: '', method: 'GET', status: '404', durationMs: 1 })
      const text = renderSnapshot(registry.snapshot())
      assert.match(text, /haraka_http_requests_total\{mount="\/jmap",method="POST",status="200"\} 2\n/)
      assert.match(text, /haraka_http_requests_total\{mount="\/webmail",method="GET",status="aborted"\} 1\n/)
      assert.match(text, /haraka_http_requests_total\{mount="",method="GET",status="404"\} 1\n/)
      assert.match(text, /haraka_http_request_duration_seconds_count\{mount="\/jmap"\} 2\n/)
      assert.match(text, /haraka_http_request_duration_seconds_sum\{mount="\/jmap"\} 0\.1\n/)
    } finally {
      stop()
    }
  })

  it('a STARTTLS handshake through the server reaches the registry', async () => {
    const s = await start(
      {
        plugins: [],
        smtp: { 'listener:mx': { host: '127.0.0.1', port: 0, tls: 'starttls' } },
        tls: { main: { key: tlsKey.toString(), cert: tlsCert.toString() } },
      },
      {},
    )
    try {
      const c = await Client.connect(s.port)
      await c.read()
      assert.match(await c.send('EHLO c.test'), /250-STARTTLS/)
      assert.match(await c.send('STARTTLS'), /^220 /)
      await c.starttls()
      // TLS 1.3: the server finishes after the client; a command over TLS proves it did
      assert.match(await c.send('EHLO c.test'), /^250-/)
      c.close()
      await tick()
      const registry = s.server.services.find(metricsServiceRef) as Registry
      const text = await registry.render()
      assert.match(text, /haraka_tls_handshakes_total\{side="inbound",version="TLSv1\.[23]",group="[^"]+"\} 1\n/)
      assert.match(text, /haraka_tls_handshake_duration_seconds_count\{side="inbound"\} 1\n/)
      assert.match(
        text,
        /# HELP haraka_tls_handshakes_total TLS handshakes completed, by side, protocol version and key-exchange group\n/,
      )
      // the fixture certificate expires in 2126: read from tls.ini at scrape
      assert.match(text, /haraka_certificate_expiry_days\{store="tls.ini",name="mx.test"\} 3\d{4}\.\d+\n/)
    } finally {
      await s.stop()
    }
  })

  it('reads the certificate expiry gauge at scrape, by store and first name', async () => {
    const registry = new Registry()
    const day = 86_400_000
    const now = Date.now()
    const stop = subscribeMetrics(registry, {
      certificates: async () => [
        { store: 'acme', names: ['mail.example.com', 'example.com'], notAfter: now + 30 * day },
        { store: 'tls.ini', names: ['mx.test'], notAfter: now + 2 * day },
      ],
    })
    try {
      const text = renderSnapshot(await registry.collect())
      // read at once, so the fraction of a day that passed may round to the whole number
      assert.match(text, /haraka_certificate_expiry_days\{store="acme",name="mail.example.com"\} 29\.9\d+|30\n/)
      assert.match(text, /haraka_certificate_expiry_days\{store="tls.ini",name="mx.test"\} 1\.9\d+|2\n/)
      assert.match(
        text,
        /# HELP haraka_certificate_expiry_days Days until a TLS certificate expires, by the store serving it and its first name\n/,
      )
    } finally {
      stop()
    }
    // without the option the family exists and stays empty
    const bare = new Registry()
    subscribeMetrics(bare)()
    assert.doesNotMatch(renderSnapshot(await bare.collect()), /haraka_certificate_expiry_days\{/)
  })

  it('unsubscribing detaches the channels and the collectors', async () => {
    const registry = new Registry()
    const stop = subscribeMetrics(registry, { queue: async () => null })
    diagnostics_channel.channel('haraka:session:start').publish({ session: 'S1', protocol: 'smtp' })
    await registry.collect()
    stop()
    diagnostics_channel.channel('haraka:session:start').publish({ session: 'S2', protocol: 'smtp' })
    diagnostics_channel.channel('haraka:spool:pause').publish({ session: 'S2' })
    const text = renderSnapshot(await registry.collect())
    assert.match(text, /haraka_sessions_total\{protocol="smtp"\} 1\n/)
    assert.match(text, /haraka_spool_pauses_total 0\n/)
  })
})
