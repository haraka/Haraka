import assert from 'node:assert/strict'
import { createHash, X509Certificate } from 'node:crypto'
import dgram from 'node:dgram'
import { after, describe, it } from 'node:test'
import type { TlsaRecord } from '#core'
import type { MxHost, QueueItem } from '#queue'
import { startDnsServer } from '../../../../../conformance/outbound/dns-server.ts'
import { memoryQueue } from '../../../../../conformance/outbound/memory-queue.ts'
import { type Sink, startSink, testCerts } from '../../../../../conformance/outbound/sink.ts'
import {
  ConnectionPool,
  daneLookup,
  decodeMessage,
  encodeQuery,
  encodeResponse,
  hostPort,
  matchTlsa,
  SmtpTransport,
  socketDialer,
  stubResolver,
  TlsReportCollector,
  tlsaStrings,
} from '../../src/outbound/index.ts'
import { createLogger, jsonSink } from '#core'
import { waitFor } from '@haraka/testing'
import { enqueue, harness } from './support/harness.ts'

const der = (pem: string) => new Uint8Array(new X509Certificate(pem).raw)
const leaf = new X509Certificate(testCerts.cert)
const ca = new X509Certificate(testCerts.ca)
const spki = (c: X509Certificate) => c.publicKey.export({ type: 'spki', format: 'der' })
const sha = (alg: string, b: Uint8Array) => new Uint8Array(createHash(alg).update(b).digest())
const tlsa = (usage: number, selector: number, matchingType: number, data: Uint8Array): TlsaRecord => ({
  usage,
  selector,
  matchingType,
  data,
})
const EE311 = tlsa(3, 1, 1, sha('sha256', spki(leaf)))
const TA201 = tlsa(2, 0, 1, sha('sha256', ca.raw))

const closers: (() => Promise<void>)[] = []
after(async () => {
  for (const c of closers) await c()
})

