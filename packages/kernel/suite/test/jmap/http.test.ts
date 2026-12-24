import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createServer, get as httpGet } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import type { DirectoryBackend, Principal } from '#auth'
import { directoryServiceRef } from '#auth'
import { createConfigLoader } from '@haraka/config/schema'
import type { AccountId, PrincipalId } from 'haraka/core'
import { clockServiceRef, createLogger, ServiceRegistry, textSink } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import { queueStoreRef } from 'haraka/queue'
import { waitFor } from '@haraka/testing'
import type { HttpMount } from 'haraka'
import {
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
  storeServiceRef,
} from '#store'
import {
  anyOf,
  directoryAuthenticator,
  jmapServiceFactory,
  principalFromDirectory,
  webAuthRef,
  serveJmap,
  tokenAuthenticator,
} from '../../src/jmap/index.ts'
import { createLanguageOf, languageOfRef } from '../../src/i18n-server.ts'
import { toBase64url } from '../../src/jmap/push/base64url.ts'
import { generateVapidKeys } from '../../src/jmap/push/vapid.ts'
import { RawClient } from './push/ws-helpers.ts'
import { ALICE, type Harness, harness, type Json, memoryQueue, USING } from './support.ts'

const carol: Principal = {
  id: 'p-carol' as PrincipalId,
  kind: 'individual',
  name: 'carol',
  tenant: null,
  account: 'acc-carol' as AccountId,
  emails: ['carol@example.com'],
  displayName: 'Carol C',
  disabled: false,
  quota: { storage: null, messages: 1000, mailboxes: null },
}

const directory: DirectoryBackend = {
  name: 'fixture',
  capabilities: { write: false, scram: false, appPasswords: false, groups: false },
  principal: async (id) => (id === carol.id ? carol : null),
  lookup: async (login) => (login === 'carol' ? carol : null),
  resolveAddress: async () => ({ type: 'unknown' }),
  domain: async () => null,
  verifyPassword: async (_id, password) => ({ ok: password === 'secret' }),
  verifyToken: async (token) => (token === 'oauth-carol' ? carol.id : null),
}

