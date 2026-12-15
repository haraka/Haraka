import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { type AccountStore, type StoreService, uidSet } from '#store'
import { RawImap } from '../../../../../conformance/clients/imap-raw.ts'
import { memoryStore, startImap, type TestServer } from './support/fixtures.ts'

/** A store whose change log reads wait at a gate while it is closed, to hold NOTIFY work mid-flight. */
function gatedStore() {
  const base = memoryStore()
  let gate: Promise<void> | null = null
  let open: () => void = () => {}
  let waiting: () => void = () => {}
  let reached: Promise<void> = Promise.resolve()
  const wrap = (s: AccountStore): AccountStore =>
    new Proxy(s, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target)
        if (prop !== 'changesSince') return typeof value === 'function' ? value.bind(target) : value
        return async (...args: Parameters<AccountStore['changesSince']>) => {
          if (gate) {
            waiting()
            await gate
          }
          return target.changesSince(...args)
        }
      },
    })
  const store = new Proxy(base, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (prop !== 'open') return typeof value === 'function' ? value.bind(target) : value
      return async (...args: Parameters<StoreService['open']>) => wrap(await target.open(...args))
    },
  })
  return {
    store,
    close() {
      gate = new Promise((resolve) => {
        open = resolve
      })
      reached = new Promise((resolve) => {
        waiting = resolve
      })
    },
    reached: () => reached,
    open() {
      gate = null
      open()
    },
  }
}

describe('NOTIFY work and a running command', () => {
  let server: TestServer
  let c: RawImap
  const gated = gatedStore()
  before(async () => {
    server = await startImap({ store: gated.store })
    c = new RawImap(server.port)
    await c.greeting
    await c.run('LOGIN alice pw')
    for (let i = 1; i <= 3; i++) await c.run('APPEND INBOX', `Subject: ${i}\r\n\r\nbody ${i}\r\n`)
    await c.run('SELECT INBOX')
    await c.run('NOTIFY SET (selected (MessageNew MessageExpunge)) (personal (MessageNew MessageExpunge))')
  })
  after(async () => {
    c.close()
    await server.close()
  })

  it('lets NOTIFY work in flight finish before the next command runs', async () => {
    const st = await server.store.open('alice' as AccountId)
    const inbox = (await st.mailboxes()).find((m) => m.name === 'INBOX')
    assert.ok(inbox)
    gated.close()
    const origin = { protocol: 'imap' as const, session: 'other' as never }
    await st.store(inbox.id, uidSet([1]), { op: 'add', flags: ['\\Deleted'] }, null, origin)
    await st.expunge(inbox.id, uidSet([1]), origin)
    await st.close()
    await gated.reached()
    const reply = c.run('FETCH 1:* (UID)')
    await new Promise((resolve) => setTimeout(resolve, 50))
    gated.open()
    const lines = [...(await reply)]
    const expunge = lines.findIndex((l) => / EXPUNGE$/.test(l))
    const firstFetch = lines.findIndex((l) => / FETCH /.test(l))
    assert.ok(expunge < firstFetch, lines.join('\n'))
    assert.deepEqual(
      lines.filter((l) => / FETCH /.test(l)),
      ['* 1 FETCH (UID 2)', '* 2 FETCH (UID 3)'],
    )
  })
})
