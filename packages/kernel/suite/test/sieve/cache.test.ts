import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import {
  type AccountStore,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
  type StoreService,
} from '#store'
import { createSieveRunner, JMAP_VACATION_ENTRY, metadataScriptStore, metadataTrackingStore } from '#sieve'
import { METADATA_SCRIPT_STORE } from '#sieve/storage'

const ALICE = 'alice@example.com' as AccountId

describe('SieveRunner per-account metadata cache and ChangeBeacon invalidation', () => {
  it('keeps the cached script across tracking writes, and never reads the tracking entry with the scripts', async () => {
    const driver = createMemoryDriver()
    const blobs = createMemoryBlobStore()
    const notifier = createInProcessNotifier()
    const real = createStoreService({ driver, blobs, notifier, indexer: messageIndexer })
    const reads: { names: readonly string[]; depth: unknown; got: string[] }[] = []
    const spy: StoreService = {
      ...real,
      async open(account, signal, opts) {
        const inner = await real.open(account, signal, opts)
        return {
          ...inner,
          async getMetadata(mb, names, o, s) {
            const got = await inner.getMetadata(mb, names, o, s)
            reads.push({ names, depth: o.depth, got: got.map((e) => e.name) })
            return got
          },
        }
      },
    }
    const scripts = metadataScriptStore(spy)
    const runner = createSieveRunner({ scripts, store: spy, me: 'mail.example.com' })
    try {
      await real.ensureAccount(ALICE)
      const s1 = await scripts.put(ALICE, 'main', 'keep;')
      await scripts.activate(ALICE, s1.id)
      assert.equal((await runner.script(ALICE))?.id, s1.id)
      const tracking = metadataTrackingStore(real)
      await tracking.record(ALICE, [{ id: 'vacation:x', expiresAt: Date.now() + 60_000, refresh: true }])
      reads.length = 0
      assert.equal((await runner.script(ALICE))?.id, s1.id)
      assert.ok(
        reads.every((r) => r.depth === 0),
        `a tracking write made the runner load every script again: ${JSON.stringify(reads)}`,
      )
      reads.length = 0
      assert.equal((await scripts.active(ALICE))?.id, s1.id)
      assert.ok(
        reads.every((r) => r.got.every((name) => !name.includes('tracking'))),
        JSON.stringify(reads),
      )
      assert.equal(await tracking.seen(ALICE, 'vacation:x'), true)
    } finally {
      await runner.close?.()
      await real.close()
      await notifier.close()
      await blobs.close()
      await driver.close()
    }
  })

  it('caches active script and JMAP vacation presence and invalidates immediately on metadata beacons', async () => {
    const driver = createMemoryDriver()
    const blobs = createMemoryBlobStore()
    const notifier = createInProcessNotifier()
    const real = createStoreService({ driver, blobs, notifier, indexer: messageIndexer })
    const counts = { open: 0, getMetadata: 0 }

    const spy: StoreService = {
      ...real,
      async open(account, signal, opts) {
        counts.open++
        const inner = await real.open(account, signal, opts)
        const wrapped: AccountStore = {
          ...inner,
          async getMetadata(mb, names, o, s) {
            counts.getMetadata++
            return inner.getMetadata(mb, names, o, s)
          },
        }
        return wrapped
      },
    }

    let clock = Date.parse('2026-12-02T12:00:00Z')
    const scripts = metadataScriptStore(spy)
    const runner = createSieveRunner({ scripts, store: spy, me: 'mail.example.com', now: () => clock })
    try {
      await real.ensureAccount(ALICE)

      // 5 consecutive script() checks with no script & no vacation -> only 1 cold metadata load!
      for (let i = 0; i < 5; i++) assert.equal(await runner.script(ALICE), null)
      const afterCold = counts.getMetadata
      assert.ok(afterCold <= 2, `expected <=2 metadata queries on cold miss, got ${afterCold}`)

      // Upload & activate a Sieve script via real store (simulating ManageSieve / JMAP on another worker)
      const extScripts = metadataScriptStore(real)
      const s1 = await extScripts.put(ALICE, 'main', 'keep;')
      await extScripts.activate(ALICE, s1.id)

      // Cache must invalidate immediately and see the new active script!
      const active1 = await runner.script(ALICE)
      assert.equal(active1?.id, s1.id)
      assert.equal(active1?.source, 'keep;')
      const afterActivate = counts.getMetadata
      // Repeated checks hit cache (0 additional getMetadata calls)
      for (let i = 0; i < 5; i++) assert.equal((await runner.script(ALICE))?.id, s1.id)
      assert.equal(counts.getMetadata, afterActivate)

      // Deactivate script -> immediately returns null
      await extScripts.activate(ALICE, null)
      assert.equal(await runner.script(ALICE), null)

      // Enable time-windowed JMAP VacationResponse -> immediately detected via metadata beacon
      const ext = await real.open(ALICE)
      await ext.setMetadata(null, [
        {
          name: JMAP_VACATION_ENTRY,
          value: new TextEncoder().encode(
            JSON.stringify({
              isEnabled: true,
              fromDate: '2026-12-02T11:00:00Z',
              toDate: '2026-12-02T13:00:00Z',
              subject: 'OOO',
              textBody: 'Away',
              updatedAt: '2026-12-02T12:00:00Z',
            }),
          ),
        },
      ])
      const vac = await runner.script(ALICE)
      assert.deepEqual(vac, { id: '', source: '' })
      const afterVac = counts.getMetadata

      // Repeated check hits cache (0 extra RPCs)
      assert.deepEqual(await runner.script(ALICE), { id: '', source: '' })
      assert.equal(counts.getMetadata, afterVac)

      // Advancing clock past toDate expires vacation in memory with 0 extra RPCs!
      clock = Date.parse('2026-12-02T14:00:00Z')
      assert.equal(await runner.script(ALICE), null)
      assert.equal(counts.getMetadata, afterVac)

      // Deleting the account evicts the cached entry and returns null cleanly
      await real.deleteAccount(ALICE)
      assert.equal(await runner.script(ALICE), null)

      // Concurrent cold calls on a new account share one cached entry
      const bob = 'bob@example.com' as AccountId
      await real.ensureAccount(bob)
      const [b1, b2] = await Promise.all([runner.script(bob), runner.script(bob)])
      assert.equal(b1, null)
      assert.equal(b2, null)

      // Custom non-metadata ScriptStore bypasses script caching cleanly
      const { [METADATA_SCRIPT_STORE]: _, ...custom } = {
        ...scripts,
        active: async () => ({ id: 'c1', name: 'main', source: 'keep;', active: true }),
      }
      const customRunner = createSieveRunner({
        scripts: custom,
        store: spy,
        me: 'mail.example.com',
      })
      assert.equal((await customRunner.script(bob))?.id, 'c1')
      await customRunner.close?.()

      await ext.close()
    } finally {
      await runner.close?.()
      await real.close()
      await notifier.close()
      await blobs.close()
      await driver.close()
    }
  })
})