const basic = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`

describe('authentication', () => {
  const req = (authorization?: string) => new Request('http://x/', authorization ? { headers: { authorization } } : {})
  const log = createLogger({ sinks: [] }, { scope: 'boot' })
  const peer = { ip: '192.0.2.1', secure: true }

  it('maps directory principals', async () => {
    const auth = directoryAuthenticator(directory, log)
    assert.equal((await auth(req(basic('carol', 'secret')), undefined, peer))?.accountId, 'acc-carol')
    assert.equal(await auth(req(basic('carol', 'secret'))), null, 'a password needs a known peer')
    assert.equal(await auth(req(basic('carol', 'wrong')), undefined, peer), null)
    assert.equal(await auth(req(basic('nobody', 'secret')), undefined, peer), null)
    assert.equal(await auth(req('Basic bm9jb2xvbg=='), undefined, peer), null)
    assert.equal((await auth(req('Bearer oauth-carol')))?.username, 'carol')
    assert.equal(await auth(req('Bearer nope')), null)
    assert.equal(await auth(req('Digest x')), null)
    assert.equal(await auth(req('garbage')), null)
    assert.equal(await auth(req()), null)
    const noTokens = directoryAuthenticator({ ...directory, verifyToken: undefined } as DirectoryBackend, log)
    assert.equal(await noTokens(req('Bearer oauth-carol')), null)
    assert.equal(principalFromDirectory({ ...carol, disabled: true }), null)
    assert.equal(principalFromDirectory({ ...carol, account: null }), null)
    const plain = principalFromDirectory({ ...carol, displayName: undefined, quota: undefined } as Principal)
    assert.equal(plain?.name, 'carol')
    assert.equal(plain?.quota, undefined)
  })

  it('tries authenticators in order', async () => {
    const auth = anyOf(tokenAuthenticator(new Map([['t', ALICE]])), directoryAuthenticator(directory, log))
    assert.equal((await auth(req('Bearer t')))?.username, ALICE.username)
    assert.equal((await auth(req(basic('carol', 'secret')), undefined, peer))?.username, 'carol')
    assert.equal(await auth(req('Bearer x')), null)
    assert.equal(await tokenAuthenticator(new Map([['t', ALICE]]))(req(basic('a', 'b'))), null)
  })
})

describe('HTTP request handling', () => {
  let h: Harness
  before(async () => {
    h = await harness({ server: { limits: { maxCallsInRequest: 3, maxSizeRequest: 2000, maxConcurrentRequests: 1 } } })
  })
  after(() => h.close())

  const post = (body: string, type = 'application/json') =>
    h.fetch('/jmap/api', { method: 'POST', headers: { 'content-type': type }, body })

  it('answers request-level errors as problem details (RFC 8620 §3.6.1)', async () => {
    const cases: [Response, number, string][] = [
      [await post('{', 'application/json'), 400, 'notJSON'],
      [await post('{}', 'text/plain'), 400, 'notRequest'],
      [await post('{"using":[]}'), 400, 'notRequest'],
      [await post('{"using":[1],"methodCalls":[]}'), 400, 'notRequest'],
      [await post('{"using":[],"methodCalls":[["a",{}]]}'), 400, 'notRequest'],
      [await post('{"using":[],"methodCalls":[],"createdIds":1}'), 400, 'notRequest'],
      [await post('{"using":["urn:nope"],"methodCalls":[]}'), 400, 'unknownCapability'],
      [await post(JSON.stringify({ using: USING, methodCalls: Array(4).fill(['Core/echo', {}, 'c']) })), 400, 'limit'],
      [
        await post(JSON.stringify({ using: USING, methodCalls: [['Core/echo', { pad: 'x'.repeat(3000) }, 'c']] })),
        400,
        'limit',
      ],
    ]
    for (const [res, status, type] of cases) {
      assert.equal(res.status, status)
      assert.equal(res.headers.get('content-type'), 'application/problem+json')
      const body = (await res.json()) as Json
      assert.ok(body.type.endsWith(type), `${body.type} should be ${type}`)
    }
  })

  it('limits concurrent requests per user', async () => {
    const body = JSON.stringify({ using: USING, methodCalls: [['Core/echo', {}, 'c']] })
    let release = () => {}
    const slow = h.fetch('/jmap/api', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(body))
          release = () => c.close()
        },
      }),
      duplex: 'half',
    } as RequestInit)
    // Core/echo has no effects: until the slow request holds the slot, a second one is simply answered
    const second = await waitFor(async () => {
      const res = await post(body)
      if (res.status === 400) return res
      await res.body?.cancel()
      return false
    }, 'the slow request to hold the only slot')
    assert.equal(((await second.json()) as Json).limit, 'maxConcurrentRequests')
    release()
    assert.equal((await slow).status, 200)
  })

  it('echoes createdIds and serves routes', async () => {
    const res = await post(
      JSON.stringify({ using: USING, methodCalls: [['Core/echo', { a: 1 }, 'c']], createdIds: { x: 'y' } }),
    )
    const body = (await res.json()) as Json
    assert.deepEqual(body.createdIds, { x: 'y' })
    assert.equal(typeof body.sessionState, 'string')
    assert.equal((await h.fetch('/jmap/api')).status, 405)
    assert.equal((await h.fetch('/.well-known/jmap', { method: 'POST' })).status, 405)
    assert.equal((await h.fetch('/jmap/nowhere')).status, 404)
    assert.equal((await h.fetch('/jmap/upload/acc-alice/')).status, 405)
    assert.equal((await h.fetch('/jmap/upload/acc-bob/', { method: 'POST', body: 'x' })).status, 404)
    assert.equal((await h.fetch('/jmap/download/acc-bob/x/y')).status, 404)
    const pre = await fetch(`${h.url}/jmap/api`, { method: 'OPTIONS' })
    assert.equal(pre.status, 204)
    assert.equal(pre.headers.get('access-control-allow-origin'), '*')
  })
})

describe('jmap service factory', () => {
  it('advertises a configured VAPID public key', async () => {
    const keys = generateVapidKeys()
    const log = createLogger({ sinks: [textSink(() => {})] }, { scope: 'boot' })
    const services = new ServiceRegistry()
    services.provide(
      storeServiceRef,
      createStoreService({
        driver: createMemoryDriver(),
        blobs: createMemoryBlobStore(),
        notifier: createInProcessNotifier(),
        indexer: messageIndexer,
      }),
    )
    services.provide(directoryServiceRef, directory)
    const push = { vapid_public_key: toBase64url(keys.publicKey), vapid_private_key: toBase64url(keys.privateKey) }
    const config = createConfigLoader({ kind: 'objects', objects: { jmap: { push } }, env: false }, log)
    const service = await jmapServiceFactory()({
      config,
      log,
      services,
      kernel: {} as never,
      signal: undefined,
      me: 'm',
      root: null,
    })
    const res = await service.http?.[0]?.handle(
      new Request('http://internal/.well-known/jmap', { headers: { authorization: basic('carol', 'secret') } }),
      undefined,
      { ip: '192.0.2.1', secure: true },
    )
    const session = (await res?.json()) as Json
    assert.equal(session.capabilities['urn:ietf:params:jmap:webpush-vapid'].applicationServerKey, push.vapid_public_key)
  })

  it('walks the directory page by page at start to resume Web Push', async () => {
    const log = createLogger({ sinks: [textSink(() => {})] }, { scope: 'boot' })
    const services = new ServiceRegistry()
    const store = createStoreService({
      driver: createMemoryDriver(),
      blobs: createMemoryBlobStore(),
      notifier: createInProcessNotifier(),
      indexer: messageIndexer,
    })
    services.provide(storeServiceRef, store)
    const asked: (string | undefined)[] = []
    services.provide(directoryServiceRef, {
      ...directory,
      admin: {
        listPrincipals: async (q: { after?: string }) => {
          asked.push(q.after)
          return q.after === undefined ? { items: [carol], next: 'p-carol' } : { items: [], next: null }
        },
      } as never,
    })
    const config = createConfigLoader({ kind: 'objects', objects: { jmap: {} }, env: false }, log)
    const service = await jmapServiceFactory()({
      config,
      log,
      services,
      kernel: {} as never,
      signal: undefined,
      me: 'm',
      root: null,
    })
    await service.start?.()
    await waitFor(() => asked.length === 2, 'both pages of the directory')
    assert.deepEqual(asked, [undefined, 'p-carol'])
    await service.drain?.(0)
    await store.close()
  })

  it('takes a password over plain http only when jmap.ini allow_insecure says so', async () => {
    const log = createLogger({ sinks: [textSink(() => {})] }, { scope: 'boot' })
    const status = async (main: Record<string, unknown>) => {
      const services = new ServiceRegistry()
      const store = createStoreService({
        driver: createMemoryDriver(),
        blobs: createMemoryBlobStore(),
        notifier: createInProcessNotifier(),
        indexer: messageIndexer,
      })
      services.provide(storeServiceRef, store)
      services.provide(directoryServiceRef, directory)
      const config = createConfigLoader({ kind: 'objects', objects: { jmap: { main } }, env: false }, log)
      const service = await jmapServiceFactory()({
        config,
        log,
        services,
        kernel: {} as never,
        signal: undefined,
        me: 'm',
        root: null,
      })
      const res = await service.http?.[0]?.handle(
        new Request('http://internal/.well-known/jmap', { headers: { authorization: basic('carol', 'secret') } }),
        undefined,
        { ip: '192.0.2.1', secure: false },
      )
      await service.drain?.(0)
      await store.close()
      return res?.status
    }
    assert.equal(await status({}), 401)
    assert.equal(await status({ allow_insecure: true }), 200)
  })

  it("keeps the VAPID pair jmap.ini does not set in the install's data/vapid.json, so subscriptions survive a restart", async () => {
    const log = createLogger({ sinks: [textSink(() => {})] }, { scope: 'boot' })
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-jmap-vapid-'))
    const advertised = async (push: Record<string, string>) => {
      const services = new ServiceRegistry()
      const store = createStoreService({
        driver: createMemoryDriver(),
        blobs: createMemoryBlobStore(),
        notifier: createInProcessNotifier(),
        indexer: messageIndexer,
      })
      services.provide(storeServiceRef, store)
      services.provide(directoryServiceRef, directory)
      const config = createConfigLoader({ kind: 'objects', objects: { jmap: { push } }, env: false }, log)
      const service = await jmapServiceFactory()({
        config,
        log,
        services,
        kernel: {} as never,
        signal: undefined,
        me: 'm',
        root,
      })
      const res = (await service.http?.[0]?.handle(
        new Request('http://internal/.well-known/jmap', { headers: { authorization: basic('carol', 'secret') } }),
        undefined,
        { ip: '192.0.2.1', secure: true },
      )) as Response
      await store.close()
      return ((await res.json()) as Json).capabilities['urn:ietf:params:jmap:webpush-vapid'].applicationServerKey
    }
    try {
      const first = await advertised({})
      assert.match(first, /^B[\w-]{86}$/)
      assert.equal(await advertised({}), first)
      const file = path.join(root, 'data', 'vapid.json')
      assert.equal(fs.statSync(file).mode & 0o777, 0o600)
      // a configured pair wins over the file
      const keys = generateVapidKeys()
      const push = { vapid_public_key: toBase64url(keys.publicKey), vapid_private_key: toBase64url(keys.privateKey) }
      assert.equal(await advertised(push), push.vapid_public_key)
      assert.equal(await advertised({}), first)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('builds mounts from jmap.ini and serves through the directory', async () => {
    const log = createLogger({ sinks: [textSink(() => {})] }, { scope: 'boot' })
    const services = new ServiceRegistry()
    const store = createStoreService({
      driver: createMemoryDriver(),
      blobs: createMemoryBlobStore(),
      notifier: createInProcessNotifier(),
      indexer: messageIndexer,
    })
    services.provide(storeServiceRef, store)
    services.provide(directoryServiceRef, directory)
    services.provide(queueStoreRef, memoryQueue())
    services.provide(
      languageOfRef,
      createLanguageOf({
        serverDefault: () => 'fr-CA',
        principal: async () => null,
        principalOfAccount: async () => null,
        accounts: () => undefined,
      }),
    )
    const config = createConfigLoader(
      { kind: 'objects', objects: { jmap: { main: { public_url: 'https://mail.example.com/' } } }, env: false },
      log,
    )
    const ac = new AbortController()
    const service = await jmapServiceFactory({ authenticators: [tokenAuthenticator(new Map([['t', ALICE]]))] })({
      config,
      log,
      services,
      kernel: {} as never,
      signal: ac.signal,
      me: 'mail.example.com',
      root: null,
    })
    assert.equal(service.name, 'jmap')
    assert.deepEqual(
      service.http?.map((m) => m.prefix),
      [
        '/.well-known/jmap',
        '/jmap/session',
        '/jmap/api',
        '/jmap/upload',
        '/jmap/download',
        '/jmap/eventsource',
        '/jmap/ws',
      ],
    )
    const mount = service.http?.[0]
    const res = await mount?.handle(
      new Request('http://internal/.well-known/jmap', { headers: { authorization: basic('carol', 'secret') } }),
      undefined,
      { ip: '192.0.2.1', secure: true },
    )
    const session = (await res?.json()) as Json
    assert.equal(session.apiUrl, 'https://mail.example.com/jmap/api')
    // No configured VAPID pair: one is made at start and advertised (RFC 9749).
    assert.match(session.capabilities['urn:ietf:params:jmap:webpush-vapid'].applicationServerKey, /^B[\w-]{86}$/)
    assert.equal(session.capabilities['urn:ietf:params:jmap:websocket'].url, 'wss://mail.example.com/jmap/ws')
    // the language service of the install gives the session its default language
    assert.equal(session.capabilities['https://harakamail.com/jmap/webmail'].defaultLanguage, 'fr-CA')
    const wsMount = service.http?.find((m) => m.prefix === '/jmap/ws')
    assert.equal(typeof wsMount?.upgrade, 'function')
    const upgradeServer = createServer()
    upgradeServer.on('upgrade', (req, socket, head) => wsMount?.upgrade?.(req, socket, head))
    await new Promise<void>((r) => upgradeServer.listen(0, '127.0.0.1', r))
    const sock = new WebSocket(`ws://127.0.0.1:${(upgradeServer.address() as AddressInfo).port}/jmap/ws`, {
      protocols: ['jmap'],
      headers: { authorization: 'Bearer t' },
    } as unknown as string[])
    await new Promise((r, j) => {
      sock.onopen = r
      sock.onerror = j
    })
    assert.equal(sock.protocol, 'jmap')
    sock.close()
    await new Promise((r) => {
      sock.onclose = r
    })
    upgradeServer.closeAllConnections()
    await new Promise((r) => upgradeServer.close(r))
    assert.equal(service.health?.()[0]?.ok, true)
    const jmap = (service as unknown as { jmap: Parameters<typeof serveJmap>[0] }).jmap
    const http = serveJmap(jmap)
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
    const r2 = await fetch(`http://127.0.0.1:${(http.address() as AddressInfo).port}/jmap/session`, {
      headers: { authorization: 'Bearer t' },
    })
    assert.equal(((await r2.json()) as Json).username, ALICE.username)
    await new Promise((r) => http.close(r))
    await service.drain?.(1000)
    ac.abort()
    await store.close()
  })

  it('reads the clock from clockServiceRef', async () => {
    const log = createLogger({ sinks: [textSink(() => {})] }, { scope: 'boot' })
    const services = new ServiceRegistry()
    const store = createStoreService({
      driver: createMemoryDriver(),
      blobs: createMemoryBlobStore(),
      notifier: createInProcessNotifier(),
      indexer: messageIndexer,
    })
    services.provide(storeServiceRef, store)
    const at = Date.UTC(2031, 0, 2, 3, 4, 5)
    services.provide(clockServiceRef, { now: () => at, monotonic: () => 0 })
    const config = createConfigLoader({ kind: 'objects', objects: {}, env: false }, log)
    const service = await jmapServiceFactory({ authenticators: [tokenAuthenticator(new Map([['t', ALICE]]))] })({
      config,
      log,
      services,
      kernel: {} as never,
      signal: undefined,
      me: 'm',
      root: null,
    })
    const api = service.http?.find((m) => m.prefix === '/jmap/api') as HttpMount
    const call = async (methodCalls: unknown[]) => {
      const res = await api.handle(
        new Request('http://internal/jmap/api', {
          method: 'POST',
          headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
          body: JSON.stringify({ using: USING, methodCalls }),
        }),
        undefined,
      )
      return ((await res.json()) as Json).methodResponses
    }
    const A = ALICE.accountId
    const [[, boxes]] = await call([['Mailbox/get', { accountId: A, ids: null }, 'm']])
    const inbox = boxes.list.find((m: Json) => m.role === 'inbox').id
    const [[, set]] = await call([
      ['Email/set', { accountId: A, create: { e: { mailboxIds: { [inbox]: true }, subject: 'clock' } } }, 's'],
    ])
    const [[, got]] = await call([
      ['Email/get', { accountId: A, ids: [set.created.e.id], properties: ['receivedAt'] }, 'g'],
    ])
    // a draft created without receivedAt gets the server's clock (RFC 8621 §4.6)
    assert.deepEqual(
      got.list.map((e: Json) => e.receivedAt),
      ['2031-01-02T03:04:05Z'],
    )
    await service.drain?.(0)
    await store.close()
  })

  it('authenticates through the web session verifier when s-auth provides one', async () => {
    const log = createLogger({ sinks: [textSink(() => {})] }, { scope: 'boot' })
    const services = new ServiceRegistry()
    const store = createStoreService({
      driver: createMemoryDriver(),
      blobs: createMemoryBlobStore(),
      notifier: createInProcessNotifier(),
      indexer: messageIndexer,
    })
    services.provide(storeServiceRef, store)
    services.provide(directoryServiceRef, directory)
    services.provide(webAuthRef, {
      verifyRequest: async (request: Request) =>
        request.headers.get('cookie') === 'sid=good' ? { ok: true as const, principal: carol } : { ok: false as const },
    })
    const config = createConfigLoader({ kind: 'objects', objects: {}, env: false }, log)
    const service = await jmapServiceFactory()({
      config,
      log,
      services,
      kernel: {} as never,
      signal: undefined,
      me: 'm',
      root: null,
    })
    const handle = (headers: Record<string, string>) =>
      service.http?.[1]?.handle(new Request('http://internal/jmap/session', { headers }), undefined)
    assert.equal((await handle({ cookie: 'sid=good' }))?.status, 200)
    assert.equal((await handle({ cookie: 'sid=bad' }))?.status, 401)
    // with a web verifier the directory's Basic path is not used directly
    assert.equal((await handle({ authorization: basic('carol', 'secret') }))?.status, 401)
    await service.drain?.(0)
    await store.close()
  })

  it('rejects protocol-relative and foreign absolute request targets in standalone serveJmap', async () => {
    const net = await import('node:net')
    const { serveJmap, toRequest } = await import('../../src/jmap/node.ts')
    const { createJmapServer } = await import('../../src/jmap/server.ts')
    const log = createLogger({ sinks: [textSink(() => {})] }, { scope: 'boot' })
    const store = createStoreService({
      driver: createMemoryDriver(),
      blobs: createMemoryBlobStore(),
      notifier: createInProcessNotifier(),
      indexer: messageIndexer,
    })
    const jmap = createJmapServer({ store, log, authenticate: async () => null })
    const srv = serveJmap(jmap)
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    const port = (srv.address() as { port: number }).port
    const rawReq = (line: string, host = `127.0.0.1:${port}`) =>
      new Promise<string>((resolve, reject) => {
        const s = net.connect(port, '127.0.0.1', () => {
          s.end(`${line} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`)
        })
        const chunks: Buffer[] = []
        s.on('data', (c: Buffer) => chunks.push(c))
        s.on('end', () => resolve(Buffer.concat(chunks).toString()))
        s.on('error', reject)
      })
    try {
      const spoofed = toRequest(
        { url: '//evil.example/jmap/session', headers: { host: 'good.example' }, method: 'GET' } as never,
        'http://good.example',
        new AbortController().signal,
      )
      assert.equal(new URL(spoofed.url).origin, 'http://good.example')
      const sameOrigin = toRequest(
        { url: 'http://good.example/jmap/session?a=1', headers: { host: 'good.example' }, method: 'GET' } as never,
        'http://good.example',
        new AbortController().signal,
      )
      assert.equal(sameOrigin.url, 'http://good.example/jmap/session?a=1')
      assert.throws(() =>
        toRequest(
          { url: 'http://evil.example/jmap/session', headers: { host: 'good.example' }, method: 'GET' } as never,
          'http://good.example',
          new AbortController().signal,
        ),
      )
      assert.throws(() =>
        toRequest(
          { url: '/jmap/session', headers: { host: 'good.example' }, method: 'GET' } as never,
          'http://user@good.example',
          new AbortController().signal,
        ),
      )
      const r1 = await rawReq('GET http://evil.example/jmap/session')
      assert.match(r1, /^HTTP\/1\.1 400 /)
      const r2 = await rawReq('GET //evil.example/jmap/session')
      assert.ok(!r2.includes('evil.example'), 'response must never reflect spoofed origin')
    } finally {
      await new Promise<void>((r) => srv.close(() => r()))
      jmap.close()
      await store.close()
    }
  })
})

