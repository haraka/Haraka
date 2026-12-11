import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import {
  type Collection,
  type CollectionId,
  etagOf,
  type GroupwareBeacon,
  GroupwareError,
  type GroupwareOrigin,
  type GroupwareStore,
  type ObjectId,
  type ParsedObject,
  type PutOptions,
  type ScheduleTag,
  UidConflictError,
} from 'haraka-suite/groupware'
import {
  createGroupwareService,
  createInProcessNotifier,
  type GroupwareDriver,
  type GroupwareServiceOptions,
  type StoreGroupwareService,
} from 'haraka-suite/store'
import { card, event, parseFixture, WINDOW } from './groupware-fixture.ts'
import { ALICE, collect } from './kit.ts'

/** What a driver under test hands the groupware kit: one fresh, empty store per call. */
export interface GroupwareHarness {
  readonly name: string
  /** False for the in-memory driver: the restart section is skipped. */
  readonly durable: boolean
  open(opts?: { readonly pageSize?: number }): Promise<GroupwareInstance>
}

export interface GroupwareInstance {
  readonly driver: GroupwareDriver
  /** Creates the account where the driver needs one first (store-sqlite: the mail account file). */
  readonly ensureAccount?: (account: AccountId) => Promise<void>
  /** Close everything and open the same data again. */
  restart(): Promise<GroupwareDriver>
  destroy(): Promise<void>
}

export const GW_ORIGIN: GroupwareOrigin = { via: 'admin', session: null, principal: null }

const code = (c: string) => (err: unknown) => err instanceof GroupwareError && err.code === c

export function groupwareService(
  inst: GroupwareInstance,
  extra: Partial<GroupwareServiceOptions> = {},
): StoreGroupwareService {
  return createGroupwareService({
    driver: inst.driver,
    notifier: createInProcessNotifier(),
    parse: parseFixture,
    ...(inst.ensureAccount ? { ensureAccount: inst.ensureAccount } : {}),
    ...extra,
  })
}

const put = (o: Partial<PutOptions> = {}): PutOptions => ({
  precondition: { type: 'none' },
  contentType: 'text/calendar; charset=utf-8',
  origin: GW_ORIGIN,
  ...o,
})
const vcard = (o: Partial<PutOptions> = {}) => put({ contentType: 'text/vcard; charset=utf-8', ...o })

interface Ctx {
  inst: GroupwareInstance
  svc: StoreGroupwareService
  store: GroupwareStore
  calendar: Collection
  book: Collection
  inbox: Collection
}

async function fresh(h: GroupwareHarness, extra: Partial<GroupwareServiceOptions> = {}, pageSize?: number) {
  const inst = await h.open(pageSize ? { pageSize } : {})
  const svc = groupwareService(inst, extra)
  const store = await svc.open(ALICE)
  const calendar = (await store.collectionByName('calendar', 'default')) as Collection
  const book = (await store.collectionByName('addressbook', 'default')) as Collection
  const inbox = (await store.collectionByName('calendar', 'inbox')) as Collection
  return { inst, svc, store, calendar, book, inbox } satisfies Ctx
}

async function done(c: Ctx) {
  await c.store.close()
  await c.svc.close()
  await c.inst.destroy()
}

async function putEvent(c: Ctx, collection: CollectionId, name: string, spec: Parameters<typeof event>[0], o = {}) {
  const e = event(spec)
  return c.store.put(collection, name, e.bytes, e.parsed, put(o))
}

async function putCard(c: Ctx, collection: CollectionId, name: string, spec: Parameters<typeof card>[0], o = {}) {
  const v = card(spec, name)
  return c.store.put(collection, name, v.bytes, v.parsed, vcard(o))
}

