import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, HookKernel, ServiceRef, Services, SessionId } from 'haraka/core'
import { saslServiceRef } from '#auth'
import { createConfigLoader, schema } from '@haraka/config/schema'
import { storeServiceRef } from '#store'
import type { ConnectionInfo, DriverConnection, EngineAction } from 'haraka/wire'
import type { HarakaHooks } from 'haraka'
import * as pop3 from '../../src/pop3/index.ts'
import {
  createPop3Handler,
  createPop3Service,
  MIN_AUTOLOGOUT_MS,
  type Pop3Event,
  pop3ConfigShape,
} from '../../src/pop3/index.ts'
import { jsonLogger, memoryStore, pop3Config, USERS } from './support/server.ts'
import { fixtureSasl } from './support/sasl.ts'

const services = (entries: [ServiceRef<unknown>, unknown][]): Services => {
  const map = new Map(entries.map(([ref, impl]) => [ref.id, impl]))
  return {
    get: <T>(ref: ServiceRef<T>) => {
      if (!map.has(ref.id)) throw new Error(`missing ${ref.id}`)
      return map.get(ref.id) as T
    },
    find: <T>(ref: ServiceRef<T>) => map.get(ref.id) as T | undefined,
  }
}

const INFO: ConnectionInfo = {
  remote: { ip: '192.0.2.1', port: 1 },
  local: { ip: '192.0.2.2', port: 110 },
  proxy: null,
  tls: null,
}

describe('createPop3Service', () => {
  it('an empty listener value turns that listener off: pop3s only', async () => {
    const log = jsonLogger(() => {}, { scope: 'boot' })
    const config = createConfigLoader(
      { kind: 'objects', objects: { pop3: { listener: { pop3: '' } } }, env: false },
      log,
    )
    const service = await createPop3Service({
      config,
      log,
      me: 'mx.example',
      root: null,
      services: services([
        [storeServiceRef, memoryStore()],
        [saslServiceRef, fixtureSasl({ users: USERS })],
      ]),
      kernel: {} as HookKernel<HarakaHooks>,
      signal: new AbortController().signal,
    })
    assert.deepEqual(
      service.tcp?.map((m) => [m.listener, m.listen?.port]),
      [['pop3s', 995]],
    )
    await config.close()
  })

  it('reads pop3.ini and mounts pop3 and pop3s with the store and SASL from ctx.services', async () => {
    const lines: string[] = []
    const log = jsonLogger((l) => lines.push(l), { scope: 'boot' })
    const config = createConfigLoader(
      { kind: 'objects', objects: { pop3: { main: { greeting: 'hello there' } } }, env: false },
      log,
    )
    const store = memoryStore()
    await store.ensureAccount('alice' as AccountId)
    const service = await createPop3Service({
      config,
      log,
      me: 'mx.example',
      root: null,
      services: services([
        [storeServiceRef, store],
        [saslServiceRef, fixtureSasl({ users: USERS })],
      ]),
      // the service registers no hooks
      kernel: {} as HookKernel<HarakaHooks>,
      signal: new AbortController().signal,
    })
    assert.equal(service.name, 'pop3')
    assert.deepEqual(
      service.tcp?.map((m) => [m.listener, m.listen?.port, m.listen?.tls]),
      [
        ['pop3', 110, 'starttls'],
        ['pop3s', 995, 'implicit'],
      ],
    )
    assert.equal(pop3.service, createPop3Service)
    assert.deepEqual(pop3.listenSpec('127.0.0.1:2110', 'none'), {
      host: '127.0.0.1',
      port: 2110,
      protocol: 'pop3',
      tls: 'none',
    })
    assert.equal(pop3.listenSpec('110', 'none').host, '::')

    const submitted: unknown[] = []
    const conn = {
      id: 'S1' as SessionId,
      info: INFO,
      log,
      signal: new AbortController().signal,
      submit: (input: unknown) => submitted.push(input),
      rebind: () => {},
      close: () => {},
    } satisfies DriverConnection<unknown>
    const handler = service.tcp?.[0]?.handler
    await handler?.onOpen?.(conn)
    assert.deepEqual(submitted, [{ type: 'reply', reply: { ok: true, text: 'hello there' } }])
    await handler?.onClose?.(conn)
    await config.close()
  })

  it('an empty pop3.ini validates: every key has a default', () => {
    const r = schema(pop3ConfigShape)['~standard'].validate({})
    assert.ok(!('issues' in r && r.issues), JSON.stringify(r))
  })

  it('the index exports the public API', () => {
    for (const name of [
      'Pop3Engine',
      'Pop3Session',
      'createPop3Handler',
      'createPop3Service',
      'parseCommand',
      'dotStuff',
    ])
      assert.ok(name in pop3, name)
  })
})

describe('createPop3Handler', () => {
  it('raises the autologout timer to the RFC 1939 §3 minimum of 10 minutes', () => {
    const config = pop3Config({ timeouts: { autologout: 1000, pre_auth: 500 } })
    const handler = createPop3Handler({
      sasl: fixtureSasl({ users: USERS }),
      store: memoryStore(),
      config: () => config,
      starttls: false,
    })
    const engine = handler.createEngine(INFO)
    const timers = (actions: readonly EngineAction<Pop3Event>[]) =>
      actions.flatMap((a) => (a.type === 'set-timer' ? [[a.name, a.ms]] : []))
    assert.deepEqual(timers(engine.submit({ type: 'reply', reply: { ok: true, text: '' } })), [['pre-auth', 500]])
    engine.submit({ type: 'authenticated' })
    assert.deepEqual(timers(engine.submit({ type: 'reply', reply: { ok: true, text: '' } })), [
      ['autologout', MIN_AUTOLOGOUT_MS],
    ])
  })

  it('refuses a connection over the listener cap with -ERR [SYS/TEMP]', () => {
    const handler = createPop3Handler({
      sasl: fixtureSasl({ users: USERS }),
      store: memoryStore(),
      config: () => pop3Config(),
      starttls: false,
    })
    assert.equal(Buffer.from(handler.refuse?.() ?? []).toString(), '-ERR [SYS/TEMP] Too many connections\r\n')
  })

  it('events for an unknown connection are ignored', async () => {
    const handler = createPop3Handler({
      sasl: fixtureSasl({ users: USERS }),
      store: memoryStore(),
      config: () => pop3Config(),
      starttls: false,
    })
    const conn = { info: INFO } as DriverConnection<never>
    assert.equal(await handler.onEvent({ type: 'closed' }, conn), undefined)
    handler.onClose?.(conn)
  })
})
