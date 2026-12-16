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
  type Span,
  type SyncToken,
} from '#groupware'
import type { ChangeBeacon } from '../changes.ts'
import { isResyncBeacon } from '../beacon.ts'
import type { Notifier } from '../notifier.ts'
import {
  DEFAULT_GROUPWARE_DEFAULTS,
  DEFAULT_GROUPWARE_LIMITS,
  type GroupwareDefaults,
  type GroupwareLimits,
  type WriteLimits,
} from './engine.ts'
import type { GroupwareAccountDriver, GroupwareDriver } from './driver.ts'
import type { LegalHold } from '../hold.ts'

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

/** Hands the objects (`names`, null = all) of `collection` that `origin` replaces or removes to the hold. */
type Keep = (collection: CollectionId, names: readonly string[] | null, origin: GroupwareOrigin) => Promise<void>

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

  /** The tail of each held account's write order; dropped when it drains, so the map holds only accounts writing now. */
  const heldWrites = new Map<AccountId, Promise<void>>()
  function serially<T>(account: AccountId, work: () => Promise<T>): Promise<T> {
    const run = (heldWrites.get(account) ?? Promise.resolve()).then(work)
    const tail = run.then(
      () => {},
      () => {},
    )
    heldWrites.set(account, tail)
    void tail.then(() => {
      if (heldWrites.get(account) === tail) heldWrites.delete(account)
    })
    return run
  }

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
    /**
     * A write that may replace or remove objects. On hold it runs after the account's earlier held writes, with `keep`
     * handing what it replaces to the hold: kept outside that order, two overwrites would both keep the version before
     * them and lose the one between.
     */
    const write = async <T>(signal: Cancellable | undefined, work: (keep: Keep) => Promise<T>): Promise<T> => {
      const hold = opts.hold
      if (!hold || !(await hold.held(account, signal))) return work(async () => {})
      return serially(account, () =>
        work(async (collection, names, origin) => {
          const c = await d.collection(collection, signal)
          for await (const page of d.get(collection, names, { data: true }, signal))
            if (page.length)
              await hold.keepObjects(
                account,
                page.map((o) => ({
                  kind: c.kind,
                  collection: c.name,
                  name: o.name,
                  contentType: o.contentType,
                  data: o.data as Uint8Array,
                  origin,
                })),
                signal,
              )
        }),
      )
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
        const token = await write(signal, async (keep) => {
          await keep(id, null, origin)
          return d.deleteCollection(id, signal)
        })
        return publish(token, [kind])
      },
      async put(collection, name, bytes, parsed, { origin, ...o }, signal) {
        const r = await write(signal, async (keep) => {
          await keep(collection, [name], origin)
          return d.put(collection, name, bytes, parsed, o, await writeLimits(signal), signal)
        })
        await publish(r.token, [parsed.kind])
        return r
      },
      get: (collection, names, fields, signal) => d.get(collection, names, fields, signal),
      getById: (ids, fields, signal) => d.getById(ids, fields, signal),
      async delete(collection, name, precondition, origin, signal) {
        const kind = await kindOf(collection, signal)
        const token = await write(signal, async (keep) => {
          await keep(collection, [name], origin)
          return d.delete(collection, name, precondition, signal)
        })
        return publish(token, [kind])
      },
      async move(from, name, to, toName, { origin, ...o }, signal) {
        const kind = await kindOf(from, signal)
        // in the held order also without overwrite: a move into a collection being deleted must not slip past its keep
        const r = await write(signal, async (keep) => {
          if (o.overwrite) await keep(to, [toName], origin)
          return d.move(from, name, to, toName, o, await writeLimits(signal), signal)
        })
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