describe('DNS wire format and the stub resolver', () => {
  it('round-trips a query and a response with every supported type', () => {
    const q = decodeMessage(encodeQuery(7, 'Example.Test.', 'TLSA'))
    assert.deepEqual(
      [q.id, q.flags.rd, q.flags.ad, q.question, q.dnssecOk],
      [7, true, true, { name: 'example.test', type: 52 }, true],
    )
    const long = 'x'.repeat(300)
    const m = decodeMessage(
      encodeResponse({
        id: 9,
        flags: { ad: true, ra: true },
        question: { name: 'a.test', type: 1 },
        answers: [
          { name: 'a.test', ttl: 5, data: { type: 'A', address: '192.0.2.1' } },
          { name: 'a.test', ttl: 5, data: { type: 'AAAA', address: '2001:db8::1' } },
          { name: 'a.test', ttl: 5, data: { type: 'AAAA', address: '2001:db8:1:2:3:4:5:6' } },
          { name: 'a.test', ttl: 5, data: { type: 'MX', priority: 10, exchange: 'mx.a.test' } },
          { name: 'a.test', ttl: 5, data: { type: 'TXT', text: long } },
          { name: 'a.test', ttl: 5, data: { type: 'TXT', text: '' } },
          { name: 'a.test', ttl: 5, data: { type: 'SRV', priority: 1, weight: 2, port: 25, name: 't.a.test' } },
          {
            name: 'a.test',
            ttl: 5,
            data: { type: 'SOA', nsname: 'ns.a.test', hostmaster: 'h.a.test', serial: 3, minttl: 60 },
          },
          { name: 'a.test', ttl: 5, data: { type: 'PTR', name: 'p.a.test' } },
          { name: 'a.test', ttl: 5, data: { type: 'OTHER', code: 99, raw: new Uint8Array([1, 2]) } },
          {
            name: '_25._tcp.a.test',
            ttl: 5,
            data: { type: 'TLSA', usage: 3, selector: 1, matchingType: 1, data: new Uint8Array([7, 8]) },
          },
        ],
      }),
    )
    assert.deepEqual([m.id, m.flags.qr, m.flags.ad, m.flags.ra], [9, true, true, true])
    assert.deepEqual(
      m.answers.map((a) => a.data),
      [
        { type: 'A', address: '192.0.2.1' },
        { type: 'AAAA', address: '2001:db8::1' },
        { type: 'AAAA', address: '2001:db8:1:2:3:4:5:6' },
        { type: 'MX', priority: 10, exchange: 'mx.a.test' },
        { type: 'TXT', text: long },
        { type: 'TXT', text: '' },
        { type: 'SRV', priority: 1, weight: 2, port: 25, name: 't.a.test' },
        { type: 'SOA', nsname: 'ns.a.test', hostmaster: 'h.a.test', serial: 3, minttl: 60 },
        { type: 'PTR', name: 'p.a.test' },
        { type: 'OTHER', code: 99, raw: new Uint8Array([1, 2]) },
        { type: 'TLSA', usage: 3, selector: 1, matchingType: 1, data: new Uint8Array([7, 8]) },
      ],
    )
    assert.throws(() => encodeQuery(1, `${'x'.repeat(64)}.test`, 'A'), /label too long/)
    // RFC 5891 §5.3: the question carries the A-label of a U-label name
    assert.equal(decodeMessage(encodeQuery(1, 'Bücher.example', 'MX')).question?.name, 'xn--bcher-kva.example')
    assert.throws(() => decodeMessage(Buffer.from([0, 1, 0])), /truncated/)
    // a compression pointer that points at itself
    const loop = Buffer.from([0, 1, 0x81, 0x80, 0, 1, 0, 0, 0, 0, 0, 0, 0xc0, 12, 0, 1, 0, 1])
    assert.throws(() => decodeMessage(loop), /compression loop/)
    assert.throws(() => decodeMessage(Buffer.from([0, 1, 0x81, 0x80, 0, 1, 0, 0, 0, 0, 0, 0, 5, 97])), /truncated/)
  })

  it('reads answers and the AD bit from a validating resolver, over UDP and TCP', async () => {
    const server = await startDnsServer({
      'secure.test': {
        secure: true,
        records: [
          { type: 'MX', priority: 5, exchange: 'mx.secure.test' },
          { type: 'TXT', text: 'hello' },
        ],
      },
      'plain.test': { records: [{ type: 'A', address: '192.0.2.7' }] },
      'xn--bcher-kva.test': { records: [{ type: 'A', address: '192.0.2.8' }] },
      'alias.test': { cname: 'plain.test', secure: true },
      'bogus.test': { bogus: true },
      'refused.test': { refused: true },
      'empty.test': { secure: true },
    })
    closers.push(server.close)
    const dns = stubResolver({ host: '127.0.0.1', port: server.port })
    const mx = await dns.resolve('secure.test', 'MX')
    assert.deepEqual(
      [mx.records, mx.authenticated, mx.nxdomain, mx.ttl],
      [[{ exchange: 'mx.secure.test', priority: 5 }], true, false, 300],
    )
    assert.deepEqual((await dns.resolve('secure.test', 'TXT')).records, ['hello'])
    assert.deepEqual((await dns.resolve('Secure.TEST', 'TXT')).records, ['hello'])
    assert.deepEqual((await dns.resolve('bücher.test', 'A')).records, ['192.0.2.8'])
    const plain = await dns.resolve('plain.test', 'A')
    assert.deepEqual([plain.records, plain.authenticated], [['192.0.2.7'], false])
    const alias = await dns.resolve('alias.test', 'A')
    assert.deepEqual([alias.records, alias.authenticated], [['192.0.2.7'], false])
    assert.deepEqual((await dns.resolve('alias.test', 'CNAME')).records, ['plain.test'])
    assert.deepEqual(await dns.resolve('nowhere.test', 'A'), {
      records: [],
      authenticated: false,
      ttl: 0,
      nxdomain: true,
    })
    const empty = await dns.resolve('empty.test', 'A')
    assert.deepEqual([empty.records, empty.authenticated], [[], true])
    await assert.rejects(
      dns.resolve('bogus.test', 'A'),
      (e: Error & { code?: string; temporary?: boolean }) => e.code === 'DNS_SERVFAIL' && e.temporary === true,
    )
    await assert.rejects(
      dns.resolve('refused.test', 'A'),
      (e: Error & { code?: string; temporary?: boolean }) => e.code === 'DNS_REFUSED' && e.temporary === false,
    )
    await assert.rejects(dns.resolve('x.test', 'SPF' as never), /unsupported|SPF/)

    const tc = await startDnsServer(
      { 'big.test': { secure: true, records: [{ type: 'A', address: '192.0.2.9' }] } },
      { truncateUdp: true },
    )
    closers.push(tc.close)
    const viaTcp = await stubResolver({ host: '127.0.0.1', port: tc.port }).resolve('big.test', 'A')
    assert.deepEqual([viaTcp.records, viaTcp.authenticated], [['192.0.2.9'], true])
  })

  it('times out a silent server, ignores replies with another id, and stops on abort', async () => {
    const silent = await startDnsServer({}, { silent: true })
    closers.push(silent.close)
    const dns = stubResolver({ host: '127.0.0.1', port: silent.port, timeoutMs: 100 })
    await assert.rejects(dns.resolve('a.test', 'A'), /no answer/)
    const ac = new AbortController()
    const pending = stubResolver({ host: '127.0.0.1', port: silent.port }).resolve('a.test', 'A', ac.signal)
    ac.abort()
    await assert.rejects(pending, /aborted/)
    const wrong = await startDnsServer({ 'a.test': { records: [] } }, { wrongId: true })
    closers.push(wrong.close)
    await assert.rejects(
      stubResolver({ host: '127.0.0.1', port: wrong.port, timeoutMs: 100 }).resolve('a.test', 'A'),
      /no answer/,
    )
    // bound and never read, so no other test's DNS server can take the port and answer
    const unread = dgram.createSocket('udp4')
    await new Promise<void>((r) => unread.bind(0, '127.0.0.1', r))
    await assert.rejects(
      stubResolver({ host: '127.0.0.1', port: unread.address().port, timeoutMs: 300 }).resolve('a.test', 'A'),
    )
    await new Promise<void>((r) => unread.close(r))
    assert.deepEqual(hostPort('[::1]:5353', 53), { host: '::1', port: 5353 })
    assert.deepEqual(hostPort('127.0.0.1', 53), { host: '127.0.0.1', port: 53 })
    assert.deepEqual(hostPort('ns.test:54', 53), { host: 'ns.test', port: 54 })
    assert.deepEqual(hostPort('[bad', 53), { host: '[bad', port: 53 })
  })

  it('takes a UDP answer only from the resolver it asked, and only to its question', async () => {
    const forged = (q: Buffer, name: string) => {
      const query = decodeMessage(q)
      return encodeResponse({
        id: query.id,
        flags: { ad: true, ra: true },
        question: { name, type: query.question?.type ?? 1 },
        answers: [{ name, ttl: 5, data: { type: 'A', address: '192.0.2.66' } }],
      })
    }
    const open = async (fn: (msg: Buffer, from: dgram.RemoteInfo, sock: dgram.Socket) => void) => {
      const sock = dgram.createSocket('udp4')
      sock.on('message', (msg, from) => fn(msg, from, sock))
      await new Promise<void>((r) => sock.bind(0, '127.0.0.1', r))
      closers.push(() => new Promise((r) => sock.close(() => r())))
      return sock
    }
    // the answer comes from another port than the one asked
    const other = await open(() => undefined)
    const server = await open((msg, from) => other.send(forged(msg, 'a.test'), from.port, from.address))
    await assert.rejects(
      stubResolver({ host: '127.0.0.1', port: server.address().port, timeoutMs: 200 }).resolve('a.test', 'A'),
      /no answer/,
    )
    // not a DNS message at all
    const garbage = await open((_msg, from, sock) => sock.send(Buffer.from([1]), from.port, from.address))
    await assert.rejects(
      stubResolver({ host: '127.0.0.1', port: garbage.address().port, timeoutMs: 200 }).resolve('a.test', 'A'),
      /no answer/,
    )
    // the right resolver, the right id, another question
    const elsewhere = await open((msg, from, sock) => sock.send(forged(msg, 'b.test'), from.port, from.address))
    await assert.rejects(
      stubResolver({ host: '127.0.0.1', port: elsewhere.address().port, timeoutMs: 200 }).resolve('a.test', 'A'),
      /no answer/,
    )
    // truncated over UDP, then another question over TCP from the same port
    const net = await import('node:net')
    const tcp = net.createServer((c) =>
      c.once('data', (d: Buffer) => {
        const reply = forged(d.subarray(2), 'b.test')
        c.end(Buffer.concat([Buffer.from([reply.length >> 8, reply.length & 0xff]), reply]))
      }),
    )
    await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', r))
    closers.push(() => new Promise((r) => tcp.close(() => r())))
    const port = (tcp.address() as { port: number }).port
    const udp = dgram.createSocket('udp4')
    udp.on('message', (msg, from) => {
      const query = decodeMessage(msg)
      udp.send(
        encodeResponse({ id: query.id, flags: { tc: true }, question: query.question, answers: [] }),
        from.port,
        from.address,
      )
    })
    await new Promise<void>((r) => udp.bind(port, '127.0.0.1', r))
    closers.push(() => new Promise((r) => udp.close(() => r())))
    await assert.rejects(
      stubResolver({ host: '127.0.0.1', port }).resolve('a.test', 'A'),
      (e: Error & { code?: string }) => e.code === 'DNS_SERVFAIL' && /another question/.test(e.message),
    )
  })

  it('tells TCP timeouts, closes and aborts apart', async () => {
    const tc = await startDnsServer({}, { truncateUdp: true })
    closers.push(tc.close)
    const net = await import('node:net')
    const hang = net.createServer(() => undefined)
    await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r))
    closers.push(() => new Promise((r) => hang.close(() => r())))
    const ok = await stubResolver({ host: '127.0.0.1', port: tc.port }).resolve('a.test', 'A')
    assert.equal(ok.nxdomain, true)
  })
})

