import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type AccountId, clockServiceRef, type HookKernel, type ServiceRef, type Services } from 'haraka/core'
import { saslServiceRef } from '#auth'
import { createConfigLoader, schema } from '@haraka/config/schema'
import { messageIndexer } from '@haraka/message-index'
import {
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
  StoreError,
  storeServiceRef,
} from '#store'
import { waitFor } from '@haraka/testing'
import type { HarakaHooks } from 'haraka'
import { createWireDriver } from 'haraka/wire'
import { RawImap } from '../../../../../conformance/clients/imap-raw.ts'
import { textLogger } from '../../../../../conformance/smtp/log.ts'
import { createImapService, imapConfigShape, listenSpec, service, settingsFromConfig } from '../../src/imap/index.ts'
import { storeFailure } from '../../src/imap/session/errors.ts'
import { driverOptions, fixtureSasl, memoryStore, startImap } from './support/fixtures.ts'

const last = (lines: string[]) => lines.at(-1) as string
const services = (entries: [ServiceRef<unknown>, unknown][]): Services => {
  const map = new Map(entries.map(([ref, impl]) => [ref.id, impl]))
  return { get: <T>(ref: ServiceRef<T>) => map.get(ref.id) as T, find: <T>(ref: ServiceRef<T>) => map.get(ref.id) as T }
}

