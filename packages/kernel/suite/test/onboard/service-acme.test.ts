import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import type { HarakaService, ServiceContext } from 'haraka'
import { type Zone, zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { type AcmeManagerLike, type AcmeOrder, onboardService, tlsaValue } from '../../src/onboard/index.ts'

// A daemon-style install root (config/ directory), DANE from tls.ini and an ACME manager, without s-auth.
const fixtures = new URL('../../../../../conformance/outbound/fixtures/', import.meta.url)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-onboard-acme-'))
const conf = path.join(tmp, 'config')
const mxPem = fs.readFileSync(new URL('mx.pem', fixtures), 'utf8')
const selfPem = fs.readFileSync(new URL('self.pem', fixtures), 'utf8')
const orders: AcmeOrder[] = []

interface Reply {
  readonly records: { id: string; value: string }[]
  readonly names: string[]
  readonly id: string
  readonly status: string
  readonly certificates: { issuer: string }[]
  readonly orders: unknown[]
}
/** Every name the tests order resolves, in a zone of its own domain. */
const soa = { SOA: [{ nsname: 'ns1.example.test', hostmaster: 'h.example.test', serial: 1, minttl: 900 }] }
const names = [
  'mx1.example.test',
  ...['example.test', 'example.org'].flatMap((d) => ['mta-sts', 'autoconfig', 'autodiscover'].map((l) => `${l}.${d}`)),
]
const resolving: Zone = {
  'example.test': soa,
  'example.org': soa,
  ...Object.fromEntries(names.map((n) => [n, { A: ['192.0.2.1'] }])),
}
const zones = (zone: Zone) => {
  const dns = zoneResolver(zone)
  return {
    dns,
    services: {
      'onboard.dnsAuthority': async (domain: string) => ({
        zone: domain.endsWith('.org') ? 'example.org' : 'example.test',
        negativeTtl: 900,
        dns,
      }),
    } as Record<string, unknown>,
  }
}
let started = 0
let stopped = 0
let acmeDir = ''

const acme: AcmeManagerLike = {
  responder: {
    prefix: '/.well-known/acme-challenge',
    auth: 'none',
    handle: async () => new Response('token.thumb'),
  },
  certStore: {
    name: 'acme',
    lookup: async (name) =>
      name === 'mx2.example.test' ? { key: '', cert: selfPem, names: [name], notAfter: 0 } : null,
  },
  // as the real manager: an order runs in the background and an aborted signal fails it
  order: async (names, signal) => {
    const o: AcmeOrder = {
      id: `o${orders.length + 1}`,
      names: [...names],
      status: 'pending',
      createdAt: new Date(0).toISOString(),
    }
    signal?.addEventListener(
      'abort',
      () => {
        o.status = 'invalid'
      },
      { once: true },
    )
    orders.push(o)
    return [o]
  },
  getOrder: (id) => orders.find((o) => o.id === id) ?? null,
  orders: () => orders,
  failure: () => null,
  certificates: async () => [
    { names: ['mx2.example.test'], notAfter: '2027-01-01T00:00:00.000Z', issuer: 'Test CA', source: 'acme' },
  ],
  start: async () => void started++,
  stop: async () => void stopped++,
}

let service: HarakaService
const noServices = {
  get: () => {
    throw new Error('unused')
  },
  find: (ref: { id: string }) => zones(resolving).services[ref.id],
}

before(async () => {
  fs.mkdirSync(conf, { recursive: true })
  fs.writeFileSync(path.join(conf, 'me'), 'mx1.example.test\n')
  fs.writeFileSync(path.join(conf, 'services'), '')
  fs.writeFileSync(path.join(conf, 'tls_cert.pem'), mxPem)
  fs.writeFileSync(path.join(conf, 'http.ini'), '[main]\nhost=127.0.0.1\nport=0\n')
  fs.writeFileSync(
    path.join(conf, 'onboard.ini'),
    '[main]\nmx=mx1.example.test,mx2.example.test,mx3.example.test\n[dane]\nenabled=true\n[acme]\nenabled=true\n',
  )
})
after(async () => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('DANE records from tls.ini and ACME certificates; ACME routes; responder mounted; lifecycle', async () => {
  const { createConfigLoader } = await import('@haraka/config/schema')
  const { createLogger } = await import('haraka/core')
  const log = createLogger({ sinks: [] }, { scope: 'boot' })
  const config = createConfigLoader({ kind: 'directory', dir: conf, watch: false }, log)
  const ctx = {
    config,
    me: 'mx1.example.test',
    root: tmp,
    log,
    services: noServices,
    kernel: undefined,
    signal: new AbortController().signal,
  } as unknown as ServiceContext
  service = await onboardService({
    dns: zones(resolving).dns,
    acme: (cfg) => {
      acmeDir = cfg.dir
      return acme
    },
  })(ctx)
  assert.equal(acmeDir, path.join(conf, 'acme'))
  assert.deepEqual(
    service.http?.map((m) => m.prefix),
    ['/api/v1/onboard', '/api/v1/todo', '/.well-known/acme-challenge'],
  )
  assert.deepEqual(service.certStores, [acme.certStore])
  await service.start?.()
  await service.drain?.(1000)
  // no certificate for the server's own name yet: starting orders one
  assert.deepEqual(
    orders.map((o) => o.names),
    [['mx1.example.test']],
  )
  orders.length = 0
  assert.equal(started, 1)
  assert.equal(stopped, 1)
  assert.deepEqual(service.health?.(), [{ name: 'onboard', ok: true }])
  const mount = service.http?.[0]
  const res = (await mount?.handle(
    new Request('http://x/api/v1/onboard/domains/example.test/records'),
    undefined,
  )) as Response
  assert.equal(res.status, 503)
  assert.equal(((await res.json()) as { type: string }).type, 'no-web-auth')
})

/** A stand-in manager: `covered` names have a certificate, `open` orders are in flight; `placed` is what start ordered. */
function fakeAcme(covered: readonly string[], open: AcmeOrder[] = []) {
  const placed: string[][] = []
  const responder = acme.responder
  const manager: AcmeManagerLike = {
    responder,
    certStore: {
      name: 'acme',
      lookup: async (name) =>
        name !== null && covered.includes(name) ? { key: '', cert: selfPem, names: [name], notAfter: 0 } : null,
    },
    order: async (names) => {
      placed.push([...names])
      const o: AcmeOrder = {
        id: `o${open.length + 1}`,
        names: [...names],
        status: 'pending',
        createdAt: new Date(0).toISOString(),
      }
      open.push(o)
      return [o]
    },
    getOrder: (id) => open.find((o) => o.id === id) ?? null,
    orders: () => [...open],
    failure: () => null,
    certificates: async () => [],
    start: async () => {},
    stop: async () => {},
  }
  return { acme: manager, placed }
}

/** Starts the service over the shared config dir with these services (by ref id) and this smtp.ini. */
async function startWith(
  services: Record<string, unknown>,
  smtpIni: string | null,
  covered: readonly string[] = [],
  open: AcmeOrder[] = [],
  zone: Zone = resolving,
) {
  if (smtpIni === null) fs.rmSync(path.join(conf, 'smtp.ini'), { force: true })
  else fs.writeFileSync(path.join(conf, 'smtp.ini'), smtpIni)
  const { createConfigLoader } = await import('@haraka/config/schema')
  const { createLogger } = await import('haraka/core')
  const log = createLogger({ sinks: [] }, { scope: 'boot' })
  const config = createConfigLoader({ kind: 'directory', dir: conf, watch: false }, log)
  const fake = fakeAcme(covered, open)
  const dns = zones(zone)
  const svc = await onboardService({ dns: dns.dns, acme: () => fake.acme })({
    config,
    me: 'mx1.example.test',
    root: tmp,
    log,
    services: {
      get: () => {
        throw new Error('unused')
      },
      find: (ref: { id: string }) => services[ref.id] ?? dns.services[ref.id],
    },
    kernel: undefined,
    signal: new AbortController().signal,
  } as unknown as ServiceContext)
  try {
    await svc.start?.()
  } finally {
    await svc.drain?.(0)
  }
  return fake
}

test('start orders one certificate for the server name and the service names of every hosted domain, less what is covered', async () => {
  const all = [
    'mx1.example.test',
    'mta-sts.example.test',
    'autoconfig.example.test',
    'autodiscover.example.test',
    'mta-sts.example.org',
    'autoconfig.example.org',
    'autodiscover.example.org',
  ]
  // no directory: the domains smtp.ini host_list accepts
  assert.deepEqual((await startWith({}, '[main]\nhost_list=example.test,example.org\n')).placed, [all])
  // a directory: its local domains (relay and alias domains get no client hosts)
  const directory = {
    domain: async () => null,
    admin: {
      listDomains: async () => [
        { name: 'example.test', tenant: null, kind: 'local' },
        { name: 'relay.test', tenant: null, kind: 'relay' },
        { name: 'alias.test', tenant: null, kind: 'alias', aliasOf: 'example.org' },
        { name: 'example.org', tenant: 'acme', kind: 'local' },
      ],
    },
  }
  assert.deepEqual((await startWith({ 'auth.directory': directory }, null)).placed, [all])
  // a certificate for a name, or an order in flight for it, covers it; the rest goes into one order
  const running: AcmeOrder[] = [{ id: 'o0', names: ['autoconfig.example.org'], status: 'pending', createdAt: '' }]
  assert.deepEqual((await startWith({ 'auth.directory': directory }, null, ['mta-sts.example.test'], running)).placed, [
    all.filter((n) => n !== 'mta-sts.example.test' && n !== 'autoconfig.example.org'),
  ])
  // an order that failed covers nothing
  const failed: AcmeOrder[] = [{ id: 'o0', names: ['autoconfig.example.org'], status: 'invalid', createdAt: '' }]
  assert.deepEqual(
    (await startWith({ 'auth.directory': directory }, null, ['mx1.example.test', 'mta-sts.example.test'], failed))
      .placed,
    [all.slice(2)],
  )
  // everything covered: no order
  assert.deepEqual((await startWith({ 'auth.directory': directory }, null, all)).placed, [])
  // a name that is not in DNS yet is left out
  const { 'autoconfig.example.org': _, ...partial } = resolving
  assert.deepEqual((await startWith({}, '[main]\nhost_list=example.test,example.org\n', [], [], partial)).placed, [
    all.filter((n) => n !== 'autoconfig.example.org'),
  ])
  // a directory that cannot list: the server's own name only
  const broken = {
    domain: async () => null,
    admin: {
      listDomains: async () => {
        throw new Error('directory unavailable')
      },
    },
  }
  assert.deepEqual((await startWith({ 'auth.directory': broken }, '[main]\nhost_list=example.test\n')).placed, [
    ['mx1.example.test'],
  ])
  fs.rmSync(path.join(conf, 'smtp.ini'), { force: true })
})

test('records and ACME behind an operator session', async () => {
  const { createConfigLoader } = await import('@haraka/config/schema')
  const { createLogger } = await import('haraka/core')
  const log = createLogger({ sinks: [] }, { scope: 'boot' })
  const config = createConfigLoader({ kind: 'directory', dir: conf, watch: false }, log)
  const operator = {
    ok: true as const,
    identity: {} as never,
    principal: { id: 'p1', name: 'root@example.test', roles: ['operator'], tenant: null } as never,
    via: 'bearer' as const,
    session: null,
    token: null,
  }
  const svc = await onboardService({ dns: zoneResolver({}), acme: () => acme })({
    config,
    me: 'mx1.example.test',
    root: tmp,
    log,
    services: {
      get: () => {
        throw new Error('unused')
      },
      find: (ref: { id: string }) => (ref.id === 'auth.web' ? { verifyRequest: async () => operator } : undefined),
    },
    kernel: undefined,
    signal: new AbortController().signal,
  } as unknown as ServiceContext)
  const call = async (method: string, p: string, body?: unknown) => {
    // the server aborts a request's signal once its response is sent
    const sent = new AbortController()
    const r = (await svc.http?.[0]?.handle(
      new Request(`http://x/api/v1/onboard${p}`, {
        method,
        ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
      }),
      sent.signal,
    )) as Response
    const reply = { status: r.status, body: (await r.json()) as Reply }
    sent.abort()
    return reply
  }
  const records = (await call('GET', '/domains/example.test/records')).body.records as { id: string; value: string }[]
  const tlsa = Object.fromEntries(records.filter((r) => r.id.startsWith('tlsa:')).map((r) => [r.id, r.value]))
  assert.deepEqual(tlsa, {
    'tlsa:mx1.example.test': tlsaValue(mxPem),
    'tlsa:mx2.example.test': tlsaValue(selfPem),
    'tlsa:mx3.example.test': tlsaValue(mxPem),
  })
  const order = await call('POST', '/certificates', { names: ['MX1.example.test', 'mta-sts.example.test'] })
  assert.equal(order.status, 202)
  assert.deepEqual(order.body.names, ['mx1.example.test', 'mta-sts.example.test'])
  assert.equal((await call('GET', `/certificates/orders/${order.body.id}`)).body.status, 'pending')
  assert.equal((await call('GET', '/certificates/orders/zzz')).status, 404)
  const list = await call('GET', '/certificates')
  assert.equal(list.body.certificates[0]?.issuer, 'Test CA')
  assert.equal(list.body.orders.length, 1)
  fs.rmSync(path.join(conf, 'tls_cert.pem'))
  const without = (await call('GET', '/domains/example.test/records')).body.records as { id: string }[]
  assert.deepEqual(
    without.filter((r) => r.id.startsWith('tlsa:')).map((r) => r.id),
    ['tlsa:mx2.example.test'],
  )
})

test('leaves port 80 to the http.ini [redirect] listener when the server opens one', async () => {
  const held = net.createServer()
  await new Promise<void>((resolve) => held.listen(0, '127.0.0.1', resolve))
  const port = (held.address() as net.AddressInfo).port
  const ini = path.join(conf, 'onboard.ini')
  const before = fs.readFileSync(ini, 'utf8')
  fs.writeFileSync(ini, `${before}listen=127.0.0.1:${port}\n`)
  try {
    // the port is taken: the standalone responder would fight for it
    await assert.rejects(startWith({}, null), /EADDRINUSE/)
    await startWith({ 'haraka.plainHttp': { port } }, null)
  } finally {
    fs.writeFileSync(ini, before)
    await new Promise((resolve) => held.close(resolve))
  }
})
