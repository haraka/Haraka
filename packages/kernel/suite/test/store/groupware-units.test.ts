import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { type CollectionId, GroupwareError, type ObjectId, type SyncToken } from '#groupware'
import {
  createGroupwareService,
  createInProcessNotifier,
  createMemoryGroupwareDriver,
  DEFAULT_GROUPWARE_DEFAULTS,
  DEFAULT_GROUPWARE_LIMITS,
  fromChangeBeacon,
  GroupwareEngine,
  type CollectionRow,
  type GroupwareTables,
  groupwareError,
  MemoryGroupwareTables,
  matchObject,
  MAX_DEAD_PROPERTIES,
  MAX_DEAD_PROPERTY_BYTES,
  overlaps,
  type ObjectRow,
  runAsync,
  runSync,
  type Step,
  StoreError,
  tables as t,
  toChangeBeacon,
  type WriteLimits,
} from '#store'
import { card, event } from '../../../../../conformance/store/groupware-fixture.ts'
import { collect } from '../../../../../conformance/store/kit.ts'

const ALICE = 'alice' as AccountId
const LIMITS: WriteLimits = { ...DEFAULT_GROUPWARE_LIMITS, storage: null }
const PUT = { precondition: { type: 'none' }, contentType: 'text/calendar' } as const

function* failing(): Step<string> {
  try {
    yield* t.account()
    return 'no throw'
  } catch (err) {
    return (err as Error).message
  }
}

const boom = {
  account() {
    throw new Error('boom')
  },
} as unknown as GroupwareTables

/** An engine and memory tables, each step run atomically, as the memory driver does. */
function local(tables = new MemoryGroupwareTables()) {
  const engine = new GroupwareEngine({
    newId: (
      (n = 0) =>
      (kind: string) =>
        `${kind[0]}${String(++n).padStart(6, '0')}`
    )(),
  })
  const run = <T>(step: Step<T>) => tables.atomic(() => runSync(step, tables))
  run(engine.seed(DEFAULT_GROUPWARE_DEFAULTS))
  const calendar = (run(engine.collectionByName('calendar', 'default')) as { id: CollectionId }).id
  return { tables, engine, run, calendar }
}

describe('groupware steps', () => {
  it('a table call that throws throws inside the step, sync and async', async () => {
    assert.equal(runSync(failing(), boom), 'boom')
    assert.equal(await runAsync(failing(), boom as never), 'boom')
  })

  it('a table call that returns resumes the async step with its value', async () => {
    const { tables, engine, run } = local()
    assert.equal(await runAsync(engine.token(), tables as never), run(engine.token()))
  })

  it('storage failures become GroupwareErrors; others pass', () => {
    const corrupt = groupwareError(new StoreError('STORE_CORRUPT', 'bad')) as GroupwareError
    assert.equal(corrupt.code, 'GW_CORRUPT')
    const away = groupwareError(new StoreError('STORE_UNAVAILABLE', 'away', { temporary: true })) as GroupwareError
    assert.equal(away.code, 'GW_UNAVAILABLE')
    assert.equal(away.temporary, true)
    const other = new Error('x')
    assert.equal(groupwareError(other), other)
  })

  it('beacons map onto ChangeBeacons and back; a resync beacon names both kinds at token 0', () => {
    const b = toChangeBeacon({ account: ALICE, token: 7n, kinds: ['addressbook'] })
    assert.equal(b.account, 'gw:alice')
    assert.deepEqual(fromChangeBeacon(ALICE, b), { account: ALICE, token: 7n, kinds: ['addressbook'] })
    assert.deepEqual(fromChangeBeacon(ALICE, { account: b.account, mailbox: null, modseq: 0n, types: [] }), {
      account: ALICE,
      token: 0n,
      kinds: ['calendar', 'addressbook'],
    })
    assert.deepEqual(fromChangeBeacon(ALICE, { ...b, mailbox: null }).kinds, [])
  })
})

describe('groupware engine past one chunk', () => {
  it('deletes, syncs and verifies a collection larger than a table read', () => {
    const { run, engine, calendar } = local()
    for (let i = 0; i < 600; i++) {
      const e = event({ uid: `u${i}` })
      run(engine.put(calendar, `e${String(i).padStart(4, '0')}.ics`, e.bytes, e.parsed, PUT, LIMITS))
    }
    assert.deepEqual(run(engine.verify()), [])
    const work = run(engine.createCollection({ kind: 'calendar', name: 'work' }, LIMITS))
    const before = run(engine.token())
    const token = run(engine.deleteCollection(calendar))
    assert.equal(run(engine.collection(work.id)).role, 'default')
    const page = run(engine.changesSince({ kind: 'calendar' }, before, 10))
    assert.equal(page.status, 'ok')
    if (page.status !== 'ok') return
    assert.equal(page.objects.length, 600)
    assert.equal(page.token, token)
    const whole = run(engine.changesSince({ kind: 'calendar' }, 1n, 10_000))
    assert.equal(whole.status === 'ok' && whole.objects.length, 600)
    assert.deepEqual(run(engine.verify()), [])
  })
})