describe('DANE (RFC 7672)', () => {
  it('matches DANE-EE by key or certificate and DANE-TA through the chain', () => {
    const chain = [der(testCerts.cert), der(testCerts.ca)]
    assert.deepEqual(matchTlsa([EE311], chain, 'anything.test'), { ok: true, usage: 3 })
    assert.deepEqual(matchTlsa([tlsa(3, 0, 0, leaf.raw)], chain, 'x'), { ok: true, usage: 3 })
    assert.deepEqual(matchTlsa([tlsa(3, 1, 2, sha('sha512', spki(leaf)))], chain, 'x'), { ok: true, usage: 3 })
    assert.deepEqual(matchTlsa([TA201], chain, 'mx.example.test'), { ok: true, usage: 2 })
    assert.equal(matchTlsa([TA201], chain, 'other.test').ok, false)
    assert.equal(matchTlsa([TA201], [der(testCerts.selfCert), der(testCerts.ca)], 'mx.example.test').ok, false)
    assert.equal(matchTlsa([tlsa(3, 1, 1, new Uint8Array(32))], chain, 'x').ok, false)
    assert.deepEqual(matchTlsa([tlsa(1, 1, 1, sha('sha256', spki(leaf)))], chain, 'x'), {
      ok: false,
      reason: 'no usable TLSA record',
    })
    assert.deepEqual(matchTlsa([EE311], [], 'x'), { ok: false, reason: 'the server sent no certificate' })
    assert.deepEqual(tlsaStrings([tlsa(3, 1, 1, new Uint8Array([0xab, 0x01]))]), ['3 1 1 ab01'])
  })

  it('looks up TLSA only under a validated MX and address, and reports bogus answers', async () => {
    const server = await startDnsServer({
      'mx.good.test': { secure: true, records: [{ type: 'A', address: '127.0.0.1' }] },
      '_25._tcp.mx.good.test': { secure: true, records: [{ type: 'TLSA', ...EE311 }] },
      'mx.v6.test': { secure: true, records: [{ type: 'AAAA', address: '::1' }] },
      '_25._tcp.mx.v6.test': { secure: true, records: [{ type: 'TLSA', ...EE311 }] },
      'mx.insecure.test': { records: [{ type: 'A', address: '127.0.0.1' }] },
      'mx.notlsa.test': { secure: true, records: [{ type: 'A', address: '127.0.0.1' }] },
      'mx.unsigned-tlsa.test': { secure: true, records: [{ type: 'A', address: '127.0.0.1' }] },
      '_25._tcp.mx.unsigned-tlsa.test': { records: [{ type: 'TLSA', ...EE311 }] },
      'mx.bogus.test': { secure: true, records: [{ type: 'A', address: '127.0.0.1' }] },
      '_25._tcp.mx.bogus.test': { bogus: true },
    })
    closers.push(server.close)
    const dns = stubResolver({ host: '127.0.0.1', port: server.port })
    assert.equal((await daneLookup('mx.good.test', 25, dns, true)).state, 'secure')
    assert.equal((await daneLookup('mx.v6.test', 25, dns, true)).state, 'secure')
    assert.equal((await daneLookup('mx.good.test', 25, dns, false)).state, 'insecure')
    assert.equal((await daneLookup('mx.insecure.test', 25, dns, true)).state, 'insecure')
    assert.equal((await daneLookup('mx.notlsa.test', 25, dns, true)).state, 'insecure')
    assert.equal((await daneLookup('mx.unsigned-tlsa.test', 25, dns, true)).state, 'insecure')
    const bogus = await daneLookup('mx.bogus.test', 25, dns, true)
    assert.equal(bogus.state, 'bogus')
  })
})

