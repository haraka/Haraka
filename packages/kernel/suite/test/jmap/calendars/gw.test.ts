import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { type AccountId, createLogger } from 'haraka/core'
import { type CollectionId, GroupwareError, groupwareParser, type ObjectId, UidConflictError } from '#groupware'
import {
  createGroupwareService,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createMemoryGroupwareDriver,
  createStoreService,
  groupwareBeaconAccount,
  resyncBeacon,
} from '#store'
import { messageIndexer } from '@haraka/message-index'
import { bounded, waitFor } from '@haraka/testing'
import { JmapAccount } from '../../../src/jmap/account.ts'
import { Groupware, gwChanges, gwSetError, gwState, gwTry, parseGwState } from '../../../src/jmap/calendars/gw.ts'
import { MethodError, SetError } from '../../../src/jmap/errors.ts'
import { ALICE } from '../support.ts'

const A = ALICE.accountId
const log = createLogger({ sinks: [] }, { scope: 'boot' })
const ORIGIN = { via: 'carddav', session: null, principal: null } as const

async function setup(open?: (a: AccountId) => Promise<never>) {
  const notifier = createInProcessNotifier()
  const service = createGroupwareService({ driver: createMemoryGroupwareDriver(), notifier })
  const mail = createStoreService({
    driver: createMemoryDriver(),
    blobs: createMemoryBlobStore(),
    notifier: createInProcessNotifier(),
    indexer: messageIndexer,
  })
  await mail.ensureAccount(A)
  const account = new JmapAccount(await mail.open(A), ALICE)
  const gw = new Groupware({
    service: open ? { ...service, open } : service,
    parser: groupwareParser,
    log,
  })
  return { notifier, service, gw, account }
}

describe('groupware helpers', () => {
  it('formats and parses states', () => {
    assert.equal(gwState(42n), 'g42')
    assert.equal(parseGwState('g42'), 42n)
    for (const bad of ['42', 'g', 'g01', 'gx']) assert.equal(parseGwState(bad), null)
  })

  it('maps store refusals to SetErrors', () => {
    const c = (code: ConstructorParameters<typeof GroupwareError>[0]) => gwSetError(new GroupwareError(code, 'x')).type
    assert.deepEqual(
      [
        'GW_NO_COLLECTION',
        'GW_NO_OBJECT',
        'GW_EXISTS',
        'GW_INVALID_DATA',
        'GW_UNSUPPORTED',
        'GW_TOO_BIG',
        'GW_OVER_QUOTA',
        'GW_LIMIT',
        'GW_FORBIDDEN',
        'GW_NO_PERMISSION',
        'GW_PRECONDITION',
      ].map((x) => c(x as never)),
      [
        'notFound',
        'notFound',
        'alreadyExists',
        'invalidProperties',
        'invalidProperties',
        'tooLarge',
        'overQuota',
        'overQuota',
        'forbidden',
        'forbidden',
        'forbidden',
      ],
    )
    const uid = gwSetError(
      new UidConflictError('u', { collection: 'C1' as CollectionId, name: 'n', id: 'O1' as ObjectId }),
    )
    assert.deepEqual(uid.toJSON().existingId, 'O1')
    assert.throws(() => gwSetError(new GroupwareError('GW_UNAVAILABLE', 'down')), GroupwareError)
    assert.equal(gwSetError(new GroupwareError('GW_BUSY', 'raced', { temporary: true })).type, 'serverUnavailable')
    assert.throws(() => gwSetError(new Error('plain')), /plain/)
  })

  it('passes SetErrors through gwTry', async () => {
    await assert.rejects(
      gwTry(() => Promise.reject(new SetError('forbidden'))),
      (e) => e instanceof SetError && e.type === 'forbidden',
    )
    await assert.rejects(
      gwTry(() => Promise.reject(new GroupwareError('GW_NO_OBJECT', 'gone'))),
      (e) => e instanceof SetError && e.type === 'notFound',
    )
  })

  it('refuses changes from unknown, future and trimmed states', async () => {
    const { service } = await setup()
    const store = await service.open(A)
    const now = await store.token()
    const ask = (s: string) => gwChanges(store, 'addressbook', 'objects', s, null)
    await assert.rejects(ask('7'), (e) => e instanceof MethodError && e.type === 'cannotCalculateChanges')
    await assert.rejects(ask(gwState(now + 5n)), (e) => e instanceof MethodError && e.type === 'cannotCalculateChanges')
    const [book] = await store.collections('addressbook')
    await store.updateCollection((book as { id: CollectionId }).id, { displayName: 'x' }, ORIGIN)
    await service.trimTombstones(A, (await store.token()) + 1n)
    await assert.rejects(ask(gwState(now)), (e) => e instanceof MethodError && /trimmed/.test(e.message))
    const ok = await gwChanges(store, 'addressbook', 'collections', gwState(await store.token()), null)
    assert.deepEqual([ok.created, ok.updated, ok.destroyed, ok.hasMoreChanges], [[], [], [], false])
  })

  it('moves both kinds on a resync beacon and stops cleanly', async () => {
    const { notifier, service } = await setup()
    let watching = () => {}
    const watched = new Promise<void>((r) => (watching = r))
    const { gw, account } = await setup(async (a) => {
      const s = await service.open(a)
      return new Proxy(s, {
        get: (t, k) =>
          k === 'watch'
            ? (...args: Parameters<typeof s.watch>) => {
                const stop = t.watch(...args)
                watching()
                return stop
              }
            : Reflect.get(t, k),
      }) as never
    })
    let calls = 0
    const stop = gw.watch(account, () => calls++)
    const tokens = await gw.kindTokens(account)
    await bounded(watched, 'the groupware watch')
    tokens.calendar = 0n
    await notifier.publish(resyncBeacon(groupwareBeaconAccount(A)))
    await waitFor(() => calls > 0, 'the resync call')
    assert.equal(calls, 1)
    assert.equal(tokens.calendar, tokens.addressbook)
    assert.ok(tokens.calendar > 0n)
    stop()
    // stopped before the store opened: no watch is left behind
    gw.watch(account, () => calls++)()
  })

  it('retries an account whose open failed', async () => {
    let fail = true
    const { service } = await setup()
    const { gw, account } = await setup(async (a) => {
      if (fail) {
        fail = false
        throw new GroupwareError('GW_UNAVAILABLE', 'down', { temporary: true })
      }
      return service.open(a) as never
    })
    await assert.rejects(gw.store(account), /down/)
    await new Promise((r) => setTimeout(r, 0))
    assert.equal((await gw.store(account)).account, A)
    // a watch on an account whose store cannot open only logs
    const { gw: broken, account: other } = await setup(async () => {
      throw new GroupwareError('GW_UNAVAILABLE', 'down')
    })
    broken.watch(other, () => {})
    await assert.rejects(broken.store(other))
  })
})