describe('imap service factory', () => {
  it('reads imap.ini and mounts imap (STARTTLS) and imaps', async () => {
    const log = textLogger(() => {}, { scope: 'boot' })
    const config = createConfigLoader(
      {
        kind: 'objects',
        objects: { imap: { main: { greeting: 'hi there' }, extensions: { sort: false } } },
        env: false,
      },
      log,
    )
    assert.equal(service, createImapService)
    const svc = await createImapService({
      config,
      log,
      me: 'mx.example',
      root: null,
      services: services([
        [storeServiceRef, memoryStore()],
        [saslServiceRef, fixtureSasl({ alice: 'pw' })],
      ]),
      // the service registers no hooks
      kernel: {} as HookKernel<HarakaHooks>,
      signal: new AbortController().signal,
    })
    assert.equal(svc.name, 'imap')
    assert.deepEqual(
      svc.tcp?.map((m) => [m.listener, m.listen?.port, m.listen?.tls]),
      [
        ['imap', 143, 'starttls'],
        ['imaps', 993, 'implicit'],
      ],
    )
    assert.deepEqual(listenSpec('10.0.0.1:1143', 'none', 5), {
      host: '10.0.0.1',
      port: 1143,
      protocol: 'imap',
      tls: 'none',
      idleMs: 1_800_000,
    })
    assert.equal(listenSpec('143', 'none', 0).host, '::')
    assert.deepEqual(svc.health?.(), [{ name: 'imap', ok: true, detail: '0 sessions' }])
    await config.close()
  })

  it('an empty listener value turns that listener off: imaps only', async () => {
    const log = textLogger(() => {}, { scope: 'boot' })
    const config = createConfigLoader(
      { kind: 'objects', objects: { imap: { listener: { imap: '', imaps: '[::1]:1993' } } }, env: false },
      log,
    )
    const svc = await createImapService({
      config,
      log,
      me: 'mx.example',
      root: null,
      services: services([
        [storeServiceRef, memoryStore()],
        [saslServiceRef, fixtureSasl({ alice: 'pw' })],
      ]),
      kernel: {} as HookKernel<HarakaHooks>,
      signal: new AbortController().signal,
    })
    assert.deepEqual(
      svc.tcp?.map((m) => [m.listener, m.listen?.host, m.listen?.port]),
      [['imaps', '::1', 1993]],
    )
    await config.close()
  })

  it('maps every imap.ini value to session settings', () => {
    const r = schema(imapConfigShape)['~standard'].validate({})
    assert.ok('value' in r)
    const s = settingsFromConfig((r as { value: never }).value, true, 'mx.example')
    assert.equal(s.starttls, true)
    assert.equal(s.hostname, 'mx.example')
    assert.equal(s.compress, true)
    assert.equal(s.appendLimit, 50 * 1024 * 1024)
    assert.equal(s.jmapUrl, null)
    assert.equal(s.sieveUrl, null)
    assert.deepEqual(s.disabled, [])
    const off = schema(imapConfigShape)['~standard'].validate({
      extensions: { catenate: 'false', uidbatches: 'false' },
    })
    assert.deepEqual(settingsFromConfig((off as { value: never }).value, false, 'x').disabled, [
      'CATENATE',
      'UIDBATCHES',
    ])
  })

  it('reads the clock from clockServiceRef', async (t) => {
    const log = textLogger(() => {}, { scope: 'boot' })
    const config = createConfigLoader(
      { kind: 'objects', objects: { imap: { main: { login_requires_tls: false } } }, env: false },
      log,
    )
    t.after(() => config.close())
    const svc = await createImapService({
      config,
      log,
      me: 'mx.example',
      root: null,
      services: services([
        [storeServiceRef, memoryStore()],
        [saslServiceRef, fixtureSasl({ alice: 'pw' }, { plaintext: true })],
        [clockServiceRef, { now: () => Date.UTC(2031, 0, 2, 3, 4, 5), monotonic: () => 0 }],
      ]),
      kernel: {
        decide: () => ({ decision: undefined, decidedBy: null, findings: {} }),
        transform: (_hook: string, _target: unknown, value: unknown) => ({
          value,
          decision: undefined,
          decidedBy: null,
        }),
        observe: () => {},
      } as unknown as HookKernel<HarakaHooks>,
      signal: new AbortController().signal,
    })
    const running = await createWireDriver().listen(
      { options: driverOptions(0), handler: svc.tcp?.[0]?.handler as never, reusePort: false, backlog: 16 },
      log,
    )
    t.after(() => running.drain(100))
    const c = new RawImap(running.info.port)
    t.after(() => c.close())
    await c.greeting
    await c.run('LOGIN alice pw')
    await c.run('APPEND INBOX', 'Subject: clock\r\n\r\nx\r\n')
    await c.run('SELECT INBOX')
    assert.match((await c.run('FETCH 1 INTERNALDATE'))[0] as string, /" 2-Jan-2031 03:04:05 \+0000"/)
  })

  it('APPEND takes a one-digit day bare in its date-time, as clients send it', async (t) => {
    const server = await startImap()
    t.after(() => server.close())
    const c = new RawImap(server.port)
    t.after(() => c.close())
    await c.greeting
    await c.run('LOGIN alice pw')
    for (const day of ['6-Dec-2026 01:02:03 +0000', '06-Dec-2026 01:02:03 +0000', ' 6-Dec-2026 01:02:03 +0000']) {
      const reply = await c.run(`APPEND INBOX "${day}"`, 'Subject: d\r\n\r\nx\r\n')
      assert.match(reply.at(-1) as string, /^T\d+ OK \[APPENDUID /, day)
    }
    assert.match(
      (await c.run('APPEND INBOX "6-Dec-2026 25:02:03 +0000"', 'Subject: d\r\n\r\nx\r\n')).at(-1) as string,
      /^T\d+ BAD/,
    )
    await c.run('SELECT INBOX')
    const fetch = (await c.run('FETCH 1:3 INTERNALDATE')).join('\n')
    assert.match(fetch, /" 6-Dec-2026 01:02:03 \+0000"/)
    assert.equal((fetch.match(/INTERNALDATE/g) ?? []).length, 3)
  })
})

describe('imap session: edges', () => {
  it('maps only store errors', () => {
    assert.equal(storeFailure(new Error('x')), null)
    assert.deepEqual(storeFailure(new StoreError('STORE_UIDVALIDITY', 'u')), { text: 'u' })
  })

  it('reads settings per connection and refuses oversized lines and literals', async (t) => {
    let greeting = 'first'
    const server = await startImap({ settings: () => ({ loginRequiresTls: false, greeting, appendLimit: 10 }) })
    t.after(() => server.close())
    const a = new RawImap(server.port)
    t.after(() => a.close())
    assert.match(await a.greeting, /\] first$/)
    greeting = 'second'
    const b = new RawImap(server.port)
    assert.match(await b.greeting, /\] second$/)
    await b.run('LOGIN alice pw')
    assert.match(last(await b.run('APPEND INBOX', 'x'.repeat(20))), /NO \[TOOBIG\]/)
    b.socket.write(`L1 NOOP ${'x'.repeat(70_000)}\r\n`)
    assert.match((await b.waitLine(2000)) as string, /^L1 BAD Command refused: line-too-long/)
    b.socket.write(`* ${'x'.repeat(70_000)}\r\n`)
    assert.match((await b.waitLine(2000)) as string, /^\* BAD Command refused: line-too-long/)
    b.socket.write('L2 LOGIN {99999999999}\r\n')
    assert.match((await b.waitLine(2000)) as string, /^L2 NO \[TOOBIG\]|^L2 BAD/)
    b.close()
  })

  it('resynchronises a view from the UID list once the change log is trimmed', async () => {
    const driver = createMemoryDriver()
    const store = createStoreService({
      driver,
      blobs: createMemoryBlobStore(),
      notifier: createInProcessNotifier(),
      indexer: messageIndexer,
    })
    const server = await startImap({ store })
    const a = new RawImap(server.port)
    await a.greeting
    await a.run('LOGIN alice pw')
    for (let i = 1; i <= 3; i++) await a.run('APPEND INBOX', `Subject: ${i}\r\n\r\nx\r\n`)
    await a.run('SELECT INBOX')
    const b = new RawImap(server.port)
    await b.greeting
    await b.run('LOGIN alice pw')
    await b.run('SELECT INBOX')
    await b.run('STORE 1 +FLAGS.SILENT (\\Deleted)')
    await b.run('EXPUNGE')
    await b.run('APPEND INBOX', 'Subject: 4\r\n\r\nx\r\n')
    const d = await driver.open('alice' as AccountId)
    await d.trimTombstones(await d.highestModseq())
    await d.close()
    const n = await a.run('NOOP')
    assert.ok(n.includes('* 1 EXPUNGE'), n.join('\n'))
    assert.ok(n.includes('* 3 EXISTS'), n.join('\n'))
    a.close()
    b.close()
    await server.close()
  })

  it('counts its sessions and logs every line with the session id', async (t) => {
    const server = await startImap({ now: () => Date.UTC(2026, 0, 1), parser: { maxNesting: 4 }, preAuthMs: 60_000 })
    t.after(() => server.close())
    const c = new RawImap(server.port)
    await c.greeting
    await c.run('LOGIN alice pw')
    assert.equal([...server.handler.sessions][0]?.state, 'authenticated')
    await c.run('APPEND INBOX', 'Subject: d\r\n\r\nx\r\n')
    await c.run('SELECT INBOX')
    assert.match((await c.run('FETCH 1 INTERNALDATE'))[0] as string, /" 1-Jan-2026 00:00:00 \+0000"/)
    assert.match((await c.run('SEARCH ((((ALL)))))'))[0] as string, /BAD|SEARCH/)
    await c.run('LOGOUT')
    await c.closed
    await waitFor(() => server.handler.sessions.size === 0, 'the logged-out session to end')
    const ids = server.lines.filter((l) => !l.includes('[boot]'))
    assert.ok(ids.length > 0)
    for (const l of ids) assert.match(l, /^\[\w+\] \[[0-9A-F-]{36}\]/)
    await server.close()
  })
})
