import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId, MailboxId } from 'haraka/core'
import type { AccountStore, StoreService } from 'haraka-suite/store'
import { RawImap } from '../../../../conformance/clients/imap-raw.ts'
import { memoryStore, startImap, type TestServer } from './support/fixtures.ts'

/**
 * A session must not miss a change committed while it reads the state it then follows (SELECT, IDLE's first sync,
 * NOTIFY SET). The store runs the test's change right after the session's read returns, before the session goes on.
 */
type Gap = 'select' | 'changesSince'

function gapStore() {
  const store = memoryStore()
  let armed: { method: Gap; change: () => Promise<void> } | null = null
  const wrap = (inner: AccountStore): AccountStore =>
    new Proxy(inner, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown
        if (typeof value !== 'function') return value
        if (key !== 'select' && key !== 'changesSince') return value.bind(target)
        return async (...args: unknown[]) => {
          const out = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args)
          if (armed?.method === key) {
            const { change } = armed
            armed = null
            await change()
          }
          return out
        }
      },
    })
  const service: StoreService = Object.assign(Object.create(store) as StoreService, {
    open: async (...args: Parameters<StoreService['open']>) => wrap(await store.open(...args)),
  })
  return {
    service,
    /** Runs `change` once, right after the next `method` call of any account store returns its result. */
    after(method: Gap, change: () => Promise<void>) {
      armed = { method, change }
    },
    async append(mailbox: string, n: number) {
      const alice = await store.open('alice' as AccountId)
      try {
        const box = (await alice.mailboxes()).find((m) => m.name === mailbox)?.id as MailboxId
        const w = alice.blobWriter()
        await w.write(Buffer.from(`Subject: m${n}\r\n\r\nbody ${n}\r\n`))
        const blob = await w.commit()
        await alice.append(box, [{ blob, flags: [], internalDate: Date.now() }], { protocol: 'imap', session: null })
      } finally {
        await alice.close()
      }
    },
  }
}

/** Waits up to 10 s for an unsolicited line matching `re`; the lines seen meanwhile are in the message. */
async function expectPushed(c: RawImap, re: RegExp) {
  const seen: string[] = []
  for (const end = Date.now() + 10_000; Date.now() < end; ) {
    const line = await c.waitLine(end - Date.now())
    if (line === null) break
    if (re.test(line)) return
    seen.push(line)
  }
  assert.fail(`no ${re} pushed; got ${JSON.stringify(seen)}`)
}

describe('imap sessions: a change while the session reads what it follows', () => {
  let server: TestServer
  let gap: ReturnType<typeof gapStore>
  let c: RawImap
  before(async () => {
    gap = gapStore()
    server = await startImap({ store: gap.service })
    c = new RawImap(server.port)
    await c.greeting
    await c.run('LOGIN alice pw')
    await c.run('CREATE Other')
    await gap.append('INBOX', 1)
  })
  after(async () => {
    c.close()
    await server.close()
  })

  it('SELECT: an append during the read is reported by the next NOOP at the latest', async () => {
    gap.after('select', () => gap.append('INBOX', 2))
    const selected = await c.run('SELECT INBOX')
    assert.ok(selected.includes('* 1 EXISTS'), selected.join('\n'))
    const lines = [...selected, ...(await c.run('NOOP'))]
    assert.ok(lines.includes('* 2 EXISTS'), lines.join('\n'))
  })

  it('IDLE: an append during the first sync is pushed', async () => {
    await gap.append('INBOX', 3)
    gap.after('changesSince', () => gap.append('INBOX', 4))
    c.drain()
    c.socket.write('I1 IDLE\r\n')
    await expectPushed(c, /^\* 3 EXISTS$/)
    await expectPushed(c, /^\+ /)
    await expectPushed(c, /^\* 4 EXISTS$/)
    c.socket.write('DONE\r\n')
    await expectPushed(c, /^I1 OK/)
  })

  it('NOTIFY SET: an append while the cursor is read is notified', async () => {
    await c.run('UNSELECT')
    gap.after('changesSince', () => gap.append('Other', 5))
    c.drain()
    const set = await c.run('NOTIFY SET (personal (MessageNew MessageExpunge))')
    assert.match(set.at(-1) as string, / OK /)
    const status = /^\* STATUS Other \(MESSAGES 1 /
    if (!set.some((l) => status.test(l))) await expectPushed(c, status)
    await c.run('NOTIFY NONE')
  })
})