describe('groupware query', () => {
  it('returns hits in id order whatever order the tables return rows in', () => {
    // SQL drivers return `objectsById` rows in storage order, which random ids make unsorted
    class Unordered extends MemoryGroupwareTables {
      override objectsById(ids: readonly ObjectId[]): ObjectRow[] {
        const rows = super.objectsById(ids)
        return [...rows.slice(1), ...rows.slice(0, 1)]
      }
    }
    const { run, engine, calendar } = local(new Unordered())
    for (const uid of ['a', 'b', 'c']) {
      const e = event({ uid })
      run(engine.put(calendar, `${uid}.ics`, e.bytes, e.parsed, PUT, LIMITS))
    }
    const page = run(engine.queryPage({ kind: 'calendar', collections: null }, {}, '', 10))
    const ids = page.items.map((h) => h.id)
    assert.equal(ids.length, 3)
    assert.deepEqual(ids, ids.toSorted())
  })
})

describe('groupware verify', () => {
  it('reports what the rows show', () => {
    const { tables, run, engine, calendar } = local()
    const e = event({ uid: 'a' })
    run(engine.put(calendar, 'a.ics', e.bytes, e.parsed, PUT, LIMITS))
    const [a] = tables.objects(calendar, ['a.ics'], '', 1) as [ObjectRow]
    const c = card({ uid: 'c', fn: 'C' })
    tables.putObject({ ...a, id: 'O-b' as ObjectId, name: 'b.ics', etag: 'bad' as never })
    tables.putObject({ ...a, id: 'O-c' as ObjectId, name: 'c.ics', uid: 'other', parsed: c.parsed, modseq: 99n })
    const coll = tables.collection(calendar) as CollectionRow
    tables.putCollection({ ...coll, id: 'C-x' as CollectionId, name: 'x', role: 'default', syncToken: 99n })
    tables.putCollection({ ...coll, id: 'C-y' as CollectionId, name: 'inbox2', role: 'inbox' })
    tables.addChange({
      token: 1n,
      kind: 'calendar',
      collection: calendar,
      object: null,
      name: null,
      createdToken: 1n,
      removed: false,
    })
    tables.addChange({
      token: 120n,
      kind: 'calendar',
      collection: calendar,
      object: null,
      name: null,
      createdToken: 1n,
      removed: false,
    })
    const problems = run(engine.verify()).map((p) => p.split(':')[0])
    assert.deepEqual(
      new Set(problems),
      new Set([
        'collection-token',
        'object-token',
        'etag',
        'kind',
        'uid-column',
        'uid-conflict',
        'storage',
        'roles',
        'changelog-order',
        'changelog-above-account',
      ]),
    )
  })
})

describe('memory groupware driver', () => {
  it('pages accounts, opens without seeding, and keeps an unseeded account empty', async () => {
    const driver = createMemoryGroupwareDriver({ pageSize: 1 })
    await driver.open(ALICE, DEFAULT_GROUPWARE_DEFAULTS)
    const bob = await driver.open('bob' as AccountId, null)
    assert.deepEqual(await bob.collections('calendar'), [])
    assert.deepEqual(await collect(driver.accounts()), ['alice', 'bob'])
    const ac = new AbortController()
    ac.abort()
    await assert.rejects(driver.open(ALICE, null, ac.signal))
    await assert.rejects(bob.token(ac.signal))
  })

  it('the service opens without ensureAccount, quota or parse, and verifies every account', async () => {
    const svc = createGroupwareService({ driver: createMemoryGroupwareDriver(), notifier: createInProcessNotifier() })
    const store = await svc.open(ALICE)
    const cal = (await store.collectionByName('calendar', 'default')) as { id: CollectionId }
    const e = event({ uid: 'x' })
    await store.put(cal.id, 'x.ics', e.bytes, e.parsed, {
      ...PUT,
      origin: { via: 'jmap', session: null, principal: null },
    })
    assert.deepEqual(await svc.verify(null), { accounts: 1, objects: 1, problems: [] })
    assert.equal(await svc.trimTombstones(ALICE, 0n as SyncToken), 0)
    await svc.close()
  })

  it('a committed write resolves though its beacon fails to publish, and reports the failure', async () => {
    const failures: [AccountId, string][] = []
    const svc = createGroupwareService({
      driver: createMemoryGroupwareDriver(),
      notifier: {
        ...createInProcessNotifier(),
        publish: async () => {
          throw new Error('bus down')
        },
      },
      onPublishError: (account, err) => failures.push([account, (err as Error).message]),
    })
    const store = await svc.open(ALICE)
    const cal = (await store.collectionByName('calendar', 'default')) as { id: CollectionId }
    const e = event({ uid: 'x' })
    const r = await store.put(cal.id, 'x.ics', e.bytes, e.parsed, {
      ...PUT,
      origin: { via: 'jmap', session: null, principal: null },
    })
    assert.equal(r.created, true)
    assert.deepEqual(failures, [[ALICE, 'bus down']])
    await svc.close()
  })

  it('the service ensures the mail account before it opens the groupware one', async () => {
    const ensured: AccountId[] = []
    const svc = createGroupwareService({
      driver: createMemoryGroupwareDriver(),
      notifier: createInProcessNotifier(),
      ensureAccount: async (account) => void ensured.push(account),
    })
    await svc.open(ALICE)
    assert.deepEqual(ensured, [ALICE])
    await svc.close()
  })
})

