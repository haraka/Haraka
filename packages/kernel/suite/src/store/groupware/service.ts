import { isDeepStrictEqual } from 'node:util'
import type { AccountId, Cancellable, MailboxId } from 'haraka/core'
import {
  type CollectionId,
  type CollectionKind,
  GroupwareError,
  type GroupwareBeacon,
  type GroupwareOrigin,
  type GroupwareService,
  type GroupwareStore,
  type GroupwareVerifyReport,
  type ParsedObject,
  type Precondition,
  type Span,
  type StoredObject,
  type SyncToken,
} from '#groupware'
import type { ChangeBeacon } from '../changes.ts'
import { isResyncBeacon } from '../beacon.ts'
import type { Notifier } from '../notifier.ts'
import {
  checkPrecondition,
  DEFAULT_GROUPWARE_DEFAULTS,
  DEFAULT_GROUPWARE_LIMITS,
  type GroupwareDefaults,
  type GroupwareLimits,
  type WriteLimits,
} from './engine.ts'
import type { GroupwareAccountDriver, GroupwareDriver } from './driver.ts'
import type { HeldObject, LegalHold } from '../hold.ts'

export interface GroupwareServiceOptions {
  readonly driver: GroupwareDriver
  /**
   * Carries the beacons, mapped onto mail's `ChangeBeacon` so every notifier driver works unchanged. Give it an
   * instance or channel of its own; `groupwareBeaconAccount` keeps the two apart on a shared one anyway.
   */
  readonly notifier: Notifier
  readonly limits?: Partial<GroupwareLimits>
  readonly defaults?: Partial<GroupwareDefaults>
  /**
   * The bytes the account's groupware data may occupy, i.e. the directory's STORAGE limit minus the mail usage;
   * null is unlimited. Without it there is no quota.
   */
  readonly storageQuota?: (account: AccountId, signal?: Cancellable) => Promise<number | null>
  /** Runs before every `open`: store-sqlite keeps groupware in the mail account's file, which must exist first. */
  readonly ensureAccount?: (account: AccountId, signal?: Cancellable) => Promise<void>
  /**
   * `verify` re-derives each object's index with it (`GroupwareParser.parseObject` over the row's own window, null
   * for cards) and reports a difference. Without it, verify checks the rows only.
   */
  readonly parse?: (kind: CollectionKind, bytes: Uint8Array, name: string, window: Span | null) => ParsedObject
  /** Legal hold: deleting, overwriting or moving over an object of a held account keeps the old one first. */
  readonly hold?: LegalHold
  /** A beacon that failed to publish after its commit; the write that made the change still resolves. */
  readonly onPublishError?: (account: AccountId, err: unknown) => void
}

/** The notifier account key of an account's groupware beacons: never a mail account's key. */
export const groupwareBeaconAccount = (account: AccountId) => `gw:${account}` as AccountId
/** True for a beacon account `groupwareBeaconAccount` made. */
export const isGroupwareBeaconAccount = (account: AccountId) => account.startsWith('gw:')

const KINDS: readonly CollectionKind[] = ['calendar', 'addressbook']

/** A held write retries this often after losing its compare-and-swap, then answers 503 for the client to retry. */
const MAX_LOST_SWAPS = 10

export function toChangeBeacon(beacon: GroupwareBeacon): ChangeBeacon {
  return {
    account: groupwareBeaconAccount(beacon.account),
    mailbox: beacon.kinds.join(',') as MailboxId,
    modseq: beacon.token,
    types: ['mailbox-update'],
  }
}

/** A notifier's resync beacon becomes token 0 for both kinds: beacons may be lost, pull from your own token. */
export function fromChangeBeacon(account: AccountId, beacon: ChangeBeacon): GroupwareBeacon {
  if (isResyncBeacon(beacon)) return { account, token: 0n, kinds: KINDS }
  return { account, token: beacon.modseq, kinds: KINDS.filter((k) => beacon.mailbox?.split(',').includes(k)) }
}

export interface StoreGroupwareService extends GroupwareService {
  /** Drops change rows below `before` (store.ini `tombstone_ttl` policy); older sync tokens then answer `expired`. */
  trimTombstones(account: AccountId, before: SyncToken, signal?: Cancellable): Promise<number>
}

