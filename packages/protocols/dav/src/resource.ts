import type { AccountId, Cancellable, Logger, PrincipalId, Rights, TenantId } from 'haraka/core'
import { hasAnyRight, KNOWN_RIGHTS, unionRights } from 'haraka/core'
import {
  type CollectionKind,
  GroupwareError,
  type GroupwareOrigin,
  type GroupwareParser,
  type ObjectFields,
  type RecurrenceExpander,
  type StoredObject,
  type VCardCodec,
} from 'haraka-suite/groupware'
import type { Actor, GroupwareView, SharingPrincipal, SharingService, VisibleCollection } from 'haraka-suite/store'
import type { DavConfig } from './config.ts'
import { isDirectoryBook } from './directory-book.ts'
import { D, DavError } from './http.ts'
import { type DavPath, davHref, SCHEDULE_OUTBOX } from './paths.ts'
import {
  currentUserPrivileges,
  type DavPrivilege,
  type DavResourceType,
  resourceType,
  sharedPrivileges,
} from './privileges.ts'
import type { Scheduler } from './scheduling/scheduler.ts'
import { x } from './xml.ts'

/** The authenticated user, as the DAV layer needs it. */
export interface DavPrincipal {
  readonly id: PrincipalId
  readonly account: AccountId
  /** The login. */
  readonly name: string
  readonly displayName: string
  readonly emails: readonly string[]
  readonly tenant?: TenantId | null
}

/**
 * A shared collection mounted in the user's own home (docs/reference/sharing.md §5.3): `shared-<owner login>-<name>`
 * names the owner's collection, reached under the user's rights.
 */
export interface Mount {
  readonly name: string
  readonly account: AccountId
  readonly owner: string
  readonly collection: VisibleCollection
}

/** One request's state. */
export interface DavRequest {
  readonly request: Request
  readonly url: URL
  readonly principal: DavPrincipal
  readonly config: DavConfig
  readonly log: Logger
  readonly signal: Cancellable
  readonly origin: GroupwareOrigin
  readonly now: number
  readonly parser: GroupwareParser | undefined
  readonly vcard: VCardCodec | undefined
  /** A calendar-query's CALDAV:timezone(-id): floating times in its calendar-data are read in it. */
  readonly floatingZone?: string | null
  readonly scheduler: Scheduler | undefined
  /** The recurrence expander; with it the parser's index holds every recurrence instance in its window. */
  readonly expander: RecurrenceExpander | undefined
  /**
   * An account as the user sees it, its own included: `GW_NO_COLLECTION` when the user knows nothing there.
   * Every check of the user's rights is the view's.
   */
  store(account: AccountId): Promise<GroupwareView>
  /** Another account's principal, from the directory; null when there is none or no directory can tell. */
  principalOf(account: AccountId): Promise<DavPrincipal | null>
  /** The shared collections mounted in the user's own home. */
  mounts(kind: CollectionKind): Promise<readonly Mount[]>
  /** The user as the sharing service knows it. */
  actor(): Promise<Actor>
  readonly sharing: SharingService
  /** A principal of the directory by id (a grantee); null when unknown or no directory can tell. */
  directoryPrincipal(id: PrincipalId): Promise<SharingPrincipal | null>
}

export interface Resource {
  readonly path: DavPath
  readonly href: string
  readonly type: DavResourceType
  readonly kind: CollectionKind | null
  /** The account whose data it is (a mount's owner); null for the root and the principal collection. */
  readonly account: AccountId | null
  /** The user's rights on it; null when the user owns it (the fixed owner privileges). */
  readonly rights: Rights | null
  /** A collection's rights on its home, for bind and unbind (MKCOL, DELETE): the account template. */
  readonly parentRights?: Rights | null
  readonly privileges: ReadonlySet<DavPrivilege>
  /** False for a collection or object to be created. */
  readonly exists: boolean
  /** The collection row of a collection, or the parent collection of an object; null for the virtual outbox. */
  readonly collection: VisibleCollection | null
  readonly object: StoredObject | null
  /** The principal a principal resource describes. */
  readonly principal?: DavPrincipal
  /** Reached through a mount in the user's own home. */
  readonly mount?: Mount
}

export const privilegesOf = (type: DavResourceType, rights: Rights | null): ReadonlySet<DavPrivilege> =>
  new Set(rights === null ? currentUserPrivileges(type, 'owner') : sharedPrivileges(type, rights))

/** The rights a non-owner holds on a home: the account template of its kind, `l` when it lists a collection there. */
async function homeRights(view: GroupwareView, kind: CollectionKind, signal: Cancellable): Promise<Rights> {
  const template = await view.accountRights(kind, signal)
  const listed = (await view.collections(kind, signal)).length > 0
  return unionRights(template, listed ? 'l' : '')
}

const gone = (err: unknown) => {
  if (err instanceof GroupwareError && err.code === 'GW_NO_COLLECTION') throw new DavError(404)
  throw err
}

/**
 * The resource a path names, or a 404. Collections and objects that do not exist come back with `exists: false` so
 * PUT and MKCOL can create them; an object whose collection is missing is a 409 (RFC 4918 §9.7.1). Another account
 * answers through the user's `GroupwareView`: what the user knows nothing of is a 404, exactly like a missing one.
 */
