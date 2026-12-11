import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import type { SaslService } from '@haraka/auth'
import { messageIndexer } from '@haraka/message-index'
import {
  type AccountStore,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
  StoreError,
  type StoreService,
} from 'haraka-suite/store'
import { bounded } from '@haraka/testing'
import { RawImap } from '../../../../conformance/clients/imap-raw.ts'
import { fixtureSasl, startImap } from './support/fixtures.ts'

const last = (lines: string[]) => lines.at(-1) as string

/**
 * A store whose account methods fail while `faults` names them: the seam for the session's failure paths.
 * `tripped(name)` resolves when the next injected `name` fault is thrown.
 */
function faultyStore(
  faults: Set<string>,
  driver = createMemoryDriver(),
): { service: StoreService; driver: typeof driver; tripped: (name: string) => Promise<void> } {
  const waiting = new Map<string, () => void>()
  const tripped = (name: string) => new Promise<void>((resolve) => waiting.set(name, resolve))
  const base = createStoreService({
    driver,
    blobs: createMemoryBlobStore(),
    notifier: createInProcessNotifier(),
    indexer: messageIndexer,
  })
  const wrap = (s: AccountStore): AccountStore =>
    new Proxy(s, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver)
        if (typeof v !== 'function') return v
        return (...args: unknown[]) => {
          if (faults.has(String(prop))) {
            waiting.get(String(prop))?.()
            throw new StoreError('STORE_UNAVAILABLE', `injected ${String(prop)}`)
          }
          return (v as (...a: unknown[]) => unknown).apply(target, args)
        }
      },
    })
  const service: StoreService = {
    ...base,
    open: async (account, signal) => {
      if (faults.has('open')) throw new StoreError('STORE_UNAVAILABLE', 'injected open')
      return wrap(await base.open(account, signal))
    },
    ensureAccount: (a, s) => base.ensureAccount(a, s),
  }
  return { service, driver, tripped }
}

async function login(port: number): Promise<RawImap> {
  const c = new RawImap(port)
  await c.greeting
  await c.run('LOGIN alice pw')
  return c
}

describe('imap session: failures', () => {
  it('keeps answering when the store fails under sync, IDLE, NOTIFY and LIST STATUS', async (t) => {
    const faults = new Set<string>()
    const { service, driver, tripped } = faultyStore(faults)
    const server = await startImap({ store: service })
    t.after(() => server.close())
    const a = await login(server.port)
    const b = await login(server.port)
    await a.run('CREATE Other')
    await a.run('APPEND INBOX', 'Subject: 1\r\n\r\nx\r\n')
    await a.run('SELECT INBOX')
    await b.run('APPEND INBOX', 'Subject: 2\r\n\r\nx\r\n')
    faults.add('changesSince')
    assert.match(last(await a.run('NOOP')), /OK/)
    a.socket.write('I1 IDLE\r\n')
    assert.equal(await a.waitLine(2000), '+ idling')
    const idleSync = tripped('changesSince')
    await b.run('APPEND INBOX', 'Subject: 3\r\n\r\nx\r\n')
    await bounded(idleSync, 'the IDLE sync to hit the failing store')
    a.socket.write('DONE\r\n')
    assert.match((await a.waitLine(2000)) as string, /^I1 OK/)
    faults.delete('changesSince')
    await a.run('NOTIFY SET (personal (MessageNew MessageExpunge))')
    faults.add('changesSince')
    const notifySync = tripped('changesSince')
    await b.run('APPEND Other', 'Subject: 4\r\n\r\nx\r\n')
    await bounded(notifySync, 'the NOTIFY sync to hit the failing store')
    faults.delete('changesSince')
    faults.add('status')
    const list = await a.run('LIST "" * RETURN (STATUS (MESSAGES))')
    assert.match(last(list), /OK/)
    assert.ok(!list.some((l) => l.startsWith('* STATUS')))
    faults.delete('status')
    const d = await driver.open('alice' as AccountId)
    await b.run('APPEND Other', 'Subject: 5\r\n\r\nx\r\n')
    await d.trimTombstones(await d.highestModseq())
    await d.close()
    assert.match(last(await a.run('NOOP')), /OK/)
    faults.add('open')
    const c = new RawImap(server.port)
    await c.greeting
    assert.match(last(await c.run('LOGIN alice pw')), /NO \[UNAVAILABLE\]/)
    faults.delete('open')
    faults.add('blobWriter')
    assert.match(last(await c.run('LOGIN alice pw')), /OK/)
    assert.match(last(await c.run('APPEND INBOX', 'Subject: 6\r\n\r\nx\r\n')), /NO \[UNAVAILABLE\]/)
    for (const x of [a, b, c]) x.close()
  })

  it('maps a throwing SASL exchange to a tagged NO', async (t) => {
    const good = fixtureSasl({ alice: 'pw' }, { plaintext: true })
    let calls = 0
    const sasl: SaslService = {
      ...good,
      start: (name, ctx) => {
        const ex = good.start(name, ctx)
        return (
          ex && {
            step: async (resp, signal) => {
              if (++calls >= 2) throw new Error('directory down')
              return ex.step(resp, signal)
            },
            abort: () => ex.abort(),
          }
        )
      },
    }
    const server = await startImap({ sasl })
    t.after(() => server.close())
    const c = new RawImap(server.port)
    await c.greeting
    c.socket.write('A1 AUTHENTICATE PLAIN\r\n')
    assert.equal(await c.waitLine(2000), '+ ')
    c.socket.write(`${Buffer.from('\0alice\0pw').toString('base64')}\r\n`)
    assert.match((await c.waitLine(2000)) as string, /^A1 NO \[SERVERBUG\]/)
    assert.match(
      last(await c.run(`AUTHENTICATE PLAIN ${Buffer.from('\0alice\0pw').toString('base64')}`)),
      /NO \[SERVERBUG\]/,
    )
    c.close()
  })

  it('refuses an APPEND literal over APPENDLIMIT before reading it', async (t) => {
    const server = await startImap({ settings: { appendLimit: 10 }, framer: { maxLiteral: 1 << 20 } })
    t.after(() => server.close())
    const c = await login(server.port)
    assert.match(last(await c.run('APPEND INBOX', 'x'.repeat(20))), /NO \[TOOBIG\]/)
    c.close()
  })
})