/** `GroupwareService` over a `GroupwareDriver`: limits, quota, beacons after commit, verify. */
export function createGroupwareService(opts: GroupwareServiceOptions): StoreGroupwareService {
  const { driver, notifier } = opts
  const limits: GroupwareLimits = { ...DEFAULT_GROUPWARE_LIMITS, ...opts.limits }
  const defaults: GroupwareDefaults = { ...DEFAULT_GROUPWARE_DEFAULTS, ...opts.defaults }

  function accountStore(account: AccountId, d: GroupwareAccountDriver): GroupwareStore {
    const writeLimits = async (signal?: Cancellable): Promise<WriteLimits> => ({
      ...limits,
      storage: opts.storageQuota ? await opts.storageQuota(account, signal) : null,
    })
    const publish = async (token: SyncToken, kinds: readonly CollectionKind[]) => {
      try {
        await notifier.publish(toChangeBeacon({ account, token, kinds }))
      } catch (err) {
        // the write is committed: watchers catch up from their sync token at their next beacon or resync
        opts.onPublishError?.(account, err)
      }
      return token
    }
    const kindOf = async (collection: Parameters<typeof d.collection>[0], signal?: Cancellable) =>
      (await d.collection(collection, signal)).kind
    const objectAt = async (collection: CollectionId, name: string, signal?: Cancellable) => {
      for await (const page of d.get(collection, [name], { data: true }, signal)) return page[0]
      return undefined
    }
    /** Hands `objects` of `collection`, versions a write replaces or removes, to the hold. */
    /** Hands `objects` of `collection`, versions a write replaces or removes, to the hold; what to record once it commits. */
    const keep = async (
      hold: LegalHold,
      collection: CollectionId,
      objects: readonly StoredObject[],
      signal?: Cancellable,
    ): Promise<Omit<HeldObject, 'data'>[]> => {
      const c = await d.collection(collection, signal)
      const held = objects.map((o) => ({
        kind: c.kind,
        collection: c.name,
        name: o.name,
        contentType: o.contentType,
        data: o.data as Uint8Array,
        modseq: o.modseq,
      }))
      await hold.keepObjects(account, held, signal)
      return held.map(({ data: _d, ...rest }) => rest)
    }
    /** The hold, when the account is on one: then a write that replaces or removes objects keeps them first. */
    const holding = async (signal?: Cancellable) => {
      const hold = opts.hold
      return hold && (await hold.held(account, signal)) ? hold : null
    }
    /** Counts a lost compare-and-swap; past `MAX_LOST_SWAPS` the write gives up, and the client is asked to retry. */
    const lost = (count: number, err: GroupwareError) => {
      if (count > MAX_LOST_SWAPS)
        throw new GroupwareError('GW_BUSY', `${count} concurrent writes won over this one`, {
          cause: err,
          temporary: true,
        })
    }
    /**
     * A write over an object on hold, as a compare-and-swap: keep the version it replaces, then write only over that
     * version (`ifPrior`), and record who replaced it once that committed. Losing to a write from another worker fails
     * the swap: keep the new version and try again, so every version is kept and only the winner is recorded. A failure
     * on an unchanged version is the caller's own precondition.
     */
    const overObject = async <T>(
      hold: LegalHold,
      collection: CollectionId,
      name: string,
      precondition: Precondition,
      origin: GroupwareOrigin,
      signal: Cancellable | undefined,
      write: (ifPrior: Precondition) => Promise<T>,
    ): Promise<T> => {
      let prior = await objectAt(collection, name, signal)
      for (let races = 1; ; races++) {
        checkPrecondition(prior, precondition, undefined)
        const kept = prior ? await keep(hold, collection, [prior], signal) : []
        let result: T
        try {
          result = await write(prior ? { type: 'match', etag: prior.etag } : { type: 'absent' })
        } catch (err) {
          if (!(err instanceof GroupwareError) || err.code !== 'GW_PRECONDITION') throw err
          const now = await objectAt(collection, name, signal)
          // by modseq: a write of the same bytes leaves the ETag as it was
          if (now?.modseq === prior?.modseq) throw err
          lost(races, err)
          prior = now
          continue
        }
        await hold.recordRemovals(
          account,
          kept.map((k) => ({ ...k, origin })),
          signal,
        )
        return result
      }
    }
    return {
      account,
      collections: (kind, signal) => d.collections(kind, signal),
      collection: (id, signal) => d.collection(id, signal),
      collectionByName: (kind, name, signal) => d.collectionByName(kind, name, signal),
      async createCollection(spec, _origin, signal) {
        const c = await d.createCollection(spec, await writeLimits(signal), signal)
        await publish(c.syncToken, [c.kind])
        return c
      },
      async updateCollection(id, patch, _origin, signal) {
        const before = await d.collection(id, signal)
        const c = await d.updateCollection(id, patch, signal)
        if (c.syncToken !== before.syncToken) await publish(c.syncToken, [c.kind])
        return c
      },
      async deleteCollection(id, origin, signal) {
        const kind = await kindOf(id, signal)
        const hold = await holding(signal)
        if (!hold) return publish(await d.deleteCollection(id, null, signal), [kind])
        // the collection's token moves with every write into it: a write that slipped in after the keep fails the delete
        for (let races = 1; ; races++) {
          const { syncToken } = await d.collection(id, signal)
          const kept: Omit<HeldObject, 'data'>[] = []
          for await (const page of d.get(id, null, { data: true }, signal))
            for (const k of await keep(hold, id, page, signal)) kept.push(k)
          let token: SyncToken
          try {
            token = await d.deleteCollection(id, syncToken, signal)
          } catch (err) {
            if (!(err instanceof GroupwareError) || err.code !== 'GW_PRECONDITION') throw err
            lost(races, err)
            continue
          }
          await hold.recordRemovals(
            account,
            kept.map((k) => ({ ...k, origin })),
            signal,
          )
          return publish(token, [kind])
        }
      },
      async put(collection, name, bytes, parsed, { origin, ...o }, signal) {
        const hold = await holding(signal)
        const write = async (precondition: Precondition) =>
          d.put(collection, name, bytes, parsed, { ...o, precondition }, await writeLimits(signal), signal)
        const r = hold
          ? await overObject(hold, collection, name, o.precondition, origin, signal, write)
          : await write(o.precondition)
        await publish(r.token, [parsed.kind])
        return r
      },
      get: (collection, names, fields, signal) => d.get(collection, names, fields, signal),
      getById: (ids, fields, signal) => d.getById(ids, fields, signal),
      async delete(collection, name, precondition, origin, signal) {
        const kind = await kindOf(collection, signal)
        const hold = await holding(signal)
        const remove = (pre: Precondition) => d.delete(collection, name, pre, signal)
        const token = hold
          ? await overObject(hold, collection, name, precondition, origin, signal, remove)
          : await remove(precondition)
        return publish(token, [kind])
      },
      async move(from, name, to, toName, { origin, ...o }, signal) {
        const kind = await kindOf(from, signal)
        const hold = o.overwrite ? await holding(signal) : null
        const move = async (target?: Precondition) =>
          d.move(from, name, to, toName, target ? { ...o, target } : o, await writeLimits(signal), signal)
        const r = hold ? await overObject(hold, to, toName, { type: 'none' }, origin, signal, move) : await move()
        await publish(r.token, [kind])
        return r
      },
      query: (q, fields, signal) => d.query(q, fields, signal),
      changesSince: (scope, since, limit, signal) => d.changesSince(scope, since, limit, signal),
      token: (signal) => d.token(signal),
      watch: (listener, signal) =>
        notifier.subscribe(
          groupwareBeaconAccount(account),
          { type: 'account' },
          (b) => listener(fromChangeBeacon(account, b)),
          signal,
        ),
      async close() {},
    }
  }

  async function verifyAccount(account: AccountId, signal?: Cancellable) {
    const d = await driver.open(account, null, signal)
    const problems = [...(await d.verify(signal))]
    let objects = 0
    for (const kind of KINDS)
      for (const c of await d.collections(kind, signal))
        for await (const page of d.get(c.id, null, { data: true, parsed: true }, signal))
          for (const o of page) {
            objects++
            const parsed = o.parsed as ParsedObject
            const window = parsed.kind === 'calendar' ? parsed.index.window : null
            if (opts.parse && !isDeepStrictEqual(opts.parse(kind, o.data as Uint8Array, o.name, window), parsed))
              problems.push(`index: ${kind} ${c.name}/${o.name} differs from its bytes`)
          }
    return { objects, problems: problems.map((problem) => ({ account, problem })) }
  }

  return {
    async open(account, signal) {
      await opts.ensureAccount?.(account, signal)
      return accountStore(account, await driver.open(account, defaults, signal))
    },
    async deleteAccount(account, signal) {
      if (await opts.hold?.held(account, signal))
        throw new GroupwareError('GW_FORBIDDEN', `account ${account} is on legal hold`)
      await driver.deleteAccount(account, signal)
    },
    async verify(account, signal): Promise<GroupwareVerifyReport> {
      const ids: AccountId[] = []
      if (account) ids.push(account)
      else for await (const page of driver.accounts(signal)) ids.push(...page)
      let objects = 0
      const problems: GroupwareVerifyReport['problems'][number][] = []
      for (const id of ids) {
        const r = await verifyAccount(id, signal)
        objects += r.objects
        problems.push(...r.problems)
      }
      return { accounts: ids.length, objects, problems }
    },
    async trimTombstones(account, before, signal) {
      return (await driver.open(account, null, signal)).trimTombstones(before, signal)
    },
    async close() {},
  }
}