describe('memory groupware tables', () => {
  it('undo every kind of write when the unit throws; a nested unit joins the outer one', () => {
    const { tables, run, engine, calendar } = local()
    const e = event({ uid: 'a' })
    run(engine.put(calendar, 'a.ics', e.bytes, e.parsed, PUT, LIMITS))
    const snapshot = () =>
      JSON.stringify(
        [
          tables.account(),
          tables.collections('calendar').toSorted((x, y) => (x.id < y.id ? -1 : 1)),
          tables.objects(calendar, null, '', 100),
          tables.changes(0n, 100n, null, 100),
        ],
        (_k, v) => (typeof v === 'bigint' ? `${v}` : v instanceof Uint8Array ? [...v] : v),
      )
    const before = snapshot()
    const [a] = tables.objects(calendar, ['a.ics'], '', 1) as [ObjectRow]
    assert.throws(() =>
      tables.atomic(() =>
        tables.atomic(() => {
          tables.setAccount({ ...tables.account(), token: 50n })
          tables.putObject({ ...a, id: 'O-new' as ObjectId })
          tables.removeObject(calendar, 'missing.ics')
          tables.addChange({
            token: 50n,
            kind: 'calendar',
            collection: calendar,
            object: null,
            name: null,
            createdToken: 1n,
            removed: false,
          })
          tables.trimChanges(10n)
          tables.removeCollection(calendar)
          throw new Error('undo')
        }),
      ),
    )
    assert.equal(snapshot(), before)
    assert.deepEqual(tables.objectsById(['O-new' as ObjectId]), [])
    assert.deepEqual(tables.objects('nope' as CollectionId, null, '', 10), [])
    assert.equal(tables.objectCount('nope' as CollectionId), 0)
  })

  it('zero-length spans match when they start inside the range', () => {
    assert.equal(overlaps({ start: 5, end: 5 }, 5, 6), true)
    assert.equal(overlaps({ start: 5, end: 5 }, 4, 5), false)
    const e = event({ uid: 'x' })
    const row = { collection: 'c' as CollectionId, uid: 'x', parsed: e.parsed } as ObjectRow
    assert.equal(matchObject({ kind: 'calendar', collections: [] }, row, new Set()), null)
  })

  it('dead properties past their count or size are GW_LIMIT, on create and on update', () => {
    const { run, engine, calendar } = local()
    const limit = (err: unknown) => err instanceof GroupwareError && err.code === 'GW_LIMIT'
    const props = (n: number, value = '<p xmlns="x:"/>') =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`{x:}p${i}`, value]))
    run(engine.updateCollection(calendar, { deadProperties: props(MAX_DEAD_PROPERTIES) }))
    assert.throws(() => run(engine.updateCollection(calendar, { deadProperties: { '{x:}one-more': '<o/>' } })), limit)
    assert.throws(
      () =>
        run(engine.updateCollection(calendar, { deadProperties: { '{x:}p0': 'x'.repeat(MAX_DEAD_PROPERTY_BYTES) } })),
      limit,
    )
    assert.throws(
      () =>
        run(
          engine.createCollection(
            { kind: 'calendar', name: 'many', deadProperties: props(MAX_DEAD_PROPERTIES + 1) },
            LIMITS,
          ),
        ),
      limit,
    )
  })

  it('a move into a full collection is GW_LIMIT; an aborted write never runs', async () => {
    const { run, engine, calendar } = local()
    const small = { ...LIMITS, maxObjectsPerCollection: 1 }
    const other = run(engine.createCollection({ kind: 'calendar', name: 'o' }, LIMITS))
    for (const [coll, uid] of [
      [calendar, 'a'],
      [other.id, 'b'],
    ] as const) {
      const e = event({ uid })
      run(engine.put(coll, `${uid}.ics`, e.bytes, e.parsed, PUT, LIMITS))
    }
    assert.throws(
      () =>
        run(
          engine.move(
            calendar,
            'a.ics',
            other.id,
            'a.ics',
            { precondition: { type: 'none' }, overwrite: false },
            small,
          ),
        ),
      (err: unknown) => err instanceof GroupwareError && err.code === 'GW_LIMIT',
    )
    const store = await createMemoryGroupwareDriver().open(ALICE, DEFAULT_GROUPWARE_DEFAULTS)
    const ac = new AbortController()
    ac.abort()
    await assert.rejects(store.deleteCollection(calendar, null, ac.signal), { name: 'AbortError' })
  })
})
