import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { after, describe, it } from 'node:test'
import { definePluginFor } from '#core'
import type { MxHost, OutboundHooks, QueueItem, QueueStore } from '#queue'
import { waitFor } from '@haraka/testing'
import { type Sink, startSink, testCerts } from '../../../../../conformance/outbound/sink.ts'
import { hostList } from '../../src/outbound/index.ts'
import { enqueue, harness } from './support/harness.ts'

const sinks: Sink[] = []
after(() => Promise.all(sinks.map((s) => s.close())))
const sink = async (opts: Parameters<typeof startSink>[0] = {}) => {
  const s = await startSink(opts)
  sinks.push(s)
  return s
}
const selfSigned = { key: testCerts.selfKey, cert: testCerts.selfCert }
const twoMx = {
  'two.test': {
    MX: [
      { exchange: 'mx1.two.test', priority: 1 },
      { exchange: 'mx2.two.test', priority: 2 },
    ],
  },
  'mx1.two.test': { A: ['127.0.0.1'] },
  'mx2.two.test': { A: ['127.0.0.1'] },
}
const required = { mode: 'required', verifyDomains: [], noTlsDomains: [], mtaSts: false } as const

describe('outbound tls=required (v3 #3677)', () => {
  it('skips an MX without STARTTLS and delivers encrypted to the next, whatever its certificate', async () => {
    const plain = await sink()
    const tls = await sink({ tls: selfSigned })
    const h = harness({
      zone: twoMx,
      ports: { 'mx1.two.test': plain.port, 'mx2.two.test': tls.port },
      settings: { tls: required },
    })
    await enqueue(h.store, { to: ['a@two.test'] })
    h.runner.start()
    await waitFor(() => tls.messages.length === 1, 'delivered to mx2')
    assert.equal(plain.messages.length, 0)
    assert.equal(tls.messages[0]?.tls, true)
    await h.close()
  })

  it('defers when no MX offers STARTTLS or the handshake fails', async () => {
    const plain = await sink()
    const broken = await sink({ brokenTls: true })
    const h = harness({
      zone: twoMx,
      ports: { 'mx1.two.test': plain.port, 'mx2.two.test': broken.port },
      settings: { tls: required, retryScheduleMs: [60_000] },
    })
    const [item] = await enqueue(h.store, { to: ['a@two.test'] })
    h.runner.start()
    await waitFor(() => h.runner.counts.deferred === 1, 'deferred')
    assert.equal(plain.messages.length + broken.messages.length, 0)
    const reply = (await h.store.get((item as QueueItem).id))?.rcpts[0]?.lastReply
    assert.equal(reply?.code, 451)
    assert.match(reply?.lines[0] ?? '', /TLS policy required not met/)
    await h.close()
  })

  it("a v3 queue file's force_tls raises opportunistic to required", async () => {
    const plain = await sink()
    const h = harness({ zone: twoMx, ports: { '*': plain.port }, settings: { retryScheduleMs: [60_000] } })
    const store = h.store as QueueStore
    const lease = store.lease.bind(store)
    store.lease = async (...args) =>
      (await lease(...args)).map((l) => ({
        ...l,
        item: {
          ...l.item,
          tlsPolicy: { mode: 'required', requireTls: false, source: 'v3:force_tls', fallbackToCleartext: false },
        },
      }))
    await enqueue(h.store, { to: ['a@two.test'] })
    h.runner.start()
    await waitFor(() => h.runner.counts.deferred === 1, 'deferred')
    assert.equal(plain.messages.length, 0)
    await h.close()
  })
})

const lists = (verify: string[], noTls: string[]) => ({ verify: hostList(verify), noTls: hostList(noTls) })
const opportunistic = { ...required, mode: 'opportunistic' } as const

describe('outbound TLS host lists by MX name or address (v3 tls.ini [outbound])', () => {
  it('no_tls_hosts delivers in cleartext to a listed address under tls=required', async () => {
    const plain = await sink()
    const h = harness({
      zone: twoMx,
      ports: { '*': plain.port },
      settings: { tls: required },
      tlsHosts: lists([], ['127.0.0.0/8']),
    })
    await enqueue(h.store, { to: ['a@two.test'] })
    h.runner.start()
    await waitFor(() => plain.messages.length === 1, 'delivered in cleartext')
    assert.equal(plain.messages[0]?.tls, false)
    await h.close()
  })

  it('force_tls_hosts makes a listed MX name verify its certificate; the next MX takes the mail', async () => {
    const self = await sink({ tls: selfSigned })
    const plain = await sink()
    const h = harness({
      zone: twoMx,
      ports: { 'mx1.two.test': self.port, 'mx2.two.test': plain.port },
      settings: { tls: opportunistic },
      tlsHosts: lists(['MX1.two.test'], []),
    })
    await enqueue(h.store, { to: ['a@two.test'] })
    h.runner.start()
    await waitFor(() => plain.messages.length === 1, 'delivered to mx2')
    assert.equal(self.messages.length, 0)
    await h.close()
  })
})