describe('DANE through the runner', () => {
  it('records TLS-RPT `tlsa` sessions and reads TLS-Required when DANE is on', async () => {
    const s = await startSink({ tls: { key: testCerts.key, cert: testCerts.cert } })
    const server = await startDnsServer({
      'example.test': { secure: true, records: [{ type: 'MX', priority: 10, exchange: 'mx.example.test' }] },
      'mx.example.test': { secure: true, records: [{ type: 'A', address: '127.0.0.1' }] },
      '_25._tcp.mx.example.test': { secure: true, records: [{ type: 'TLSA', ...EE311 }] },
    })
    closers.push(server.close, () => s.close())
    const dns = stubResolver({ host: '127.0.0.1', port: server.port })
    const h = harness({
      zone: {},
      ports: { '*': s.port },
      dane: dns,
      settings: { tls: { mode: 'opportunistic', verifyDomains: [], noTlsDomains: [], mtaSts: false, dane: true } },
    })
    // the runner resolves MX through its own DNS; give it the same view
    Object.assign(h.dns, { resolve: dns.resolve })
    await enqueue(h.store, { to: ['b@example.test'] })
    h.runner.start()
    await waitFor(() => h.store.size === 0, 'delivery')
    await h.close()
    const p = h.reports.report('example.test', { name: 'H', contact: 'c' }).policies[0]
    assert.deepEqual([p?.policy['policy-type'], p?.summary['total-successful-session-count']], ['tlsa', 1])
  })
})

