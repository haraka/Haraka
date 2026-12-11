import {
  type Cancellable,
  fromJmapRights,
  type Grantee,
  JMAP_RIGHTS,
  normalizeRights,
  type Rights,
  type ShareKind,
  SUPPORTED_RIGHTS,
  toJmapRights,
} from 'haraka/core'
import type { Collection, CollectionId, GroupwareOrigin, GroupwareStore } from 'haraka-suite/groupware'
import type {
  AccessibleAccount,
  AclEntry,
  Actor,
  GroupwareView,
  PrincipalResolver,
  SharingService,
  VisibleCollection,
} from 'haraka-suite/store'
import type { JmapAccount } from './account.ts'
import type { MethodContext } from './dispatch.ts'
import type { JmapPrincipal } from './protocol.ts'
import { isObject } from './args.ts'
import { invalidProperties } from './errors.ts'
import { applyPatch } from './standard.ts'
import { granteeOfJmapId, jmapPrincipalId, type SessionAccount } from './sharing.ts'

/** A JMAP rights object (`myRights`, a `shareWith` value): property → held. */
export type RightsObject = Record<string, boolean>

/** `myRights` of an object from its RFC 4314 letters. */
export const myRightsOf = (kind: ShareKind, rights: Rights): RightsObject => toJmapRights(kind, rights)

/** `shareWith` from an ACL; null when the actor may not read it (holders of `a` only). */
export function shareWithOf(kind: ShareKind, acl: readonly AclEntry[] | null): Record<string, RightsObject> | null {
  if (acl === null) return null
  const out: Record<string, RightsObject> = {}
  for (const e of acl) {
    const rights = normalizeRights(kind, e.rights)
    if (rights) out[jmapPrincipalId(e.identifier as Grantee)] = toJmapRights(kind, rights)
  }
  return out
}

/** One ACL entry a `shareWith` change writes; `rights` null removes it. */
export interface ShareChange {
  readonly grantee: Grantee
  readonly rights: Rights | null
  /** What the client asked for, to tell whether the normalised value differs (RFC 8620 §5.3). */
  readonly asked: RightsObject | null
}

function rightsObject(kind: ShareKind, v: unknown): RightsObject {
  const names = Object.keys(JMAP_RIGHTS[kind])
  if (!isObject(v) || !Object.entries(v).every(([k, b]) => names.includes(k) && typeof b === 'boolean'))
    throw invalidProperties(['shareWith'], 'a shareWith value is a rights object')
  return v as RightsObject
}

/**
 * The ACL entries a new `shareWith` map writes over the current one: only grantees whose rights object changed, so
 * an untouched entry keeps letters JMAP cannot show (a calendar template's `k`). `owner` may not appear.
 */
export function shareWithChanges(
  kind: ShareKind,
  current: Record<string, RightsObject>,
  next: unknown,
  owner: string | undefined,
): ShareChange[] {
  if (next !== null && next !== undefined && !isObject(next)) throw invalidProperties(['shareWith'])
  const wanted = (next ?? {}) as Record<string, unknown>
  const out: ShareChange[] = []
  for (const id of new Set([...Object.keys(current), ...Object.keys(wanted)])) {
    const grantee = granteeOfJmapId(id)
    if (grantee === null) throw invalidProperties(['shareWith'], `${id} is not a principal`)
    if (owner !== undefined && grantee === owner) throw invalidProperties(['shareWith'], "the owner's rights are fixed")
    const value = wanted[id] === undefined || wanted[id] === null ? null : rightsObject(kind, wanted[id])
    if (JSON.stringify(value) === JSON.stringify(current[id] ?? null)) continue
    const rights = value === null ? '' : fromJmapRights(kind, value)
    out.push({ grantee, rights: rights || null, asked: value })
  }
  return out
}

/** The normalised `shareWith` when it differs from what the client sent (RFC 8620 §5.3 updated/created values). */
export function normalisedShareWith(
  kind: ShareKind,
  changes: readonly ShareChange[],
  after: Record<string, RightsObject> | null,
): Record<string, RightsObject> | null {
  const differs = changes.some(
    (c) =>
      c.asked !== null &&
      JSON.stringify(c.rights ? toJmapRights(kind, c.rights) : null) !==
        JSON.stringify({ ...emptyRights(kind), ...c.asked }),
  )
  return differs ? after : null
}

const emptyRights = (kind: ShareKind): RightsObject =>
  Object.fromEntries(Object.keys(JMAP_RIGHTS[kind]).map((k) => [k, false]))

/** A `GroupwareView` from the sharing service, as opposed to a bare store (unit tests open those as the owner). */
export const isView = (store: GroupwareStore): store is GroupwareView => 'accountRights' in store

/**
 * The `shareWith` a /set patch asks for (the whole map, `shareWith/<id>` or `shareWith/<id>/<right>`), removing those
 * keys from `patch`; undefined when the patch does not touch it.
 */
export function patchedShareWith(
  current: Record<string, RightsObject> | null,
  patch: Record<string, unknown>,
): unknown {
  const keys = Object.keys(patch).filter((k) => k === 'shareWith' || k.startsWith('shareWith/'))
  if (!keys.length) return undefined
  const asked = Object.fromEntries(keys.map((k) => [k, patch[k]]))
  for (const k of keys) delete patch[k]
  return applyPatch({ shareWith: current ?? {} }, asked).shareWith
}

/** What the sharing methods (Principal, ShareNotification, Delegation, Identity, EmailSubmission) get from the server. */
export interface SharingContext {
  readonly sharing: SharingService
  actor(ctx: MethodContext): Promise<Actor>
  /** `SharingService.accounts` for the request's user, cached until its access changes. */
  accessible(ctx: MethodContext): Promise<readonly AccessibleAccount[]>
  /** The user's own account; `accountNotSupportedByMethod` for any other. */
  own(ctx: MethodContext, accountId: string): Promise<JmapAccount>
  /** The directory (Principal/get, /query). */
  readonly principals: PrincipalResolver
  /** `store.ini [sharing] users_may_share_with_anyone`. */
  readonly shareWithAnyone: boolean
  /** The RFC 8620 Account object of an accessible account, as the session shows it. */
  sessionAccount(a: AccessibleAccount, self: JmapPrincipal): SessionAccount
}

/** The user's rights on a collection: a sharing view's `myRights`, else (a bare store) the owner's. */
export const rightsOn = (c: Collection) =>
  'myRights' in c ? (c as VisibleCollection).myRights : SUPPORTED_RIGHTS[c.kind]

/** Writes `shareWith` changes through the view's grant rules (`max_grants`). */
export async function writeCollectionShares(
  store: GroupwareStore,
  collection: CollectionId,
  changes: readonly ShareChange[],
  origin: GroupwareOrigin,
  signal?: Cancellable,
) {
  for (const c of changes)
    await (store as GroupwareView).setAcl(
      collection,
      c.rights === null ? { identifier: c.grantee, rights: null } : { identifier: c.grantee, rights: c.rights },
      origin,
      signal,
    )
}
