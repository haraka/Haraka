import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { saslServiceRef } from '#auth'
import { createLogger, jsonSink, ServiceRegistry } from 'haraka/core'
import { createConfigLoader } from '@haraka/config/schema'
import { sieveScriptStoreRef } from '#sieve'
import { createInProcessNotifier, createMemoryBlobStore, createMemoryDriver, storeServiceRef } from '#store'
import type { ServiceContext } from 'haraka'
import { createServer } from 'haraka-suite'
import { DEFAULT_LISTEN, managesieveService, service } from '../../src/managesieve/index.ts'
import { Client, fixtureSasl, memoryScripts, plain } from './support.ts'

function context(files: Record<string, unknown>, provide: (s: ServiceRegistry) => void) {
  const lines: string[] = []
  const log = createLogger({ sinks: [jsonSink((l) => lines.push(l))], level: 'debug' }, { scope: 'worker:0' })
  const services = new ServiceRegistry()
  provide(services)
  const config = createConfigLoader({ kind: 'objects', objects: files, env: false }, log)
  return { config, log, services, me: 'mail.test', signal: new AbortController().signal } as unknown as ServiceContext
}

describe('managesieveService', () => {
  it('closes a session not authenticated within [main] pre_auth', async () => {
    const server = await createServer({
      config: {
        services: ['managesieve'],
        managesieve: {
          main: { pre_auth: '300ms' },
          'listener:managesieve': { host: '127.0.0.1', port: 0, tls: 'none' },
        },
        http: { main: { enabled: false } },
      },
      store: {
        mailStore: createMemoryDriver(),
        blobs: createMemoryBlobStore(),
        notifier: createInProcessNotifier(),
        search: null as never,
      },
      services: [{ ref: saslServiceRef, impl: fixtureSasl() }],
      log: { sinks: [jsonSink(() => undefined)] },
    })
    try {
      const [listener] = await server.listen()
      const c = await Client.connect(listener?.info.port as number)
      await c.closed
      assert.match(c.data, /BYE "Idle timeout"\r\n$/)
    } finally {
      await server.close()
    }
  })

  it('exports the factory as `service`', () => {
    assert.equal(service, managesieveService)
  })

  it('listens on the default spec without [listener:managesieve] and provides the script store it creates', async () => {
    const scripts = memoryScripts()
    const ctx = context({}, (s) => {
      s.provide(saslServiceRef, fixtureSasl())
      s.provide(storeServiceRef, {} as never)
    })
    const svc = await managesieveService(ctx)
    assert.equal(svc.name, 'managesieve')
    assert.deepEqual(svc.tcp?.[0]?.listen, DEFAULT_LISTEN)
    assert.equal(svc.provides?.[0]?.ref, sieveScriptStoreRef)
    assert.deepEqual(svc.health?.(), [{ name: 'managesieve', ok: true, detail: '0 sessions' }])
    await svc.drain?.(10)

    const shared = await managesieveService(
      context({}, (s) => {
        s.provide(saslServiceRef, fixtureSasl())
        s.provide(sieveScriptStoreRef, scripts)
      }),
    )
    assert.equal(shared.provides, undefined)
  })

  it('serves through createServer with [listener:managesieve] from managesieve.ini', async () => {
    const server = await createServer({
      config: {
        services: ['managesieve'],
        managesieve: {
          main: { implementation: 'Suite', extensions: 'fileinto,vacation', max_redirects: 2 },
          'listener:managesieve': { host: '127.0.0.1', port: 0, tls: 'none', max_connections_per_ip: 1 },
        },
        http: { main: { enabled: false } },
      },
      store: {
        mailStore: createMemoryDriver(),
        blobs: createMemoryBlobStore(),
        notifier: createInProcessNotifier(),
        search: null as never,
      },
      services: [{ ref: saslServiceRef, impl: fixtureSasl() }],
      log: { sinks: [jsonSink(() => undefined)] },
    })
    const [listener] = await server.listen()
    const c = await Client.connect(listener?.info.port as number)
    assert.match(c.data, /^"IMPLEMENTATION" "Suite"\r\n/)
    assert.match(c.data, /"SIEVE" "fileinto vacation"\r\n"MAXREDIRECTS" "2"\r\n"VERSION"/)
    assert.doesNotMatch(c.data, /STARTTLS|NOTIFY/)
    assert.equal(await c.command(`AUTHENTICATE "PLAIN" "${plain('alice', 'secret')}"`), 'OK "Authenticated"\r\n')
    assert.equal(await c.command('PUTSCRIPT "s" "require \\"fileinto\\"; fileinto \\"X\\";"'), 'OK\r\n')
    assert.match(await c.command('CHECKSCRIPT "require \\"enotify\\"; keep;"'), /^NO "line 1: /)
    assert.equal(await c.command('LISTSCRIPTS'), '"s"\r\nOK\r\n')
    assert.equal(server.health().checks.find((h) => h.name === 'managesieve')?.detail, '1 sessions')
    // [listener:*] max_connections_per_ip: the second connection from this address is refused (RFC 5804 TRYLATER)
    const refused = await Client.connect(listener?.info.port as number)
    await refused.closed
    assert.equal(refused.data, 'BYE (TRYLATER) "Too many connections"\r\n')
    const closing = c.closed
    await server.close()
    await closing
    assert.match(c.data, /BYE \(TRYLATER\) "Server shutting down"\r\n$/)
  })
})