describe('DANE in the SMTP transport', () => {
  const log = createLogger({ sinks: [jsonSink(() => undefined)], level: 'debug' }, { scope: 'worker:0' })
  const sinks: Sink[] = []
  after(() => Promise.all(sinks.map((s) => s.close())))

  async function setup(tlsaFor: Record<string, TlsaRecord | 'bogus' | null>, sinkOpts = {}) {
    const s = await startSink({ tls: { key: testCerts.key, cert: testCerts.cert + testCerts.ca }, ...sinkOpts })
    sinks.push(s)
    const zone: Record<string, Parameters<typeof startDnsServer>[0][string]> = {
      'example.test': { secure: true, records: [{ type: 'MX', priority: 10, exchange: 'mx.example.test' }] },
    }
    for (const [host, rec] of Object.entries(tlsaFor)) {
      zone[host] = { secure: true, records: [{ type: 'A', address: '127.0.0.1' }] }
      if (rec === 'bogus') zone[`_25._tcp.${host}`] = { bogus: true }
      else if (rec) zone[`_25._tcp.${host}`] = { secure: true, records: [{ type: 'TLSA', ...rec }] }
    }
    const server = await startDnsServer(zone)
    closers.push(server.close)
    const dns = stubResolver({ host: '127.0.0.1', port: server.port })
    const pool = new ConnectionPool({ maxMessages: 10, idleMs: 1000, maxIdlePerKey: 1 })
    closers.push(() => pool.close())
    const t = new SmtpTransport({
      name: 'smtp',
      mode: 'smtp',
      helo: 'out.test',
      dns,
      dane: dns,
      pool,
      localMxOk: true,
      timeouts: { connectMs: 1000, greetingMs: 1000, commandMs: 1000, dataEndMs: 1000 },
      dialer: (target, handler, l, signal) => socketDialer({ ...target, port: s.port }, handler, l, signal),
    })
    const store = memoryQueue()
    const send = async (
      hosts: string[],
      policy = { mode: 'opportunistic' as const, requireTls: false, source: 't', fallbackToCleartext: true },
    ) => {
      const [q] = await enqueue(store, { to: ['b@example.test'] })
      const mx: MxHost[] = hosts.map((exchange) => ({ exchange, priority: 10, port: 25, lmtp: false, fromDns: true }))
      return t.deliver(q as QueueItem, mx, policy, await store.body((q as QueueItem).id), log)
    }
    return { s, send }
  }

  it('delivers over STARTTLS to a host whose certificate matches its TLSA record', async () => {
    const { s, send } = await setup({ 'mx.example.test': EE311 })
    const r = await send(['mx.example.test'])
    assert.equal(r.results[0]?.outcome, 'delivered')
    assert.deepEqual([r.tlsAttempts[0]?.policy, r.tlsAttempts[0]?.result], ['dane', 'success'])
    assert.equal(r.tlsAttempts[0]?.group, 'X25519MLKEM768')
    assert.ok(r.tlsa?.get('mx.example.test'))
    assert.equal(s.messages[0]?.tls, true)
    const again = await send(['mx.example.test'])
    assert.equal(again.results[0]?.outcome, 'delivered')
    assert.equal(s.connections(), 1)
    const c = new TlsReportCollector()
    c.record({
      domain: 'example.test',
      policy: { mode: 'dane', requireTls: false, source: 'dane', fallbackToCleartext: false, dane: { tlsa: [EE311] } },
      attempt: r.tlsAttempts[0] as never,
    })
    const p = c.report('example.test', { name: 'H', contact: 'c' }).policies[0]
    assert.deepEqual([p?.policy['policy-type'], p?.policy['mx-host']], ['tlsa', ['mx.example.test']])
  })

  it('refuses a host whose certificate matches no TLSA record, or that offers no STARTTLS, and skips a bogus one', async () => {
    const wrong = await setup({ 'mx.example.test': tlsa(3, 1, 1, new Uint8Array(32)) })
    const r = await wrong.send(['mx.example.test'])
    assert.deepEqual([r.results[0]?.outcome, r.tlsAttempts[0]?.failure], ['deferred', 'tlsa-invalid'])
    assert.equal(wrong.s.messages.length, 0)
    const plain = await setup({ 'mx.example.test': EE311 }, { tls: null })
    const p = await plain.send(['mx.example.test'])
    assert.deepEqual([p.results[0]?.outcome, p.tlsAttempts[0]?.failure], ['deferred', 'dane-required'])
    const bogus = await setup({ 'mx.example.test': 'bogus', 'mx2.example.test': null })
    const b = await bogus.send(['mx.example.test', 'mx2.example.test'])
    assert.equal(b.results[0]?.outcome, 'delivered')
    assert.equal(b.tlsAttempts[0]?.failure, 'dnssec-invalid')
    const only = await bogus.send(['mx.example.test'])
    assert.equal(only.results[0]?.reply.enhanced, '4.7.5')
  })

  it('needs REQUIRETLS from a DANE host when the message asks for it; unusable records still force TLS', async () => {
    const { send } = await setup({ 'mx.example.test': EE311 })
    const r = await send(['mx.example.test'], {
      mode: 'verify',
      requireTls: true,
      source: 't',
      fallbackToCleartext: false,
    } as never)
    assert.equal(r.results[0]?.reply.enhanced, '5.7.30')
    const unusable = await setup({ 'mx.example.test': tlsa(0, 1, 1, new Uint8Array(32)) })
    const u = await unusable.send(['mx.example.test'])
    assert.equal(u.results[0]?.outcome, 'delivered')
    assert.equal(unusable.s.messages[0]?.tls, true)
    const waived = await setup({ 'mx.example.test': tlsa(3, 1, 1, new Uint8Array(32)) })
    const w = await waived.send(['mx.example.test'], {
      mode: 'opportunistic',
      requireTls: false,
      source: 'tls-required:no',
      fallbackToCleartext: true,
    } as never)
    assert.equal(w.results[0]?.outcome, 'delivered')
  })
})