/** The groupware store contract (09 §4), scenario by scenario, through `GroupwareStore`. */
export function groupwareTests(h: GroupwareHarness): void {
  describe(`${h.name} groupware: accounts and collections`, () => {
    let c: Ctx
    before(async () => {
      c = await fresh(h, { limits: { maxCollections: 6 }, defaults: { timeZone: 'Europe/Paris' as never } })
    })
    after(() => done(c))

    it('the first open creates the default calendar, address book and inbox once', async () => {
      assert.equal(c.calendar.role, 'default')
      assert.equal(c.calendar.displayName, 'Calendar')
      assert.equal(c.calendar.timeZone, 'Europe/Paris')
      assert.deepEqual(c.calendar.components, ['VEVENT', 'VTODO'])
      assert.equal(c.calendar.includeInAvailability, 'all')
      assert.equal(c.book.role, 'default')
      assert.equal(c.book.displayName, 'Contacts')
      assert.deepEqual(c.book.components, [])
      assert.equal(c.book.includeInAvailability, 'none')
      assert.equal(c.inbox.role, 'inbox')
      assert.deepEqual(c.inbox.components, ['VEVENT', 'VTODO', 'VJOURNAL', 'VFREEBUSY'])
      assert.equal(await c.store.token(), 1n)
      assert.ok([c.calendar, c.book, c.inbox].every((x) => x.syncToken === 1n && x.createdToken === 1n))
      assert.ok(c.calendar.isSubscribed && c.calendar.isVisible)
      const again = await c.svc.open(ALICE)
      assert.equal(await again.token(), 1n)
      assert.deepEqual(
        (await again.collections('calendar')).map((x) => x.name),
        ['default', 'inbox'],
      )
      await assert.rejects(c.store.collection('nope' as CollectionId), code('GW_NO_COLLECTION'))
      assert.equal(await c.store.collectionByName('addressbook', 'nope'), null)
    })

    it('creates collections, refuses taken, reserved and invalid names, and stops at the limit', async () => {
      const work = await c.store.createCollection(
        {
          kind: 'calendar',
          name: 'work',
          displayName: 'Work',
          color: '#ff0000',
          sortOrder: 3,
          components: ['VTODO'],
          deadProperties: { '{urn:x}a': '<a xmlns="urn:x">1</a>' },
        },
        GW_ORIGIN,
      )
      assert.equal(work.syncToken, 2n)
      assert.equal(work.createdToken, 2n)
      assert.equal(work.role, null)
      assert.deepEqual(work.components, ['VTODO'])
      assert.deepEqual(work.deadProperties, { '{urn:x}a': '<a xmlns="urn:x">1</a>' })
      assert.equal(work.displayName, 'Work')
      const named = await c.store.createCollection({ kind: 'addressbook', name: 'work' }, GW_ORIGIN)
      assert.equal(named.displayName, 'work')
      await assert.rejects(c.store.createCollection({ kind: 'calendar', name: 'work' }, GW_ORIGIN), code('GW_EXISTS'))
      await assert.rejects(c.store.createCollection({ kind: 'calendar', name: 'inbox' }, GW_ORIGIN), code('GW_EXISTS'))
      await assert.rejects(
        c.store.createCollection({ kind: 'calendar', name: 'outbox' }, GW_ORIGIN),
        code('GW_FORBIDDEN'),
      )
      for (const name of ['', '.', '..', 'a/b', 'a\u0000', 'x'.repeat(256)])
        await assert.rejects(c.store.createCollection({ kind: 'calendar', name }, GW_ORIGIN), code('GW_FORBIDDEN'))
      await assert.rejects(
        c.store.createCollection({ kind: 'calendar', name: 'c1', components: [] }, GW_ORIGIN),
        code('GW_UNSUPPORTED'),
      )
      await assert.rejects(
        c.store.createCollection({ kind: 'calendar', name: 'c1', components: ['VCARD' as never] }, GW_ORIGIN),
        code('GW_UNSUPPORTED'),
      )
      await assert.rejects(
        c.store.createCollection({ kind: 'calendar', name: 'c1', sortOrder: -1 }, GW_ORIGIN),
        code('GW_INVALID_DATA'),
      )
      await assert.rejects(
        c.store.createCollection({ kind: 'calendar', name: 'c1', includeInAvailability: 'x' as never }, GW_ORIGIN),
        code('GW_INVALID_DATA'),
      )
      assert.equal(await c.store.token(), 3n, 'refused creations take no token')
      await c.store.createCollection({ kind: 'calendar', name: 'sixth' }, GW_ORIGIN)
      await assert.rejects(c.store.createCollection({ kind: 'calendar', name: 'c7' }, GW_ORIGIN), code('GW_LIMIT'))
      assert.deepEqual(
        (await c.store.collections('calendar')).map((x) => x.name),
        ['default', 'inbox', 'sixth', 'work'],
        'sort order, then name',
      )
    })

    it('updates collections: properties, dead properties, the default role; a no-op writes nothing', async () => {
      const work = (await c.store.collectionByName('calendar', 'work')) as Collection
      const token = await c.store.token()
      assert.deepEqual(await c.store.updateCollection(work.id, { displayName: 'Work' }, GW_ORIGIN), work)
      assert.equal(await c.store.token(), token)
      const updated = await c.store.updateCollection(
        work.id,
        {
          displayName: 'Job',
          description: 'd',
          color: null,
          sortOrder: 0,
          isSubscribed: false,
          isVisible: false,
          timeZone: 'UTC' as never,
          components: ['VEVENT', 'VEVENT', 'VTODO'],
          includeInAvailability: 'attending',
          defaultAlertsWithTime: { a: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT5M' } } },
          defaultAlertsWithoutTime: null,
          deadProperties: { '{urn:x}a': null, '{urn:x}b': '<b xmlns="urn:x"/>' },
        } as never,
        GW_ORIGIN,
      )
      assert.equal(updated.syncToken, token + 1n)
      assert.equal(updated.createdToken, work.createdToken)
      assert.equal(updated.displayName, 'Job')
      assert.equal(updated.description, 'd')
      assert.equal(updated.color, null)
      assert.equal(updated.isSubscribed, false)
      assert.equal(updated.isVisible, false)
      assert.equal(updated.timeZone, 'UTC')
      assert.deepEqual(updated.components, ['VEVENT', 'VTODO'])
      assert.equal(updated.includeInAvailability, 'attending')
      assert.ok(updated.defaultAlertsWithTime?.a)
      assert.deepEqual(updated.deadProperties, { '{urn:x}b': '<b xmlns="urn:x"/>' })
      assert.deepEqual(await c.store.collection(work.id), updated)
      const book = (await c.store.collectionByName('addressbook', 'work')) as Collection
      assert.deepEqual((await c.store.updateCollection(book.id, { components: ['VEVENT'] }, GW_ORIGIN)).components, [])
      await assert.rejects(c.store.updateCollection(work.id, { sortOrder: 1.5 }, GW_ORIGIN), code('GW_INVALID_DATA'))
      await assert.rejects(c.store.updateCollection(work.id, { components: [] }, GW_ORIGIN), code('GW_UNSUPPORTED'))
      await assert.rejects(c.store.updateCollection(c.inbox.id, { role: 'default' }, GW_ORIGIN), code('GW_FORBIDDEN'))
      await assert.rejects(
        c.store.updateCollection('nope' as CollectionId, { displayName: 'x' }, GW_ORIGIN),
        code('GW_NO_COLLECTION'),
      )
      const moved = await c.store.updateCollection(work.id, { role: 'default' }, GW_ORIGIN)
      assert.equal(moved.role, 'default')
      const old = await c.store.collection(c.calendar.id)
      assert.equal(old.role, null)
      assert.equal(old.syncToken, moved.syncToken)
    })

    it('deletes collections; never the inbox or the last calendar; a deleted default passes to the next', async () => {
      await assert.rejects(c.store.deleteCollection(c.inbox.id, GW_ORIGIN), code('GW_FORBIDDEN'))
      const work = (await c.store.collectionByName('calendar', 'work')) as Collection
      const token = await c.store.deleteCollection(work.id, GW_ORIGIN)
      assert.equal(token, await c.store.token())
      await assert.rejects(c.store.collection(work.id), code('GW_NO_COLLECTION'))
      assert.equal((await c.store.collection(c.calendar.id)).role, 'default', 'the heir by sort order and name')
      for (const x of await c.store.collections('calendar'))
        if (x.id !== c.calendar.id && x.role !== 'inbox') await c.store.deleteCollection(x.id, GW_ORIGIN)
      await assert.rejects(c.store.deleteCollection(c.calendar.id, GW_ORIGIN), code('GW_FORBIDDEN'))
      for (const x of await c.store.collections('addressbook')) await c.store.deleteCollection(x.id, GW_ORIGIN)
      assert.deepEqual(await c.store.collections('addressbook'), [])
      const reopened = await c.svc.open(ALICE)
      assert.deepEqual(await reopened.collections('addressbook'), [], 'deleted defaults are not re-created')
    })
  })

  describe(`${h.name} groupware: objects`, () => {
    let c: Ctx
    before(async () => {
      c = await fresh(h, { limits: { maxResourceSize: 4096, maxObjectsPerCollection: 4 } }, 2)
    })
    after(() => done(c))

    it('stores bytes exactly and answers with the ETag, the token and what was asked', async () => {
      const e = event({ uid: 'u1', summary: 'Lunch' })
      const bytes = new Uint8Array([...e.bytes, 0, 0xff, 0xfe, 13, 10])
      const r = await c.store.put(c.calendar.id, 'lunch.ics', bytes, e.parsed, put())
      assert.equal(r.created, true)
      assert.equal(r.etag, etagOf(bytes))
      assert.equal(r.token, 2n)
      assert.equal(r.scheduleTag, null)
      bytes[0] = 0
      const [meta] = await collect(c.store.get(c.calendar.id, ['lunch.ics'], {}))
      assert.equal(meta?.id, r.id)
      assert.equal(meta?.size, bytes.length)
      assert.equal(meta?.modseq, 2n)
      assert.equal(meta?.createdToken, 2n)
      assert.equal(meta?.contentType, 'text/calendar; charset=utf-8')
      assert.equal(meta?.data, undefined)
      assert.equal(meta?.parsed, undefined)
      const [full] = await collect(c.store.get(c.calendar.id, ['lunch.ics'], { data: true, parsed: true }))
      assert.deepEqual(full?.data, new Uint8Array([...e.bytes, 0, 0xff, 0xfe, 13, 10]))
      assert.deepEqual(full?.parsed, e.parsed)
      assert.equal(etagOf(full?.data as Uint8Array), r.etag)
      ;(full?.data as Uint8Array)[1] = 0
      const [again] = await collect(c.store.get(c.calendar.id, ['lunch.ics'], { data: true }))
      assert.equal(etagOf(again?.data as Uint8Array), r.etag, 'a read copy cannot change the stored bytes')
      assert.equal((await c.store.collection(c.calendar.id)).syncToken, 2n)
    })

    it('replaces under If-Match and refuses every failed precondition with 412', async () => {
      const first = (await collect(c.store.get(c.calendar.id, ['lunch.ics'], {})))[0]
      const e = event({ uid: 'u1', summary: 'Lunch, later' })
      await assert.rejects(
        c.store.put(c.calendar.id, 'lunch.ics', e.bytes, e.parsed, put({ precondition: { type: 'absent' } })),
        code('GW_PRECONDITION'),
      )
      await assert.rejects(
        c.store.put(
          c.calendar.id,
          'lunch.ics',
          e.bytes,
          e.parsed,
          put({ precondition: { type: 'match', etag: 'nope' as never } }),
        ),
        code('GW_PRECONDITION'),
      )
      for (const precondition of [{ type: 'exists' }, { type: 'match', etag: first?.etag }] as const)
        await assert.rejects(
          c.store.put(c.calendar.id, 'other.ics', e.bytes, e.parsed, put({ precondition } as never)),
          code('GW_PRECONDITION'),
        )
      const r = await c.store.put(
        c.calendar.id,
        'lunch.ics',
        e.bytes,
        e.parsed,
        put({ precondition: { type: 'match', etag: first?.etag as never } }),
      )
      assert.equal(r.created, false)
      assert.equal(r.id, first?.id)
      assert.equal(r.token, 3n)
      const [now] = await collect(c.store.get(c.calendar.id, ['lunch.ics'], {}))
      assert.equal(now?.createdToken, 2n)
      assert.equal(now?.modseq, 3n)
      const ok = await c.store.put(
        c.calendar.id,
        'lunch.ics',
        e.bytes,
        e.parsed,
        put({ precondition: { type: 'exists' } }),
      )
      assert.equal(ok.etag, r.etag)
      assert.equal(await c.store.token(), 4n)
    })

    it('keeps a Schedule-Tag on scheduling objects unless told, and checks If-Schedule-Tag-Match', async () => {
      const invite = event({ uid: 'meet', organizer: 'Boss@example.com', attendees: ['alice@example.com'] })
      const a = await c.store.put(c.calendar.id, 'meet.ics', invite.bytes, invite.parsed, put())
      assert.ok(a.scheduleTag)
      const b = await c.store.put(c.calendar.id, 'meet.ics', invite.bytes, invite.parsed, put())
      assert.equal(b.scheduleTag, a.scheduleTag)
      await assert.rejects(
        c.store.put(c.calendar.id, 'meet.ics', invite.bytes, invite.parsed, put({ ifScheduleTagMatch: 'x' as never })),
        code('GW_PRECONDITION'),
      )
      const d = await c.store.put(
        c.calendar.id,
        'meet.ics',
        invite.bytes,
        invite.parsed,
        put({ ifScheduleTagMatch: a.scheduleTag as ScheduleTag, scheduleTag: 'new-tag' as ScheduleTag }),
      )
      assert.equal(d.scheduleTag, 'new-tag')
      const [m] = await collect(c.store.get(c.calendar.id, ['meet.ics'], {}))
      assert.equal(m?.scheduleTag, 'new-tag')
      const cleared = await c.store.put(
        c.calendar.id,
        'meet.ics',
        invite.bytes,
        invite.parsed,
        put({ scheduleTag: null }),
      )
      assert.equal(cleared.scheduleTag, null)
      assert.notEqual(
        (await c.store.put(c.calendar.id, 'meet.ics', invite.bytes, invite.parsed, put())).scheduleTag,
        null,
        'a scheduling object without a tag gets a new one',
      )
    })

    it('refuses the wrong kind, an unsupported component, oversize bytes, bad names and a full collection', async () => {
      const v = card({ uid: 'c1', fn: 'Bob' })
      await assert.rejects(c.store.put(c.calendar.id, 'x.ics', v.bytes, v.parsed, put()), code('GW_UNSUPPORTED'))
      const j = event({ uid: 'j', component: 'VJOURNAL' })
      await assert.rejects(c.store.put(c.calendar.id, 'j.ics', j.bytes, j.parsed, put()), code('GW_UNSUPPORTED'))
      const ok = await c.store.put(c.inbox.id, 'j.ics', j.bytes, j.parsed, put())
      assert.equal(ok.created, true, 'the inbox takes every component')
      const big = event({ uid: 'big', summary: 'x'.repeat(5000) })
      await assert.rejects(c.store.put(c.calendar.id, 'big.ics', big.bytes, big.parsed, put()), code('GW_TOO_BIG'))
      const e = event({ uid: 'n' })
      await assert.rejects(c.store.put(c.calendar.id, 'a/b', e.bytes, e.parsed, put()), code('GW_FORBIDDEN'))
      await assert.rejects(
        c.store.put('nope' as CollectionId, 'n.ics', e.bytes, e.parsed, put()),
        code('GW_NO_COLLECTION'),
      )
      await putEvent(c, c.calendar.id, 'n1.ics', { uid: 'n1' })
      await putEvent(c, c.calendar.id, 'n2.ics', { uid: 'n2' })
      await assert.rejects(putEvent(c, c.calendar.id, 'n3.ics', { uid: 'n3' }), code('GW_LIMIT'))
      await putEvent(c, c.calendar.id, 'n2.ics', { uid: 'n2', summary: 'replacing is not adding' })
    })

    it('reads by name in name order, skipping missing names, and by id in the order asked', async () => {
      const all = await collect(c.store.get(c.calendar.id, null, {}))
      assert.deepEqual(
        all.map((o) => o.name),
        ['lunch.ics', 'meet.ics', 'n1.ics', 'n2.ics'],
      )
      const some = await collect(c.store.get(c.calendar.id, ['n2.ics', 'zz.ics', 'lunch.ics', 'n2.ics'], {}))
      assert.deepEqual(
        some.map((o) => o.name),
        ['lunch.ics', 'n2.ics'],
      )
      const pages: number[] = []
      for await (const page of c.store.get(c.calendar.id, null, {})) pages.push(page.length)
      assert.deepEqual(pages, [2, 2])
      const byId = await c.store.getById([all[2]?.id, 'O-missing', all[0]?.id, all[2]?.id] as ObjectId[], {
        data: true,
      })
      assert.deepEqual(
        byId.map((o) => o.name),
        ['n1.ics', 'lunch.ics'],
      )
      assert.ok(byId[0]?.data)
      await assert.rejects(collect(c.store.get('nope' as CollectionId, null, {})), code('GW_NO_COLLECTION'))
    })

    it('deletes with preconditions: 404 for a missing name, 412 for a failed condition', async () => {
      const [n1] = await collect(c.store.get(c.calendar.id, ['n1.ics'], {}))
      await assert.rejects(c.store.delete(c.calendar.id, 'zz.ics', { type: 'none' }, GW_ORIGIN), code('GW_NO_OBJECT'))
      await assert.rejects(c.store.delete(c.calendar.id, 'zz.ics', { type: 'absent' }, GW_ORIGIN), code('GW_NO_OBJECT'))
      await assert.rejects(
        c.store.delete(c.calendar.id, 'zz.ics', { type: 'exists' }, GW_ORIGIN),
        code('GW_PRECONDITION'),
      )
      await assert.rejects(
        c.store.delete(c.calendar.id, 'n1.ics', { type: 'match', etag: 'x' as never }, GW_ORIGIN),
        code('GW_PRECONDITION'),
      )
      await assert.rejects(
        c.store.delete(c.calendar.id, 'n1.ics', { type: 'absent' }, GW_ORIGIN),
        code('GW_PRECONDITION'),
      )
      const token = await c.store.delete(c.calendar.id, 'n1.ics', { type: 'match', etag: n1?.etag as never }, GW_ORIGIN)
      assert.equal(token, await c.store.token())
      assert.equal((await c.store.collection(c.calendar.id)).syncToken, token)
      assert.deepEqual(await c.store.getById([n1?.id as ObjectId], {}), [])
      await assert.rejects(
        c.store.delete('nope' as CollectionId, 'n1.ics', { type: 'none' }, GW_ORIGIN),
        code('GW_NO_COLLECTION'),
      )
    })
  })

  describe(`${h.name} groupware: UIDs, moves and quota`, () => {
    let c: Ctx
    let work: Collection
    let friends: Collection
    let quota: number | null = null
    before(async () => {
      c = await fresh(h, { storageQuota: async () => quota })
      work = await c.store.createCollection({ kind: 'calendar', name: 'work' }, GW_ORIGIN)
      friends = await c.store.createCollection({ kind: 'addressbook', name: 'friends' }, GW_ORIGIN)
    })
    after(() => done(c))

    it('keeps calendar UIDs unique per account (inbox aside) and card UIDs per address book', async () => {
      const first = await putEvent(c, c.calendar.id, 'a.ics', { uid: 'same' })
      const err = await putEvent(c, work.id, 'b.ics', { uid: 'same' }).catch((e: unknown) => e)
      assert.ok(err instanceof UidConflictError)
      assert.equal(err.code, 'GW_UID_CONFLICT')
      assert.deepEqual(err.existing, { collection: c.calendar.id, name: 'a.ics', id: first.id })
      await assert.rejects(putEvent(c, c.calendar.id, 'c.ics', { uid: 'same' }), code('GW_UID_CONFLICT'))
      const token = await c.store.token()
      await putEvent(c, c.inbox.id, 'i1.ics', { uid: 'same' })
      await putEvent(c, c.inbox.id, 'i2.ics', { uid: 'same' })
      assert.equal(await c.store.token(), token + 2n)
      await putEvent(c, c.calendar.id, 'a.ics', { uid: 'same', summary: 'rewritten' })
      await putCard(c, c.book.id, 'x.vcf', { uid: 'card', fn: 'X' })
      await putCard(c, friends.id, 'x.vcf', { uid: 'card', fn: 'X' })
      await assert.rejects(putCard(c, c.book.id, 'y.vcf', { uid: 'card', fn: 'Y' }), code('GW_UID_CONFLICT'))
      await putCard(c, c.book.id, 'nouid.vcf', { fn: 'No UID' })
      const [nouid] = await collect(c.store.get(c.book.id, ['nouid.vcf'], { parsed: true }))
      assert.equal(nouid?.parsed?.index.uid, 'nouid.vcf')
    })

    it('moves keep the id, bytes and tag, leave a tombstone, honour Overwrite and the UID rule', async () => {
      const [a] = await collect(c.store.get(c.calendar.id, ['a.ics'], {}))
      const before = await c.store.token()
      const r = await c.store.move(c.calendar.id, 'a.ics', work.id, 'moved.ics', {
        precondition: { type: 'match', etag: a?.etag as never },
        overwrite: false,
        origin: GW_ORIGIN,
      })
      assert.equal(r.id, a?.id)
      assert.equal(r.etag, a?.etag)
      assert.equal(r.created, true)
      assert.equal(r.token, before + 1n)
      assert.deepEqual(await collect(c.store.get(c.calendar.id, ['a.ics'], {})), [])
      const [m] = await collect(c.store.get(work.id, ['moved.ics'], {}))
      assert.equal(m?.id, a?.id)
      assert.equal(m?.createdToken, a?.createdToken)
      assert.equal((await c.store.collection(c.calendar.id)).syncToken, r.token)
      assert.equal((await c.store.collection(work.id)).syncToken, r.token)
      const ch = await c.store.changesSince({ kind: 'calendar' }, before, 100)
      assert.equal(ch.status, 'ok')
      if (ch.status !== 'ok') return
      assert.deepEqual(
        ch.objects.map((o) => [o.collection, o.name, o.removed, o.id]),
        [
          [c.calendar.id, 'a.ics', true, a?.id],
          [work.id, 'moved.ics', false, a?.id],
        ],
      )
      await putEvent(c, work.id, 'other.ics', { uid: 'other' })
      const opts = { precondition: { type: 'none' }, overwrite: false, origin: GW_ORIGIN } as const
      await assert.rejects(c.store.move(work.id, 'moved.ics', work.id, 'other.ics', opts), code('GW_PRECONDITION'))
      await assert.rejects(c.store.move(work.id, 'moved.ics', work.id, 'moved.ics', opts), code('GW_FORBIDDEN'))
      await assert.rejects(c.store.move(work.id, 'moved.ics', c.book.id, 'm.vcf', opts), code('GW_FORBIDDEN'))
      await assert.rejects(c.store.move(work.id, 'zz.ics', c.calendar.id, 'zz.ics', opts), code('GW_NO_OBJECT'))
      await assert.rejects(
        c.store.move(work.id, 'zz.ics', c.calendar.id, 'zz.ics', { ...opts, precondition: { type: 'exists' } }),
        code('GW_PRECONDITION'),
      )
      await assert.rejects(c.store.move(work.id, 'moved.ics', work.id, 'a/b', opts), code('GW_FORBIDDEN'))
      const todos = await c.store.createCollection(
        { kind: 'calendar', name: 'todos', components: ['VTODO'] },
        GW_ORIGIN,
      )
      await assert.rejects(c.store.move(work.id, 'moved.ics', todos.id, 'm.ics', opts), code('GW_UNSUPPORTED'))
      const storage = await usage(c)
      const over = await c.store.move(work.id, 'moved.ics', work.id, 'other.ics', { ...opts, overwrite: true })
      assert.equal(over.created, false)
      assert.ok((await usage(c)) < storage, 'the overwritten target no longer counts')
      await putEvent(c, c.calendar.id, 'dup.ics', { uid: 'dup' })
      await putEvent(c, c.inbox.id, 'dup.ics', { uid: 'dup' })
      await assert.rejects(c.store.move(c.inbox.id, 'dup.ics', work.id, 'dup.ics', opts), code('GW_UID_CONFLICT'))
      await c.store.move(c.inbox.id, 'dup.ics', c.calendar.id, 'dup.ics', { ...opts, overwrite: true })
      assert.deepEqual(
        (await collect(c.store.get(c.calendar.id, ['dup.ics'], { parsed: true }))).map((o) => o.parsed?.index.uid),
        ['dup'],
        'replacing the clashing target itself is no conflict',
      )
    })

    it('counts bytes toward the quota: over it a growing write fails, a shrinking one passes', async () => {
      const used = await usage(c)
      quota = used + 10
      await assert.rejects(putEvent(c, c.calendar.id, 'q.ics', { uid: 'q' }), code('GW_OVER_QUOTA'))
      const tokenBefore = await c.store.token()
      quota = 0
      await putEvent(c, work.id, 'other.ics', { uid: 'same' })
      assert.equal(await c.store.token(), tokenBefore + 1n)
      await c.store.delete(work.id, 'other.ics', { type: 'none' }, GW_ORIGIN)
      const after = await c.store.createCollection({ kind: 'calendar', name: 'empty' }, GW_ORIGIN)
      assert.ok(after)
      quota = null
      assert.deepEqual((await c.svc.verify(ALICE)).problems, [])
    })
  })

  describe(`${h.name} groupware: queries`, () => {
    let c: Ctx
    let other: Collection
    const at = (d: number, h = 10) => Date.UTC(2026, 2, d, h)
    before(async () => {
      c = await fresh(h, {}, 2)
      other = await c.store.createCollection({ kind: 'calendar', name: 'other' }, GW_ORIGIN)
      await putEvent(c, c.calendar.id, 'e1.ics', {
        uid: 'e1',
        summary: 'Team Lunch',
        start: at(2),
        alarms: [at(2, 9)],
        organizer: 'boss@example.com',
        attendees: ['Alice@Example.com'],
      })
      await putEvent(c, c.calendar.id, 'e2.ics', { uid: 'e2', summary: 'Dentist', start: at(5), floating: true })
      await putEvent(c, other.id, 'e3.ics', { uid: 'e3', summary: 'Weekly', start: at(9), rrule: 'FREQ=WEEKLY' })
      await putEvent(c, other.id, 't1.ics', { uid: 't1', component: 'VTODO', start: null, summary: 'Taxes' })
      await putEvent(c, c.calendar.id, 'far.ics', { uid: 'far', start: Date.UTC(2031, 0, 1) })
      await putEvent(c, c.inbox.id, 'inv.ics', { uid: 'inv', summary: 'lunch invite', start: at(2) })
      await putCard(c, c.book.id, 'bob.vcf', { uid: 'bob', fn: 'Bob Builder', emails: ['Bob@Example.com'] })
      await putCard(c, c.book.id, 'eve.vcf', { uid: 'eve', fn: 'Eve' })
    })
    after(() => done(c))

    const q = async (query: Parameters<GroupwareStore['query']>[0], fields = {}) =>
      (await collect(c.store.query(query, fields))).map((x) => `${x.name}${x.exact ? '' : '?'}`).sort()

    it('filters by UID, component, text and e-mail across every collection of the kind but the inbox', async () => {
      assert.deepEqual(await q({ kind: 'calendar', collections: null, uid: 'e1' }), ['e1.ics'])
      assert.deepEqual(await q({ kind: 'calendar', collections: null, uid: 'inv' }), [])
      assert.deepEqual(await q({ kind: 'calendar', collections: [c.inbox.id], uid: 'inv' }), ['inv.ics'])
      assert.deepEqual(await q({ kind: 'calendar', collections: null, component: 'VTODO' }), ['t1.ics'])
      assert.deepEqual(await q({ kind: 'calendar', collections: null, text: ['LUNCH', 'team'] }), ['e1.ics'])
      assert.deepEqual(await q({ kind: 'calendar', collections: null, email: 'ALICE@example.com' }), ['e1.ics'])
      assert.deepEqual(await q({ kind: 'calendar', collections: null, email: 'boss@example.com' }), ['e1.ics'])
      assert.deepEqual(await q({ kind: 'addressbook', collections: null, email: 'bob@example.com' }), ['bob.vcf'])
      assert.deepEqual(await q({ kind: 'addressbook', collections: [c.book.id], text: ['builder'] }), ['bob.vcf'])
      assert.deepEqual(await q({ kind: 'addressbook', collections: null }), ['bob.vcf', 'eve.vcf'])
      assert.deepEqual(await q({ kind: 'addressbook', collections: null, component: 'VEVENT' }), [])
      assert.deepEqual(await q({ kind: 'calendar', collections: [other.id] }), ['e3.ics', 't1.ics'])
      await assert.rejects(
        collect(c.store.query({ kind: 'calendar', collections: [c.book.id] }, {})),
        code('GW_NO_COLLECTION'),
      )
      await assert.rejects(
        collect(c.store.query({ kind: 'calendar', collections: ['nope' as CollectionId] }, {})),
        code('GW_NO_COLLECTION'),
      )
      const [hit] = await collect(
        c.store.query({ kind: 'calendar', collections: null, uid: 'e1' }, { data: true, parsed: true }),
      )
      assert.ok(hit?.data && hit.parsed && hit.exact)
    })

    it('answers time ranges exactly inside the window and as candidates where it cannot', async () => {
      assert.deepEqual(await q({ kind: 'calendar', collections: null, timeRange: { start: at(2), end: at(3) } }), [
        'e1.ics',
        't1.ics?',
      ])
      assert.deepEqual(
        await q({ kind: 'calendar', collections: null, timeRange: { start: at(5, 0), end: at(5, 1) } }),
        ['e2.ics?', 't1.ics?'],
        'floating: widened by 14 h and re-checked',
      )
      assert.deepEqual(
        await q({ kind: 'calendar', collections: null, timeRange: { start: at(20), end: at(21) } }),
        ['t1.ics?'],
        'inside the window, nothing but the dateless VTODO',
      )
      assert.deepEqual(
        await q({ kind: 'calendar', collections: null, timeRange: { start: Date.UTC(2030, 5, 1), end: null } }),
        ['e3.ics?', 'far.ics?', 't1.ics?'],
        'beyond the window: the open-ended rule and the far event are candidates',
      )
      assert.deepEqual(
        await q({
          kind: 'calendar',
          collections: null,
          timeRange: { start: Date.UTC(2032, 0, 1), end: Date.UTC(2033, 0, 1) },
        }),
        ['e3.ics?', 't1.ics?'],
      )
      assert.deepEqual(
        await q({ kind: 'calendar', collections: null, timeRange: { start: null, end: at(2, 10) } }),
        ['t1.ics?'],
        'end is exclusive',
      )
      assert.deepEqual(
        await q({ kind: 'calendar', collections: null, timeRange: { start: at(2, 10), end: at(2, 10) + 1 } }),
        ['e1.ics', 't1.ics?'],
      )
      assert.deepEqual(
        await q({ kind: 'calendar', collections: null, component: 'VEVENT', timeRange: { start: at(9), end: at(10) } }),
        ['e3.ics'],
      )
    })

    it('finds alarms triggering in a range', async () => {
      assert.deepEqual(await q({ kind: 'calendar', collections: null, alarms: { start: at(2, 8), end: at(2, 10) } }), [
        'e1.ics',
      ])
      assert.deepEqual(await q({ kind: 'calendar', collections: null, alarms: { start: at(3), end: at(4) } }), [])
      assert.equal(
        (await q({ kind: 'calendar', collections: null, alarms: { start: WINDOW.end, end: WINDOW.end + 1 } })).length,
        5,
        'outside the window every object is a candidate',
      )
    })
  })

  describe(`${h.name} groupware: changes`, () => {
    let c: Ctx
    before(async () => {
      c = await fresh(h)
    })
    after(() => done(c))

    it('syncs a collection from nothing, then from a token: latest state wins, tombstones last', async () => {
      const empty = await c.store.changesSince({ collection: c.calendar.id }, null, 10)
      assert.deepEqual(empty, { status: 'ok', objects: [], collections: [], token: 1n, more: false })
      await putEvent(c, c.calendar.id, 'a.ics', { uid: 'a' })
      await putEvent(c, c.calendar.id, 'b.ics', { uid: 'b' })
      await putEvent(c, c.calendar.id, 'c.ics', { uid: 'c' })
      await putCard(c, c.book.id, 'x.vcf', { uid: 'x', fn: 'X' })
      const first = await c.store.changesSince({ collection: c.calendar.id }, null, 2)
      assert.equal(first.status, 'ok')
      if (first.status !== 'ok') return
      assert.deepEqual(
        first.objects.map((o) => [o.name, o.modseq, o.removed]),
        [
          ['a.ics', 2n, false],
          ['b.ics', 3n, false],
        ],
      )
      assert.equal(first.more, true)
      assert.equal(first.token, 3n)
      const rest = await c.store.changesSince({ collection: c.calendar.id }, first.token, 2)
      assert.equal(rest.status, 'ok')
      if (rest.status !== 'ok') return
      assert.deepEqual(
        rest.objects.map((o) => o.name),
        ['c.ics'],
      )
      assert.equal(rest.token, 5n)
      assert.equal(rest.more, false)
      await putEvent(c, c.calendar.id, 'a.ics', { uid: 'a', summary: 'changed' })
      await c.store.delete(c.calendar.id, 'b.ics', { type: 'none' }, GW_ORIGIN)
      await putEvent(c, c.calendar.id, 'a.ics', { uid: 'a', summary: 'again' })
      const later = await c.store.changesSince({ collection: c.calendar.id }, rest.token, 100)
      assert.equal(later.status, 'ok')
      if (later.status !== 'ok') return
      assert.deepEqual(
        later.objects.map((o) => [o.name, o.modseq, o.createdToken, o.removed]),
        [
          ['b.ics', 7n, 3n, true],
          ['a.ics', 8n, 2n, false],
        ],
      )
      assert.equal(later.token, 8n)
      const none = await c.store.changesSince({ collection: c.calendar.id }, 8n, 100)
      assert.deepEqual(none, { status: 'ok', objects: [], collections: [], token: 8n, more: false })
    })

    it('syncs a kind with its collection changes, and pages on token boundaries', async () => {
      const snap = await c.store.changesSince({ kind: 'calendar' }, null, 100)
      assert.equal(snap.status, 'ok')
      if (snap.status !== 'ok') return
      assert.deepEqual(
        snap.collections.map((x) => [x.id, x.removed]).sort(),
        [
          [c.calendar.id, false],
          [c.inbox.id, false],
        ].sort(),
      )
      assert.deepEqual(
        snap.objects.map((o) => o.name),
        ['c.ics', 'a.ics'],
      )
      const cards = await c.store.changesSince({ kind: 'addressbook' }, 1n, 100)
      assert.equal(cards.status, 'ok')
      if (cards.status !== 'ok') return
      assert.deepEqual(
        cards.objects.map((o) => o.name),
        ['x.vcf'],
      )
      const t0 = await c.store.token()
      const work = await c.store.createCollection({ kind: 'calendar', name: 'work' }, GW_ORIGIN)
      for (const n of ['w1', 'w2', 'w3']) await putEvent(c, work.id, `${n}.ics`, { uid: n })
      const page1 = await c.store.changesSince({ kind: 'calendar' }, t0, 2)
      assert.equal(page1.status, 'ok')
      if (page1.status !== 'ok') return
      assert.deepEqual(
        page1.collections.map((x) => x.id),
        [work.id],
      )
      assert.deepEqual(
        page1.objects.map((o) => o.name),
        ['w1.ics', 'w2.ics'],
      )
      assert.equal(page1.more, true)
      assert.equal(page1.token, t0 + 3n)
      const del = await c.store.deleteCollection(work.id, GW_ORIGIN)
      const page2 = await c.store.changesSince({ kind: 'calendar' }, page1.token, 1)
      assert.equal(page2.status, 'ok')
      if (page2.status !== 'ok') return
      assert.deepEqual(
        page2.objects.map((o) => [o.name, o.removed]),
        [['w3.ics', false]],
      )
      assert.equal(page2.more, true)
      const page3 = await c.store.changesSince({ kind: 'calendar' }, page2.token, 1)
      assert.equal(page3.status, 'ok')
      if (page3.status !== 'ok') return
      assert.deepEqual(
        page3.objects.map((o) => [o.name, o.removed]).sort(),
        [
          ['w1.ics', true],
          ['w2.ics', true],
          ['w3.ics', true],
        ],
        'one commit larger than the limit comes whole',
      )
      assert.deepEqual(
        page3.collections.map((x) => [x.id, x.removed]),
        [[work.id, true]],
      )
      assert.equal(page3.token, del)
      assert.equal(page3.more, false)
    })

    it('expires tokens older than the trim, newer than the account, or older than the collection', async () => {
      const token = await c.store.token()
      assert.equal((await c.store.changesSince({ kind: 'calendar' }, token + 1n, 10)).status, 'expired')
      await c.store.createCollection({ kind: 'calendar', name: 'work' }, GW_ORIGIN)
      const recreated = (await c.store.collectionByName('calendar', 'work')) as Collection
      assert.deepEqual(await c.store.changesSince({ collection: recreated.id }, token, 10), {
        status: 'expired',
        token: token + 1n,
      })
      assert.equal(await c.svc.trimTombstones(ALICE, 5n), 6, 'the seed commit wrote three rows')
      assert.equal(await c.svc.trimTombstones(ALICE, 3n), 0)
      assert.equal((await c.store.changesSince({ kind: 'calendar' }, 3n, 10)).status, 'expired')
      assert.equal((await c.store.changesSince({ kind: 'calendar' }, 4n, 10)).status, 'ok')
      const snap = await c.store.changesSince({ collection: c.calendar.id }, null, 1)
      assert.equal(snap.status, 'ok')
      assert.ok((await c.svc.trimTombstones(ALICE, 10_000n)) > 0)
      assert.deepEqual(await c.store.changesSince({ kind: 'calendar' }, await c.store.token(), 10), {
        status: 'ok',
        objects: [],
        collections: [],
        token: await c.store.token(),
        more: false,
      })
      await assert.rejects(
        c.store.changesSince({ collection: 'nope' as CollectionId }, null, 10),
        code('GW_NO_COLLECTION'),
      )
      assert.deepEqual((await c.svc.verify(ALICE)).problems, [])
    })
  })

  describe(`${h.name} groupware: beacons, verify, accounts`, () => {
    it('beacons follow commits; watch stops on unsubscribe and on abort', async () => {
      const c = await fresh(h)
      try {
        const seen: GroupwareBeacon[] = []
        const off = c.store.watch((b) => seen.push(b))
        const ac = new AbortController()
        const aborted: GroupwareBeacon[] = []
        c.store.watch((b) => aborted.push(b), ac.signal)
        const r = await putEvent(c, c.calendar.id, 'a.ics', { uid: 'a' })
        await new Promise((res) => setImmediate(res))
        assert.deepEqual(seen, [{ account: ALICE, token: r.token, kinds: ['calendar'] }])
        ac.abort()
        await putCard(c, c.book.id, 'x.vcf', { uid: 'x', fn: 'X' })
        const book = await c.store.createCollection({ kind: 'addressbook', name: 'b' }, GW_ORIGIN)
        await c.store.updateCollection(book.id, { displayName: 'B' }, GW_ORIGIN)
        await c.store.updateCollection(book.id, { displayName: 'B' }, GW_ORIGIN)
        await c.store.move(c.calendar.id, 'a.ics', c.calendar.id, 'b.ics', {
          precondition: { type: 'none' },
          overwrite: false,
          origin: GW_ORIGIN,
        })
        await c.store.delete(c.calendar.id, 'b.ics', { type: 'none' }, GW_ORIGIN)
        await c.store.deleteCollection(book.id, GW_ORIGIN)
        await new Promise((res) => setImmediate(res))
        assert.equal(aborted.length, 1)
        assert.deepEqual(
          seen.map((b) => [b.token, b.kinds]),
          [
            [2n, ['calendar']],
            [3n, ['addressbook']],
            [4n, ['addressbook']],
            [5n, ['addressbook']],
            [6n, ['calendar']],
            [7n, ['calendar']],
            [8n, ['addressbook']],
          ],
        )
        off()
        await putEvent(c, c.calendar.id, 'z.ics', { uid: 'z' })
        await new Promise((res) => setImmediate(res))
        assert.equal(seen.length, 7)
      } finally {
        await done(c)
      }
    })

    it('verify re-derives every index; deleteAccount empties the account; accounts lists it', async () => {
      const inst = await h.open()
      let parse: typeof parseFixture = parseFixture
      const svc = groupwareService(inst, { parse: (...a) => parse(...a) })
      try {
        const store = await svc.open(ALICE)
        const cal = (await store.collectionByName('calendar', 'default')) as Collection
        const e = event({ uid: 'v1' })
        await store.put(cal.id, 'v1.ics', e.bytes, e.parsed, put())
        const report = await svc.verify(null)
        assert.equal(report.accounts, 1)
        assert.equal(report.objects, 1)
        assert.deepEqual(report.problems, [])
        parse = (kind, bytes, name, window) =>
          ({ ...parseFixture(kind, bytes, name, window), events: [{}] }) as unknown as ParsedObject
        assert.deepEqual((await svc.verify(ALICE)).problems, [
          { account: ALICE, problem: 'index: calendar default/v1.ics differs from its bytes' },
        ])
        assert.deepEqual(await collect(inst.driver.accounts()), [ALICE])
        await svc.deleteAccount(ALICE)
        const again = await svc.open(ALICE)
        const objects = await collect(
          again.get(((await again.collectionByName('calendar', 'default')) as Collection).id, null, {}),
        )
        assert.deepEqual(objects, [])
      } finally {
        await svc.close()
        await inst.destroy()
      }
    })

    it('a refused write changes nothing', async () => {
      const c = await fresh(h)
      try {
        await putEvent(c, c.calendar.id, 'a.ics', { uid: 'a' })
        const token = await c.store.token()
        const work = await c.store.createCollection({ kind: 'calendar', name: 'w' }, GW_ORIGIN)
        await assert.rejects(putEvent(c, work.id, 'b.ics', { uid: 'a' }), code('GW_UID_CONFLICT'))
        assert.equal(await c.store.token(), token + 1n)
        assert.deepEqual(await collect(c.store.get(work.id, null, {})), [])
        assert.deepEqual((await c.svc.verify(ALICE)).problems, [])
      } finally {
        await done(c)
      }
    })
  })

  if (h.durable)
    describe(`${h.name} groupware: restart`, () => {
      it('keeps objects, tokens and collections across a restart', async () => {
        const inst = await h.open()
        try {
          const svc = groupwareService(inst)
          const store = await svc.open(ALICE)
          const cal = (await store.collectionByName('calendar', 'default')) as Collection
          const e = event({ uid: 'r1', organizer: 'o@example.com' })
          const r = await store.put(cal.id, 'r1.ics', e.bytes, e.parsed, put())
          const driver = await inst.restart()
          const svc2 = createGroupwareService({
            driver,
            notifier: createInProcessNotifier(),
            ...(inst.ensureAccount ? { ensureAccount: inst.ensureAccount } : {}),
          })
          const store2 = await svc2.open(ALICE)
          assert.equal(await store2.token(), r.token)
          const [o] = await collect(store2.get(cal.id, ['r1.ics'], { data: true, parsed: true }))
          assert.deepEqual(o?.data, e.bytes)
          assert.deepEqual(o?.parsed, e.parsed)
          assert.equal(o?.scheduleTag, r.scheduleTag)
          const next = await putEvent({ store: store2 } as Ctx, cal.id, 'r2.ics', { uid: 'r2' })
          assert.equal(next.token, r.token + 1n)
        } finally {
          await inst.destroy()
        }
      })
    })
}

async function usage(c: Ctx): Promise<number> {
  let n = 0
  for (const kind of ['calendar', 'addressbook'] as const)
    for (const coll of await c.store.collections(kind))
      for (const o of await collect(c.store.get(coll.id, null, {}))) n += o.size
  return n
}
