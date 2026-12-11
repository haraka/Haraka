import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, MailboxId } from 'haraka/core'
import { createLogger } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import {
  type AccountStore,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
  type StoreService,
} from 'haraka-suite/store'
import { createDeliverService } from '../src/index.ts'
import { memoryDirectory } from './support/directory.ts'
import { bodyOf, makeItem } from './support/harness.ts'

const log = createLogger({ sinks: [] }, { scope: 'worker:0' })
const ALICE = 'alice@example.com' as AccountId
const ORIGIN = { protocol: 'imap' as const, session: null }

describe('deliver per-account mailbox cache and ChangeBeacon invalidation', () => {
  it('avoids redundant open/mailboxes RPCs on repeated deliveries and invalidates on mailbox create/rename', async () => {
    const driver = createMemoryDriver()
    const blobs = createMemoryBlobStore()
    const notifier = createInProcessNotifier()
    const real = createStoreService({ driver, blobs, notifier, indexer: messageIndexer })
    const counts = { open: 0, mailboxes: 0, appendRaw: 0, append: 0, blobWriter: 0 }

    const spy: StoreService = {
      ...real,
      async open(account, signal, opts) {
        counts.open++
        const inner = await real.open(account, signal, opts)
        const wrapped: AccountStore = {
          ...inner,
          async mailboxes(s) {
            counts.mailboxes++
            return inner.mailboxes(s)
          },
          blobWriter(s) {
            counts.blobWriter++
            return inner.blobWriter(s)
          },
          async append(mb, msgs, origin, s) {
            counts.append++
            return inner.append(mb, msgs, origin, s)
          },
          async appendRaw(mb, msgs, origin, s) {
            counts.appendRaw++
            const inputs = []
            for (const m of msgs) {
              const w = inner.blobWriter(s)
              await w.write(m.raw)
              inputs.push({ blob: await w.commit(s), flags: m.flags, internalDate: m.internalDate })
            }
            return inner.append(mb, inputs, origin, s)
          },
        }
        return wrapped
      },
    }

    const directory = memoryDirectory({
      domains: [{ name: 'example.com' }],
      principals: [{ name: 'alice', account: ALICE, emails: ['alice@example.com'] }],
    })
    let fileintoTarget: string | null = null
    const deliver = createDeliverService({
      directory,
      store: spy,
      log,
      sieve: {
        script: async () => (fileintoTarget ? { id: 's1', source: '' } : null),
        run: async () => [{ action: 'fileinto', mailbox: fileintoTarget as string, create: false }],
      },
    })

    try {
      await real.ensureAccount(ALICE)
      for (let i = 1; i <= 5; i++) {
        const res = await deliver.deliver(
          makeItem(['alice@example.com']),
          bodyOf(`Subject: msg ${i}\r\n\r\nbody ${i}\r\n`),
        )
        assert.equal(res.get('alice@example.com')?.outcome, 'stored')
      }
      // 5 deliveries: open() and mailboxes() called only ONCE (cached thereafter), and appendRaw used!
      assert.equal(counts.open, 1)
      assert.equal(counts.mailboxes, 1)
      assert.equal(counts.appendRaw, 5)
      assert.equal(counts.blobWriter, 0)

      // Create a new mailbox outside deliver -> ChangeBeacon immediately invalidates cache
      const ext = await real.open(ALICE)
      const news = await ext.createMailbox('News', {}, ORIGIN)
      fileintoTarget = 'News'
      const rNew = await deliver.deliver(makeItem(['alice@example.com']), bodyOf('Subject: news\r\n\r\nhello news\r\n'))
      const oNew = rNew.get('alice@example.com')
      assert.equal(oNew?.outcome, 'stored')
      if (oNew?.outcome === 'stored') assert.equal(oNew.mailbox.id, news.id)
      assert.equal(counts.mailboxes, 2)

      // Rename mailbox -> ChangeBeacon immediately invalidates cache
      await ext.renameMailbox(news.id as MailboxId, 'NewsRenamed', ORIGIN)
      fileintoTarget = 'NewsRenamed'
      const rRen = await deliver.deliver(
        makeItem(['alice@example.com']),
        bodyOf('Subject: renamed\r\n\r\nhello renamed\r\n'),
      )
      const oRen = rRen.get('alice@example.com')
      assert.equal(oRen?.outcome, 'stored')
      if (oRen?.outcome === 'stored') {
        assert.equal(oRen.mailbox.id, news.id)
        assert.equal(oRen.mailbox.name, 'NewsRenamed')
      }
      assert.equal(counts.mailboxes, 3)

      // Old name no longer matches -> falls back to INBOX per RFC 5228 §4.1
      fileintoTarget = 'News'
      const rOld = await deliver.deliver(makeItem(['alice@example.com']), bodyOf('Subject: old\r\n\r\nfallback\r\n'))
      const oOld = rOld.get('alice@example.com')
      assert.equal(oOld?.outcome, 'stored')
      if (oOld?.outcome === 'stored') assert.equal(oOld.mailbox.name, 'INBOX')
      assert.equal(counts.mailboxes, 3)

      // Deleting the account while cached triggers stale-cache eviction and clean re-creation on next delivery
      await real.deleteAccount(ALICE)
      fileintoTarget = null
      const rRec = await deliver.deliver(makeItem(['alice@example.com']), bodyOf('Subject: recreated\r\n\r\nok\r\n'))
      assert.equal(rRec.get('alice@example.com')?.outcome, 'stored')

      await ext.close()
    } finally {
      await deliver.close?.()
      await real.close()
      await notifier.close()
      await blobs.close()
      await driver.close()
    }
  })

  it('handles concurrent cold deliveries and deliver_encrypt transforms on the appendRaw path', async () => {
    const driver = createMemoryDriver()
    const blobs = createMemoryBlobStore()
    const notifier = createInProcessNotifier()
    const real = createStoreService({ driver, blobs, notifier, indexer: messageIndexer })
    const rawBodies: string[] = []
    const spy: StoreService = {
      ...real,
      async open(account, signal, opts) {
        const inner = await real.open(account, signal, opts)
        return {
          ...inner,
          async appendRaw(mb, msgs, origin, s) {
            for (const m of msgs) rawBodies.push(Buffer.from(m.raw).toString('utf8'))
            const inputs = []
            for (const m of msgs) {
              const w = inner.blobWriter(s)
              await w.write(m.raw)
              inputs.push({ blob: await w.commit(s), flags: m.flags, internalDate: m.internalDate })
            }
            return inner.append(mb, inputs, origin, s)
          },
        }
      },
    }
    const directory = memoryDirectory({
      domains: [{ name: 'example.com' }],
      principals: [{ name: 'alice', account: ALICE, emails: ['alice@example.com'] }],
    })
    const kernel = {
      decide: async () => ({ decision: undefined, decidedBy: null, findings: {} }),
      provide: async () => ({ value: undefined, decision: undefined, decidedBy: null }),
      transform: async (hook: string, _target: unknown, value: unknown) => {
        if (hook !== 'deliver_encrypt') return { value, decision: undefined, decidedBy: null }
        const chunks: Buffer[] = []
        for await (const c of value as ReadableStream<Uint8Array>) chunks.push(Buffer.from(c))
        const wrapped = Buffer.concat([Buffer.from('X-Encrypted: yes\r\n'), ...chunks])
        return {
          value: new ReadableStream({
            start(c) {
              c.enqueue(wrapped)
              c.close()
            },
          }),
          decision: undefined,
          decidedBy: null,
        }
      },
      lifecycle: async () => ({ failure: null, decision: undefined, decidedBy: null }),
      observe: () => {},
      plans: () => [{ hook: 'deliver_encrypt', scope: {} as never, entries: [{} as never] }],
    }
    const deliver = createDeliverService({ directory, store: spy, log, kernel: kernel as never })
    try {
      await real.ensureAccount(ALICE)
      const results = await Promise.all([
        deliver.deliver(makeItem(['alice@example.com']), bodyOf('Subject: c1\r\n\r\none\r\n')),
        deliver.deliver(makeItem(['alice@example.com']), bodyOf('Subject: c2\r\n\r\ntwo\r\n')),
      ])
      assert.equal(results[0].get('alice@example.com')?.outcome, 'stored')
      assert.equal(results[1].get('alice@example.com')?.outcome, 'stored')
      assert.equal(
        rawBodies.every((b) => b.startsWith('X-Encrypted: yes\r\n')),
        true,
      )
    } finally {
      await deliver.close?.()
      await real.close()
      await notifier.close()
      await blobs.close()
      await driver.close()
    }
  })
})