export async function resolve(req: DavRequest, path: DavPath, fields: ObjectFields = {}): Promise<Resource> {
  const href = davHref(path)
  const type = resourceType(path)
  const base = { path, href, type, exists: true, collection: null, object: null }
  if (path.type === 'root' || path.type === 'principals')
    return { ...base, kind: null, account: null, rights: null, privileges: privilegesOf(type, '') }
  const own = path.account === req.principal.account
  if (path.type === 'principal' || path.type === 'proxy') {
    // other principals are readable (attendee lookup, RFC 6638 §2.4.1); an unknown account is 404
    const principal = own ? req.principal : await req.principalOf(path.account)
    if (principal === null) throw new DavError(404)
    const rights = own ? null : ''
    return { ...base, kind: null, account: path.account, rights, privileges: privilegesOf(type, rights), principal }
  }
  const view = await req.store(path.account).catch(gone)
  const kind = path.kind
  const at = (rights: Rights | null) => ({
    ...base,
    kind,
    account: path.account,
    rights,
    privileges: privilegesOf(type, rights),
  })
  if (path.type === 'home') {
    if (own) return at(null)
    const rights = await homeRights(view, kind, req.signal)
    if (!hasAnyRight(rights, KNOWN_RIGHTS)) throw new DavError(404)
    return at(rights)
  }
  const template = own ? null : await view.accountRights(kind, req.signal)
  const name = path.type === 'collection' ? path.name : path.collection
  if (kind === 'calendar' && name === SCHEDULE_OUTBOX) {
    if (template !== null && !hasAnyRight(template, 'riw1')) throw new DavError(404)
    const outbox = { ...at(template), parentRights: template }
    if (path.type === 'collection') return outbox
    return { ...outbox, exists: false }
  }
  // the view answers its `VisibleCollection`
  let collection = (await view.collectionByName(kind, name, req.signal)) as VisibleCollection | null
  let mount: Mount | undefined
  if (collection === null && own) {
    mount = (await req.mounts(kind)).find((m) => m.name === name)
    if (mount) collection = mount.collection
  }
  if (collection === null && template !== null && !hasAnyRight(await homeRights(view, kind, req.signal), KNOWN_RIGHTS))
    throw new DavError(404)
  // the scheduling inbox of another account exists for it only with the template's `r` (DESIGN §1)
  if (collection?.role === 'inbox' && template !== null && !collection.myRights.includes('r')) throw new DavError(404)
  // the user's own collections carry the owner's fixed privileges; the read-only directory book its `lr`
  const rights = collection === null || (own && !mount && !isDirectoryBook(collection)) ? template : collection.myRights
  const found = {
    ...base,
    kind,
    account: mount?.account ?? path.account,
    rights,
    privileges: privilegesOf(type, rights),
    // the home of a known collection is known (`l` of DESIGN §1 "another's home")
    parentRights: template === null ? null : unionRights(template, collection === null ? '' : 'l'),
    collection,
    ...(mount && { mount }),
  }
  if (path.type === 'collection') return { ...found, exists: collection !== null }
  if (collection === null) return { ...found, exists: false }
  const store = mount ? await req.store(mount.account) : view
  let object: StoredObject | null = null
  // in a collection the user may not read, an object's absence is not told: the handler answers 403 first
  if (rights === null || rights.includes('r'))
    for await (const page of store.get(collection.id, [path.name], fields, req.signal)) object = page[0] ?? null
  return { ...found, object, exists: object !== null }
}

/** RFC 3744 §7.1.1: 403 with DAV:need-privileges naming the resource and privilege. */
export function needPrivileges(href: string, privilege: DavPrivilege): DavError {
  return new DavError(
    403,
    x(D('need-privileges'), {}, x(D('resource'), {}, x(D('href'), {}, href), x(D('privilege'), {}, x(privilege)))),
  )
}

export function requirePrivilege(r: Resource, privilege: DavPrivilege): void {
  if (!r.privileges.has(privilege)) throw needPrivileges(r.href, privilege)
}

/** The href and privileges of a resource's parent collection (bind/unbind, RFC 3744 §3.9–3.10). */
function parentOf(r: Resource): { href: string; privileges: ReadonlySet<DavPrivilege> } {
  const p = r.path
  if (p.type === 'object') {
    const parent: DavPath = { type: 'collection', kind: p.kind, account: p.account, name: p.collection }
    return { href: davHref(parent), privileges: privilegesOf(resourceType(parent), r.rights) }
  }
  const kind = r.kind as CollectionKind
  const home: DavPath = { type: 'home', kind, account: (p as { account: AccountId }).account }
  return { href: davHref(home), privileges: privilegesOf(resourceType(home), r.parentRights ?? null) }
}

export function requireParentPrivilege(r: Resource, privilege: DavPrivilege): void {
  const parent = parentOf(r)
  if (!parent.privileges.has(privilege)) throw needPrivileges(parent.href, privilege)
}

/** A member found while listing `parent` (PROPFIND Depth 1, REPORTs): no extra lookups. */
export function memberResource(
  parent: Resource,
  path: DavPath,
  collection: VisibleCollection | null,
  object: StoredObject | null = null,
): Resource {
  const type = resourceType(path)
  // a member collection carries its own rights; an object its collection's
  const rights =
    path.type === 'collection' && collection !== null && (parent.rights !== null || isDirectoryBook(collection))
      ? collection.myRights
      : parent.rights
  return {
    path,
    href: davHref(path),
    type,
    kind: parent.kind,
    account: parent.account,
    rights,
    privileges: privilegesOf(type, rights),
    exists: true,
    collection,
    object,
    ...(parent.mount && { mount: parent.mount }),
  }
}
