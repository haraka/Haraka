import type { AccountId, Cancellable, PrincipalId } from '@haraka/core'
import type { CollectionId, ObjectId } from '@haraka/groupware'
import type { GroupwareAccountDriver, GroupwareDriver } from '../groupware/driver.ts'
import type { GroupwareDefaults } from '../groupware/engine.ts'
import type { AclEntry } from '../model.ts'
import type {
  AccountShare,
  AccountSharingDriver,
  AccountSharingSettings,
  PerUserCollection,
  PerUserEvent,
  ShareEvent,
  ShareIndexDriver,
  SharingDriver,
} from './contract.ts'

/**
 * Row keys: `share US <grantee>`, `settings`, `acl US <collection>`, `col US <principal> US <collection>`, ... with the
 * ASCII unit separator: SQLite's `length` and `substr` stop at NUL.
 */
const SEP = '\u001f'
const key = (...parts: string[]) => parts.join(SEP)
const SHARE = key('share', '')
const ACL = key('acl', '')
const COLLECTION = (principal: PrincipalId) => key('col', principal, '')
const EVENT = (principal: PrincipalId) => key('obj', principal, '')
const NOTICE = key('notice', '')
const NOTHING = { collections: [], objects: [] } as const

const parse = <T>(rows: readonly { readonly key: string; readonly value: string }[], prefix: string) =>
  rows.map((r) => [r.key.slice(prefix.length), JSON.parse(r.value) as T] as const)

/**
 * The account's sharing rows in its groupware storage (`GroupwareAccountDriver.sharingRows`), which every driver
 * keeps in the account's own commits: the memory maps, the SQLite account file, the Postgres rows. Collection ACL and
 * per-user changes move the collection's or object's sync token in the same commit.
 */
export function accountSharingDriver(account: AccountId, gw: GroupwareAccountDriver): AccountSharingDriver {
  const rows = (prefix: string, signal?: Cancellable) => gw.sharingRows(prefix, signal)
  const one = async <T>(k: string, signal?: Cancellable): Promise<T | undefined> => {
    const found = (await rows(k, signal)).find((r) => r.key === k)
    return found && (JSON.parse(found.value) as T)
  }
  const acl = async (collection: CollectionId, signal?: Cancellable): Promise<AclEntry[]> =>
    (await one<AclEntry[]>(key('acl', collection), signal)) ?? []
  return {
    account,
    async shares(signal) {
      const shares = parse<AccountShare>(await rows(SHARE, signal), SHARE).map(([, s]) => s)
      const settings = (await one<AccountSharingSettings>('settings', signal)) ?? null
      return { shares, settings }
    },
    setShare: (share, signal) =>
      gw.putSharing(
        [{ key: key('share', share.grantee), value: 'remove' in share ? null : JSON.stringify(share) }],
        NOTHING,
        signal,
      ),
    setSettings: (settings, signal) =>
      gw.putSharing([{ key: 'settings', value: JSON.stringify(settings) }], NOTHING, signal),
    collectionAcl: acl,
    async setCollectionAcl(collection, entry, signal) {
      const entries = (await acl(collection, signal)).filter((e) => e.identifier !== entry.identifier)
      if (entry.rights !== null) entries.push({ identifier: entry.identifier, rights: entry.rights })
      entries.sort((a, b) => (a.identifier < b.identifier ? -1 : 1))
      return gw.putSharing(
        [{ key: key('acl', collection), value: entries.length ? JSON.stringify(entries) : null }],
        { collections: [collection], objects: [] },
        signal,
      )
    },
    async perUserCollections(principal, signal) {
      return new Map(parse<PerUserCollection>(await rows(COLLECTION(principal), signal), COLLECTION(principal))) as Map<
        CollectionId,
        PerUserCollection
      >
    },
    async setPerUserCollection(principal, collection, patch, signal) {
      const k = key('col', principal, collection)
      const current = await one<PerUserCollection>(k, signal)
      const next = patch === null ? null : { ...current, ...patch }
      return gw.putSharing(
        [{ key: k, value: next && JSON.stringify(next) }],
        { collections: [collection], objects: [] },
        signal,
      )
    },
    async perUserEvents(principal, ids, signal) {
      const wanted = new Set<string>(ids)
      return new Map(
        parse<PerUserEvent>(await rows(EVENT(principal), signal), EVENT(principal)).filter(([id]) => wanted.has(id)),
      ) as Map<ObjectId, PerUserEvent>
    },
    setPerUserEvent: (principal, id, data, signal) =>
      gw.putSharing(
        [{ key: key('obj', principal, id), value: data && JSON.stringify(data) }],
        { collections: [], objects: [id] },
        signal,
      ),
    async forget(principal, signal) {
      const removed: { key: string; value: string | null }[] = [{ key: key('share', principal), value: null }]
      const touched: CollectionId[] = []
      for (const [id, entries] of parse<AclEntry[]>(await rows(ACL, signal), ACL)) {
        if (!entries.some((e) => e.identifier === principal)) continue
        const kept = entries.filter((e) => e.identifier !== principal)
        removed.push({ key: key('acl', id), value: kept.length ? JSON.stringify(kept) : null })
        touched.push(id as CollectionId)
      }
      for (const prefix of [COLLECTION(principal), EVENT(principal)])
        for (const r of await rows(prefix, signal)) removed.push({ key: r.key, value: null })
      await gw.putSharing(removed, { collections: touched, objects: [] }, signal)
    },
    async shareEvents(signal) {
      return parse<ShareEvent>(await rows(NOTICE, signal), NOTICE)
        .map(([, e]) => e)
        .sort((a, b) => a.at - b.at)
    },
    async putShareEvents(add, remove, signal) {
      await gw.putSharing(
        [
          ...add.map((e) => ({ key: key('notice', e.id), value: JSON.stringify(e) })),
          ...remove.map((id) => ({ key: key('notice', id), value: null })),
        ],
        NOTHING,
        signal,
      )
    },
  }
}

/** A `SharingDriver` over a store driver's groupware half, with the index the installation keeps. */
export function groupwareSharingDriver(opts: {
  readonly groupware: GroupwareDriver
  readonly index: ShareIndexDriver
  /** The first open of an account seeds its collections, as `GroupwareService.open` does. */
  readonly defaults: GroupwareDefaults
}): SharingDriver {
  return {
    name: opts.groupware.name,
    index: opts.index,
    async open(account, signal) {
      return accountSharingDriver(account, await opts.groupware.open(account, opts.defaults, signal))
    },
  }
}
