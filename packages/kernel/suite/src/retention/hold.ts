import { createHash } from 'node:crypto'
import type { AccountId, Cancellable } from 'haraka/core'
import type { HeldMessage, HeldObject, HeldRemoval, LegalHold } from '#store'
import { type ArchiveStore, segment, writeJson } from './archive.ts'
import type { Hold } from './model.ts'
import type { Owner } from './resolve.ts'
import { newId, type RetentionState, stamp } from './state.ts'

/**
 * The active holds that cover an account. A tenant hold also covers an account without an owner (an orphan, or no
 * directory to ask): its tenant is unknown, and a hold must not lose what it may cover.
 */
export function holdsOn(holds: readonly Hold[], account: AccountId, owner: Owner | null): Hold[] {
  return holds.filter(
    (h) =>
      h.releasedAt === null &&
      (h.scope.type === 'principal'
        ? h.scope.account === account
        : owner === null || (owner.tenant !== null && h.scope.tenant === owner.tenant)),
  )
}

export const heldPrefix = (account: AccountId) => `held/${segment(account)}/`

export async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  for await (const c of stream) chunks.push(c)
  return Buffer.concat(chunks)
}

const EXTENSION = { calendar: 'ics', addressbook: 'vcf' } as const

/** In the order the versions were written (`modseq` is 63-bit, at most 19 digits). */
const objectKey = (o: Pick<HeldObject, 'kind' | 'collection' | 'name' | 'modseq'>) =>
  `${String(o.modseq).padStart(19, '0')}-${createHash('sha256')
    .update(JSON.stringify([o.kind, o.collection, o.name]))
    .digest('base64url')}`

export interface HoldGuardOptions {
  readonly state: RetentionState
  readonly archive: ArchiveStore
  readonly owner: (account: AccountId, signal?: Cancellable) => Promise<Owner | null>
  /** How long a process trusts the holds (and owners) it read: a hold set on another node applies within this. */
  readonly refreshMs: number
  readonly now: () => number
  readonly onKept?: (kind: 'message' | 'object', count: number) => void
  readonly onRefreshError?: (err: unknown) => void
}

export type HoldGuard = LegalHold & {
  /** Re-reads the holds now (after this process changed one). */
  refresh(signal?: Cancellable): Promise<readonly Hold[]>
  /** The holds covering `account`, from the cache. */
  on(account: AccountId, signal?: Cancellable): Promise<Hold[]>
}

/**
 * The store's `LegalHold` over the retention state. Holds are cached for `refreshMs`, so the check before every
 * EXPUNGE costs nothing while no hold is active. Kept copies go to `held/<account>/` as `.eml`/`.ics`/`.vcf` with a
 * `.json` record beside each; the retention job deletes them once no hold covers the account.
 */
export function createHoldGuard(o: HoldGuardOptions): HoldGuard {
  let holds: readonly Hold[] | null = null
  let loadedAt = 0
  let loading: Promise<readonly Hold[]> | null = null
  const owners = new Map<AccountId, { owner: Owner | null; at: number }>()

  function refresh(signal?: Cancellable): Promise<readonly Hold[]> {
    loading ??= o.state
      .activeHolds(signal)
      .then((list) => {
        holds = list.filter((h) => h.releasedAt === null)
        loadedAt = o.now()
        owners.clear()
        return holds
      })
      .finally(() => {
        loading = null
      })
    return loading
  }

  async function current(signal?: Cancellable): Promise<readonly Hold[]> {
    if (holds !== null && o.now() - loadedAt < o.refreshMs) return holds
    // without a list a removal cannot be checked: it fails; with a stale one, the stale list holds
    if (holds === null) return refresh(signal)
    return refresh(signal).catch((err: unknown) => {
      o.onRefreshError?.(err)
      return holds as readonly Hold[]
    })
  }

  async function ownerOf(account: AccountId, signal?: Cancellable): Promise<Owner | null> {
    const cached = owners.get(account)
    if (cached && o.now() - cached.at < o.refreshMs) return cached.owner
    const owner = await o.owner(account, signal)
    owners.set(account, { owner, at: o.now() })
    return owner
  }

  async function on(account: AccountId, signal?: Cancellable): Promise<Hold[]> {
    const active = await current(signal)
    if (!active.length) return []
    const tenantWide = active.some((h) => h.scope.type === 'tenant')
    return holdsOn(active, account, tenantWide ? await ownerOf(account, signal) : null)
  }

  async function keep(
    account: AccountId,
    id: string,
    ext: string,
    bytes: Uint8Array,
    record: object,
    signal?: Cancellable,
  ) {
    const key = `${heldPrefix(account)}${id}`
    await o.archive.put(`${key}.${ext}`, bytes, signal)
    await writeJson(o.archive, `${key}.json`, { account, removedAt: o.now(), file: `${key}.${ext}`, ...record }, signal)
  }

  return {
    refresh,
    on,
    held: async (account, signal) => (await on(account, signal)).length > 0,
    async keepMessages(account, messages: readonly HeldMessage[], signal) {
      for (const { open, ...m } of messages)
        await keep(account, `${stamp(o.now())}-${newId()}`, 'eml', await readAll(await open(signal)), m, signal)
      o.onKept?.('message', messages.length)
    },
    // An object's copy is named by its version, and its record comes only from the write that replaced it: a write
    // that lost a race hands the same version over again but never records itself.
    async keepObjects(account, objects: readonly HeldObject[], signal) {
      for (const obj of objects)
        await o.archive.put(`${heldPrefix(account)}${objectKey(obj)}.${EXTENSION[obj.kind]}`, obj.data, signal)
    },
    async recordRemovals(account, removals: readonly HeldRemoval[], signal) {
      for (const r of removals) {
        const key = `${heldPrefix(account)}${objectKey(r)}`
        const record = {
          account,
          removedAt: o.now(),
          file: `${key}.${EXTENSION[r.kind]}`,
          ...r,
          modseq: String(r.modseq),
        }
        await writeJson(o.archive, `${key}.json`, record, signal)
      }
      o.onKept?.('object', removals.length)
    },
  }
}