describe("a get_mx answer's tls (v3 #3677 mx.tls)", () => {
  const getMx = (hosts: (port: number) => MxHost[], port: number) =>
    definePluginFor<OutboundHooks>()({ name: 'mx', hooks: { get_mx: () => hosts(port) } })
  const relay = (port: number, tls: MxHost['tls']): MxHost => ({
    exchange: '127.0.0.1',
    priority: 0,
    port,
    lmtp: false,
    fromDns: false,
    ...(tls && { tls }),
  })

  it('tls=required on the MX defers a host without STARTTLS', async () => {
    const plain = await sink()
    const h = harness({
      zone: twoMx,
      plugins: [getMx((p) => [relay(p, 'required')], plain.port)],
      settings: { tls: opportunistic, retryScheduleMs: [60_000] },
    })
    await enqueue(h.store, { to: ['a@two.test'] })
    h.runner.start()
    await waitFor(() => h.runner.counts.deferred === 1, 'deferred')
    assert.equal(plain.messages.length, 0)
    await h.close()
  })

  it('tls=none on the MX sends in cleartext under tls=required', async () => {
    const tls = await sink({ tls: selfSigned })
    const h = harness({
      zone: twoMx,
      plugins: [getMx((p) => [relay(p, 'none')], tls.port)],
      settings: { tls: required },
    })
    await enqueue(h.store, { to: ['a@two.test'] })
    h.runner.start()
    await waitFor(() => tls.messages.length === 1, 'delivered')
    assert.equal(tls.messages[0]?.tls, false)
    await h.close()
  })
})

describe('outbound client certificate (v3 tls.ini [outbound] key, cert)', () => {
  it('presents the configured certificate when the MX asks for one', async () => {
    // implicit TLS: the sink's connection info holds the handshake's peer certificate from the start
    const s = await sink({
      tls: { key: testCerts.key, cert: testCerts.cert },
      implicitTls: true,
      requestClientCert: true,
    })
    const h = harness({
      zone: twoMx,
      ports: { '*': s.port },
      implicitTls: true,
      clientCert: { key: testCerts.selfKey, cert: testCerts.selfCert },
    })
    await enqueue(h.store, { to: ['a@two.test'] })
    h.runner.start()
    await waitFor(() => s.messages.length === 1, 'delivered')
    assert.equal(s.messages[0]?.clientCert, new X509Certificate(testCerts.selfCert).fingerprint256)
    await h.close()
  })

  // v3 #3675: a client certificate never turns off the check of the server's
  it('still verifies the MX certificate under tls=verify', async () => {
    const self = await sink({ tls: selfSigned })
    const trusted = await sink({ tls: { key: testCerts.key, cert: testCerts.cert } })
    const zone = {
      ...twoMx,
      'two.test': {
        MX: [
          { exchange: 'mx1.two.test', priority: 1 },
          { exchange: 'mx.example.test', priority: 2 },
        ],
      },
      'mx.example.test': { A: ['127.0.0.1'] },
    }
    const h = harness({
      zone,
      ports: { 'mx1.two.test': self.port, 'mx.example.test': trusted.port },
      settings: { tls: { ...required, mode: 'verify' } },
      clientCert: { key: testCerts.selfKey, cert: testCerts.selfCert },
    })
    await enqueue(h.store, { to: ['a@two.test'] })
    h.runner.start()
    await waitFor(() => trusted.messages.length === 1, 'delivered to the verified MX')
    assert.equal(self.messages.length, 0)
    await h.close()
  })

  it('presents none without one', async () => {
    const s = await sink({
      tls: { key: testCerts.key, cert: testCerts.cert },
      implicitTls: true,
      requestClientCert: true,
    })
    const h = harness({ zone: twoMx, ports: { '*': s.port }, implicitTls: true })
    await enqueue(h.store, { to: ['a@two.test'] })
    h.runner.start()
    await waitFor(() => s.messages.length === 1, 'delivered')
    assert.deepEqual([s.messages[0]?.tls, s.messages[0]?.clientCert], [true, null])
    await h.close()
  })
})