describe('session URLs with public_url and the server’s own host names', () => {
  let h: Harness
  before(async () => {
    h = await harness({
      server: {
        publicUrl: 'https://mail.a.test/',
        ownHost: async (host) => host === 'mail.b.test',
        // a cookie handshake passes only when its Origin is the handshake URL's origin, as the web session checks it
        authenticate: async (request) => (request.headers.get('origin') === new URL(request.url).origin ? ALICE : null),
      },
    })
  })
  after(() => h.close())

  const session = (host: string) =>
    new Promise<Json>((resolve, reject) => {
      const origin = `http://${host}`
      httpGet(`${h.url}/jmap/session`, { headers: { host, origin } }, (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (d: string) => {
          body += d
        })
        res.on('end', () => resolve(JSON.parse(body) as Json))
      }).on('error', reject)
    })

  it('follows a request on an own name, and gives public_url to any other Host', async () => {
    const own = await session('mail.b.test:8080')
    assert.equal(own.apiUrl, 'http://mail.b.test:8080/jmap/api')
    assert.equal(own.uploadUrl, 'http://mail.b.test:8080/jmap/upload/{accountId}/')
    assert.equal(own.capabilities['urn:ietf:params:jmap:websocket'].url, 'ws://mail.b.test:8080/jmap/ws')
    // the Origin check of a forged Host meets public_url, so its credentials fail
    const port = Number(new URL(h.url).port)
    const ws = (host: string) => RawClient.handshake(port, { Host: host, Origin: `http://${host}` })
    const accepted = await ws('mail.b.test')
    assert.equal(accepted.status, 'HTTP/1.1 101 Switching Protocols')
    accepted.socket.destroy()
    const refused = await ws('evil.test')
    assert.equal(refused.status, 'HTTP/1.1 401 Unauthorized')
    refused.socket.destroy()
  })
})
