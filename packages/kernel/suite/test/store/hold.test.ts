import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, MailboxId, SessionId, Uid } from 'haraka/core'
import {
  type Collection,
  type CollectionId,
  type Etag,
  GroupwareError,
  type GroupwareStore,
  type PutOptions,
  type ScheduleTag,
} from '#groupware'
import {
  type AccountStore,
  createGroupwareService,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createMemoryGroupwareDriver,
  createStoreService,
  DEFAULT_GROUPWARE_LIMITS,
  type GroupwareAccountDriver,
  type GroupwareDriver,
  type MessageMeta,
  purgeOlder,
} from '#store'
import { fixtureIndexer } from '../../../../../conformance/store/fixture-index.ts'
import { createHoldGuard, createMemoryArchive, createRetentionState, type Hold } from '#retention'
import { card } from '../../../../../conformance/store/groupware-fixture.ts'
import { GW_ORIGIN } from '../../../../../conformance/store/groupware-kit.ts'
import { recordingHold } from '../../../../../conformance/store/hold-kit.ts'
import { ORIGIN } from '../../../../../conformance/store/kit.ts'

const A = 'a' as AccountId

describe('legal hold and purge units', () => {
  it('purgeOlder falls back to INTERNALDATE for messages stored before SAVEDATE was kept', async () => {
    const rows: MessageMeta[] = [
      { uid: 1 as Uid, saveDate: null, internalDate: 10, size: 5 },
      { uid: 2 as Uid, saveDate: null, internalDate: 30, size: 7 },
    ]
    // only fetchMeta is read on a dry run
    const store = {
      async *fetchMeta() {
        yield rows
      },
    } as unknown as AccountStore
    assert.deepEqual(await purgeOlder(store, 'm' as MailboxId, 20, { origin: ORIGIN, pageSize: 10, dryRun: true }), {
      messages: 1,
      bytes: 5,
    })
  })

  it('deletes an account that is not on hold', async () => {
    const rec = recordingHold(() => false)
    const driver = createMemoryDriver()
    const svc = createStoreService({
      driver,
      blobs: createMemoryBlobStore(),
      notifier: createInProcessNotifier(),
      indexer: fixtureIndexer(),
      hold: rec.hold,
    })
    await svc.ensureAccount(A)
    await svc.deleteAccount(A)
    const gw = createGroupwareService({
      driver: createMemoryGroupwareDriver(),
      notifier: createInProcessNotifier(),
      hold: rec.hold,
    })
    await (await gw.open(A)).close()
    await gw.deleteAccount(A)
    assert.deepEqual([rec.messages, rec.objects], [[], []])
  })

  it('two workers keep each version that ten racing writes replace, once each in the archive', async () => {
    const driver = createMemoryGroupwareDriver()
    const archive = createMemoryArchive()
    const hold = { scope: { type: 'principal', account: A }, releasedAt: null } as unknown as Hold
    const state = { ...createRetentionState(archive), activeHolds: async () => [hold] }
    // two workers: each its own service and hold guard over the one store and archive
    const worker = () =>
      createGroupwareService({
        driver,
        notifier: createInProcessNotifier(),
        hold: createHoldGuard({ state, archive, owner: async () => null, refreshMs: 60_000, now: Date.now }),
      })
    const services = [worker(), worker()]
    const [a, b] = await Promise.all(services.map((s) => s.open(A)))
    const book = (await a?.collectionByName('addressbook', 'default')) as Collection
    const version = (n: number) => card({ fn: `v${n}`, uid: 'c' }, 'c.vcf')
    const put = (s: GroupwareStore, n: number) =>
      s.put(book.id, 'c.vcf', version(n).bytes, version(n).parsed, {
        precondition: { type: 'none' },
        contentType: 'text/vcard; charset=utf-8',
        origin: { ...GW_ORIGIN, session: `w${n}` as SessionId },
      })
    const text = (bytes: Uint8Array) => Buffer.from(bytes).toString()
    await put(a as GroupwareStore, 0)
    await Promise.all(Array.from({ length: 10 }, (_, i) => put((i % 2 ? b : a) as GroupwareStore, i + 1)))
    const kept = [...archive.objects].filter(([k]) => k.endsWith('.vcf')).map(([, bytes]) => text(bytes))
    const live: string[] = []
    for await (const page of (a as GroupwareStore).get(book.id, ['c.vcf'], { data: true }))
      for (const o of page) live.push(text(o.data as Uint8Array))
    assert.equal(kept.length, 10)
    assert.deepEqual(
      [...kept, ...live].sort(),
      Array.from({ length: 11 }, (_, n) => text(version(n).bytes)).sort(),
      'each version is kept once or live',
    )
    // the archive keys sort in write order; each record names the writer of the version that followed
    const records = [...archive.objects]
      .filter(([k]) => k.endsWith('.json'))
      .sort(([x], [y]) => (x < y ? -1 : 1))
      .map(([, bytes]) => JSON.parse(text(bytes)) as { file: string; origin: { session: string } })
    const n = (bytes: string) => Number(/FN:v(\d+)/.exec(bytes)?.[1])
    const chain = [...records.map((r) => n(text(archive.objects.get(r.file) as Uint8Array))), n(live[0] as string)]
    assert.deepEqual(
      records.map((r) => r.origin.session),
      chain.slice(1).map((v) => `w${v}`),
      'each record names the write that replaced its version',
    )
    for (const s of services) await s.close()
  })

  it('retries a held write that a write from another worker beat, and keeps both versions', async () => {
    const rec = recordingHold(() => true)
    const memory = createMemoryGroupwareDriver()
    const version = (n: number, name: string) => card({ fn: `v${n}`, uid: name }, name)
    const opts = { precondition: { type: 'none' }, contentType: 'text/vcard; charset=utf-8' } as const
    let race: ((d: GroupwareAccountDriver) => Promise<unknown>) | null = null
    let storm = false
    // the other worker's write lands between this worker's keep and its write; in a storm, before every attempt
    const racing = async (d: GroupwareAccountDriver) => {
      const other = race
      if (!storm) race = null
      await other?.(d)
    }
    const driver: GroupwareDriver = {
      ...memory,
      async open(account, defaults, signal) {
        const d = await memory.open(account, defaults, signal)
        return {
          ...d,
          put: async (...args) => {
            await racing(d)
            return d.put(...args)
          },
          delete: async (...args) => {
            await racing(d)
            return d.delete(...args)
          },
          move: async (...args) => {
            await racing(d)
            return d.move(...args)
          },
          deleteCollection: async (...args) => {
            await racing(d)
            return d.deleteCollection(...args)
          },
        }
      },
    }
    const gw = createGroupwareService({ driver, notifier: createInProcessNotifier(), hold: rec.hold })
    const store = await gw.open(A)
    const book = (await store.collectionByName('addressbook', 'default')) as Collection
    const write = (d: GroupwareAccountDriver, collection: CollectionId, n: number, name = 'c.vcf') =>
      d.put(collection, name, version(n, name).bytes, version(n, name).parsed, opts, {
        ...DEFAULT_GROUPWARE_LIMITS,
        storage: null,
      })
    const put = (n: number, extra: Partial<PutOptions> = {}, name = 'c.vcf', collection = book.id) =>
      store.put(collection, name, version(n, name).bytes, version(n, name).parsed, {
        ...opts,
        origin: GW_ORIGIN,
        ...extra,
      })
    const kept = () => [
      ...new Set(rec.objects.map((o) => `${o.collection}/${o.name}:${Buffer.from(o.data).toString()}`)),
    ]
    const fn = (n: number, path: string) =>
      `${path}:${Buffer.from(version(n, path.split('/')[1] as string).bytes).toString()}`

    await put(0)
    race = (d) => write(d, book.id, 1)
    await put(2)
    assert.deepEqual(kept(), [fn(0, 'default/c.vcf'), fn(1, 'default/c.vcf')])

    rec.objects.length = 0
    race = (d) => write(d, book.id, 3)
    await store.delete(book.id, 'c.vcf', { type: 'none' }, GW_ORIGIN)
    assert.deepEqual(kept(), [fn(2, 'default/c.vcf'), fn(3, 'default/c.vcf')])

    rec.objects.length = 0
    const other = await store.createCollection({ kind: 'addressbook', name: 'other', displayName: 'O' }, GW_ORIGIN)
    await put(4, {}, 'm.vcf')
    await put(5, {}, 'm.vcf', other.id)
    race = (d) => write(d, book.id, 6, 'm.vcf')
    await store.move(other.id, 'm.vcf', book.id, 'm.vcf', {
      precondition: { type: 'none' },
      overwrite: true,
      origin: GW_ORIGIN,
    })
    assert.deepEqual(kept(), [fn(4, 'default/m.vcf'), fn(6, 'default/m.vcf')])

    rec.objects.length = 0
    const team = await store.createCollection({ kind: 'addressbook', name: 'team', displayName: 'T' }, GW_ORIGIN)
    await put(7, {}, 'x.vcf', team.id)
    race = (d) => write(d, team.id, 8, 'y.vcf')
    await store.deleteCollection(team.id, GW_ORIGIN)
    assert.deepEqual(kept().sort(), [fn(7, 'team/x.vcf'), fn(8, 'team/y.vcf')])

    // a failed condition of the caller's own fails at once, also on hold
    const precondition = (err: unknown) => err instanceof GroupwareError && err.code === 'GW_PRECONDITION'
    await assert.rejects(put(9, { ifScheduleTagMatch: 'nope' as ScheduleTag }), precondition)
    await assert.rejects(put(9, { precondition: { type: 'absent' } }, 'm.vcf'), precondition)
    await put(10, {}, 'n.vcf', other.id)
    await assert.rejects(
      store.move(other.id, 'n.vcf', book.id, 'm.vcf', {
        precondition: { type: 'match', etag: 'nope' as Etag },
        overwrite: true,
        origin: GW_ORIGIN,
      }),
      precondition,
    )
    const inbox = (await store.collectionByName('calendar', 'inbox')) as Collection
    await assert.rejects(
      store.deleteCollection(inbox.id, GW_ORIGIN),
      (err: unknown) => err instanceof GroupwareError && err.code === 'GW_FORBIDDEN',
    )
    // a write that loses every swap gives up after ten retries, asking to be tried again, and records nothing
    rec.objects.length = 0
    rec.removals.length = 0
    let attempts = 0
    let next = 100
    storm = true
    const busy = (err: unknown) => err instanceof GroupwareError && err.code === 'GW_BUSY' && err.temporary
    race = async (d) => {
      attempts++
      await write(d, book.id, next++)
    }
    await assert.rejects(put(99), busy)
    assert.equal(attempts, 11)
    const crowded = await store.createCollection({ kind: 'addressbook', name: 'crowded', displayName: 'C' }, GW_ORIGIN)
    attempts = 0
    race = async (d) => {
      attempts++
      await write(d, crowded.id, next++, `z${next}.vcf`)
    }
    await assert.rejects(store.deleteCollection(crowded.id, GW_ORIGIN), busy)
    assert.equal(attempts, 11)
    assert.deepEqual(rec.removals, [])
    storm = false
    race = null
    await store.close()
    await gw.close()
  })
})
