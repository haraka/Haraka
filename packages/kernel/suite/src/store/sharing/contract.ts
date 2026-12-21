import type {
  AccountId,
  BlobId,
  Cancellable,
  Grantee,
  MailboxId,
  Modseq,
  PrincipalId,
  Rights,
  ShareKind,
  TemplateKind,
  TenantId,
} from 'haraka/core'
import type { SendPermission, SendRight } from 'haraka/core/submission'
import { createServiceRef } from 'haraka/core'
import type {
  ApplyOptions,
  ApplyResult,
  CopyOp,
  FileNodeId,
  FileOp,
  FilesOrigin,
  FilesToken,
  FileStore,
  Page,
  Resolved,
  VisibleNode,
} from '#files'
import type {
  Collection,
  CollectionId,
  CollectionPatch,
  FreeBusyType,
  GroupwareOrigin,
  GroupwareStore,
  JSCalendarEvent,
  LocalDateTime,
  ObjectId,
  SyncToken,
} from '#groupware'
import type { AccountStore, ChangeOrigin } from '../account-store.ts'
import type { CopyResult } from '../driver.ts'
import type { AclEntry, MailboxInfo, UidSet } from '../model.ts'

/**
 * # Sharing: the single access-check layer (docs/reference/sharing.md §3)
 *
 * Every protocol (IMAP, POP3, JMAP, MCP through JMAP, DAV, Sieve, submission) opens accounts, its own included,
 * through `SharingService`. The views it returns have the `AccountStore` / `GroupwareStore` API and enforce the
 * actor's rights on every call, so no protocol re-implements a check:
 *
 * 1. **Truth.** Access decisions read only the owner's ACL of the object (and, for account-level operations, the
 *    account templates). The share index is for discovery; a stale index can hide or list an object, never grant it.
 * 2. **Unknown = absent.** An object the actor holds none of `KNOWN_RIGHTS` on answers exactly as a missing one
 *    (`STORE_NO_MAILBOX`, `GW_NO_COLLECTION`/`GW_NO_OBJECT`). A known object without the right answers
 *    `STORE_NO_PERMISSION` / `GW_NO_PERMISSION`.
 * 3. **Freshness.** Rights are evaluated per call; a cache keyed by the object's ACL change is allowed. Group
 *    memberships are re-read at most `sharing.ini membership_ttl` seconds apart.
 * 4. **Tenants.** A principal of another tenant has no rights, whatever an ACL says; `anyone` means the owner's tenant.
 * 5. **Flags.** STORE, APPEND and COPY keep only the flags the actor may set (RFC 4314 §4); a STORE that may set none
 *    of them rejects with `STORE_NO_PERMISSION`.
 * 6. **Per-user state.** \Seen (unless the account's seen mode is `shared`), subscriptions, /private metadata, per-user
 *    calendar properties and alerts belong to the actor; the owner's are the base values.
 */

/** A principal as sharing needs it. `haraka-suite/auth`'s `Principal` is assignable. */
export interface SharingPrincipal {
  readonly id: PrincipalId
  readonly kind: 'individual' | 'group' | 'list' | 'shared' | 'resource' | 'domain' | 'tenant'
  readonly name: string
  readonly displayName?: string
  readonly emails: readonly string[]
  readonly account: AccountId | null
  readonly tenant: TenantId | null
  readonly disabled: boolean
  /** Admin scopes (`haraka-suite/auth` `PrincipalRole`): `SharingService.actor` derives `Actor.admin` from them. */
  readonly roles?: readonly ('operator' | 'tenant-admin')[]
}

/** The directory as sharing reads it; `haraka-suite/auth` provides one over its `DirectoryBackend`. */
export interface PrincipalResolver {
  principal(id: PrincipalId, signal?: Cancellable): Promise<SharingPrincipal | null>
  byAccount(account: AccountId, signal?: Cancellable): Promise<SharingPrincipal | null>
  /** A login, an address, or `$name` for a group: IMAP SETACL identifiers and DAV `mailto:` hrefs. */
  lookup(name: string, signal?: Cancellable): Promise<SharingPrincipal | null>
  /** Every group `id` is in, transitively, nested at most 8 deep. */
  groupsOf(id: PrincipalId, signal?: Cancellable): Promise<readonly PrincipalId[]>
  /** Principals of one tenant: JMAP Principal/query, the share dialogs. */
  search(
    query: {
      readonly tenant: TenantId | null
      readonly text?: string
      readonly kinds?: readonly SharingPrincipal['kind'][]
      readonly limit: number
      readonly after?: string
    },
    signal?: Cancellable,
  ): Promise<{ readonly items: readonly SharingPrincipal[]; readonly next: string | null }>
  /** A caller that stops before `next` is null ends the search, so the directory frees what it holds. */
  endSearch?(cursor: string): void
}

/** Who is acting. Built once per session from its `AuthIdentity`. */
export interface Actor {
  readonly principal: PrincipalId
  /** The actor's own account; null for principals without one (an operator using the admin API). */
  readonly account: AccountId | null
  readonly tenant: TenantId | null
  /**
   * Admin API callers may change the sharing settings and grants of accounts in their scope (operator: all,
   * tenant-admin: its tenant). It gives them no access to the data.
   */
  readonly admin: 'operator' | 'tenant-admin' | null
}

/**
 * An account-wide grant: delegation, or a shared account's team. Each kind's rights are a template: setting it writes
 * the grantee's entry on every existing object of that kind, and objects created later copy it. Removing a kind removes
 * the grantee's entries on every object of that kind. Account-level operations read the template itself: `k` creates
 * top-level mailboxes and collections; on calendars `1`, `iw` and `r` give the owner's outbox schedule-send-reply,
 * -invite and -freebusy.
 */
export interface AccountShare {
  readonly grantee: Grantee
  readonly rights: { readonly [K in TemplateKind]?: Rights }
  readonly send: SendRight | null
}

export interface AccountSharingSettings {
  /**
   * `per-user`: every principal but the owner keeps its own \Seen (RFC 4314 `s`); the default for individual accounts.
   * `shared`: one \Seen for everyone, the owner's; the default for shared accounts (a team inbox's "unread").
   */
  readonly seen: 'per-user' | 'shared'
}

/** An account the actor can see something in. */
export interface AccessibleAccount {
  readonly account: AccountId
  readonly owner: SharingPrincipal
  /** RFC 2342: the actor's own, another user's (IMAP "Other Users"), or a shared principal's ("Shared Folders"). */
  readonly namespace: 'personal' | 'other' | 'shared'
  /** Kinds with at least one object the actor knows. */
  readonly kinds: readonly ShareKind[]
  /** At least one subscribed object: the JMAP session lists only these and the actor's own (RFC 9670 §1.4). */
  readonly subscribed: boolean
  readonly send: SendRight | null
  /** The account template holds `k` for the kind (JMAP mayCreateTopLevelMailbox, mayCreateCalendar). */
  readonly mayCreate: { readonly [K in ShareKind]: boolean }
  /** No known object grants anything beyond `lrs0` (JMAP `isReadOnly`). */
  readonly readOnly: boolean
}

/** A mailbox as the actor sees it. `subscribed` is the actor's own subscription. */
export interface VisibleMailbox extends MailboxInfo {
  readonly myRights: Rights
}

/**
 * One account's mail as `actor` sees it. `mailboxes()` lists the mailboxes holding `l`; `getAcl` needs `a` and
 * answers with `Grantee` identifiers; `setAcl` applies `checkGrant` and writes `ShareEvent`s and the share index;
 * `myRights` answers '' for an unknown mailbox instead of rejecting, so protocols can map it.
 */
export interface MailView extends AccountStore {
  readonly actor: Actor
  readonly owner: SharingPrincipal
  readonly isOwner: boolean
  readonly settings: AccountSharingSettings
  mailboxes(signal?: Cancellable): Promise<readonly VisibleMailbox[]>
  myRights(mailbox: MailboxId, signal?: Cancellable): Promise<Rights>
  /**
   * The mailbox named `name` when the actor knows it (one of `KNOWN_RIGHTS`, RFC 4314 §4: `r`, `i`, `k`, `x` or `a`
   * without `l` still SELECT, APPEND, MYRIGHTS); the owner: any existing mailbox. Null otherwise, as for a missing one.
   */
  find(name: string, signal?: Cancellable): Promise<VisibleMailbox | null>
  /**
   * Sieve `fileinto` and delivery into another's mailbox: the mailbox named `name` when the actor holds `p`
   * on it, which alone does not make it listed or known; else null. Then `append` with origin `deliver` needs `p`.
   */
  postTarget(name: string, signal?: Cancellable): Promise<MailboxId | null>
  /**
   * COPY/MOVE across accounts and JMAP Email/copy: messages of `from` in `source` into `to` here, keeping the blobs (no
   * byte copy). Needs `r` there (`te` too for a move) and `i` here; flags as rule 5. Not atomic across the two
   * accounts: a move appends here first and expunges there after.
   */
  copyFrom(
    source: MailView,
    from: MailboxId,
    uids: UidSet,
    to: MailboxId,
    move: boolean,
    origin: ChangeOrigin,
    signal?: Cancellable,
  ): Promise<CopyResult>
}

/** jmap-calendars §4.3: calendar properties each sharee keeps for itself; the owner's live on the collection. */
export interface PerUserCollection {
  readonly displayName?: string
  readonly color?: string | null
  readonly sortOrder?: number
  readonly isSubscribed?: boolean
  readonly isVisible?: boolean
  readonly timeZone?: Collection['timeZone']
  readonly includeInAvailability?: Collection['includeInAvailability']
  readonly defaultAlertsWithTime?: Collection['defaultAlertsWithTime']
  readonly defaultAlertsWithoutTime?: Collection['defaultAlertsWithoutTime']
  /**
   * WebDAV dead properties the sharee set (its client's own state, e.g. Apple's): over the owner's, by name. A patch
   * names only the properties it changes; null removes the sharee's value.
   */
  readonly deadProperties?: Collection['deadProperties']
}

/** jmap-calendars §5.4: per-user event properties, for the event and per recurrence id. */
export interface PerUserEvent extends Pick<JSCalendarEvent, 'keywords' | 'color' | 'freeBusyStatus' | 'alerts'> {
  readonly useDefaultAlerts?: boolean
  readonly overrides?: {
    readonly [recurrenceId: LocalDateTime]: Pick<JSCalendarEvent, 'keywords' | 'color' | 'freeBusyStatus' | 'alerts'>
  }
  /** The last per-user write; JMAP `updated` is the later of this and the event's. */
  readonly updated?: string
}

/** A calendar or address book as the actor sees it: its per-user values already merged into the `Collection` fields. */
export interface VisibleCollection extends Collection {
  readonly myRights: Rights
  /** The ACL, for actors holding `a`; null otherwise (JMAP `shareWith` null, no DAV:invite). */
  readonly acl: readonly AclEntry[] | null
}

/**
 * One account's calendars and address books as `actor` sees it. Writes check rights (DESIGN §1 table); `put` by a
 * non-owner whose change touches only per-user properties goes to `setPerUser` and needs `s`. `updateCollection`
 * stores per-user fields (`PerUserCollection`) for a non-owner without any right; other fields need `x`.
 */
export interface GroupwareView extends GroupwareStore {
  readonly actor: Actor
  readonly owner: SharingPrincipal
  readonly isOwner: boolean
  collections(kind: Collection['kind'], signal?: Cancellable): Promise<readonly VisibleCollection[]>
  collection(id: CollectionId, signal?: Cancellable): Promise<VisibleCollection>
  /**
   * The actor's account-level rights of a kind (the union of the account templates naming it): `k` creates
   * collections; on calendars `r` opens the scheduling inbox, `iw` sends invitations and `1` replies as the owner.
   */
  accountRights(kind: Collection['kind'], signal?: Cancellable): Promise<Rights>
  getAcl(collection: CollectionId, signal?: Cancellable): Promise<readonly AclEntry[]>
  setAcl(
    collection: CollectionId,
    entry: AclEntry | { readonly identifier: string; readonly rights: null },
    origin: GroupwareOrigin,
    signal?: Cancellable,
  ): Promise<SyncToken>
  /**
   * Busy time of the owner's calendars whose free/busy the actor may read (`0`) and the owner counts
   * (`includeInAvailability` not `none`), overlapping `range`: JMAP Principal/getAvailability, CalDAV free-busy.
   * Reveals no event content. `maskUid`: the event with this UID counts as free (Apple's X-CALENDARSERVER-MASK-UID: the
   * event being scheduled is no conflict with itself). A range outside an object's index window is answered by expanding
   * its recurrence; past `FREEBUSY_MAX_INSTANCES` instances in the range the event is busy for all of it.
   */
  freeBusy(
    range: { readonly start: number; readonly end: number },
    signal?: Cancellable,
    maskUid?: string,
  ): Promise<readonly { readonly start: number; readonly end: number; readonly freeBusy: FreeBusyType }[]>
  /** The actor's per-user data for these objects (the owner's are in the objects). */
  perUser(ids: readonly ObjectId[], signal?: Cancellable): Promise<ReadonlyMap<ObjectId, PerUserEvent>>
  setPerUser(id: ObjectId, data: PerUserEvent | null, origin: GroupwareOrigin, signal?: Cancellable): Promise<SyncToken>
}

/** An ACL change in the same batch as other file ops (JMAP /set renames and shares in one commit). Needs `a`; `checkGrant` applies. */
export type FilesAclOp = {
  readonly op: 'acl'
  readonly id: FileNodeId
  readonly entry: AclEntry | { readonly identifier: string; readonly rights: null }
}

/**
 * One account's files as an actor sees them: the `FileStore` API with the rights of CORE.md §5.2 enforced on every call,
 * so no adapter checks one. Rights of a directory are the union of the entries naming the actor on it and on every
 * ancestor; a file has its parent's. The reads return `VisibleNode`s and leave out what the actor cannot discover; an
 * ancestor of a share is returned `redacted`. `root` and `trashRoot` answer FILES_NO_NODE for a non-owner without a right
 * there. Permanent `destroy`, `restore`, role changes and everything in the owner's Trash are the owner's; a sharee's
 * `trash` and `destroy` move to the owner's Trash.
 */
export interface FilesView extends FileStore {
  readonly actor: Actor
  readonly owner: SharingPrincipal
  readonly isOwner: boolean
  root(signal?: Cancellable): Promise<VisibleNode>
  trashRoot(signal?: Cancellable): Promise<VisibleNode>
  get(ids: readonly FileNodeId[], signal?: Cancellable): Promise<readonly VisibleNode[]>
  child(parent: FileNodeId, name: string, signal?: Cancellable): Promise<VisibleNode | null>
  list(
    parent: FileNodeId,
    page: { readonly after?: string; readonly limit: number },
    signal?: Cancellable,
  ): Promise<Page<VisibleNode>>
  resolve(from: FileNodeId, segments: readonly string[], signal?: Cancellable): Promise<Resolved<VisibleNode>>
  ancestors(id: FileNodeId, signal?: Cancellable): Promise<readonly VisibleNode[]>
  nodesByBlob(blob: BlobId, limit: number, signal?: Cancellable): Promise<readonly VisibleNode[]>
  apply(ops: readonly (FileOp | FilesAclOp)[], opts: ApplyOptions): Promise<ApplyResult>
  /** '' when the actor knows nothing about the node (it answers as missing everywhere). */
  myRights(id: FileNodeId, signal?: Cancellable): Promise<Rights>
  /** Needs `a`. */
  getAcl(dir: FileNodeId, signal?: Cancellable): Promise<readonly AclEntry[]>
  setAcl(
    dir: FileNodeId,
    entry: AclEntry | { readonly identifier: string; readonly rights: null },
    origin: FilesOrigin,
    signal?: Cancellable,
  ): Promise<FilesToken>
  /** The actor's own subscription: JMAP `isSubscribed`, the webmail's "Shared with me" list. */
  setSubscribed(dir: FileNodeId, subscribed: boolean, signal?: Cancellable): Promise<void>
  /** Directories the actor reaches here through ACLs (the tops of its shares), with its rights and subscription. */
  shares(signal?: Cancellable): Promise<readonly SharedFolder[]>
  /**
   * Copies nodes of `source`, another account's view, into this account in one commit: `r` on the source nodes (subtrees
   * the actor may not read are skipped), `i` on the targets. Blobs are shared, not copied. A move across accounts is
   * `copyFrom` and then `destroy` on the source; it is not atomic.
   */
  copyFrom(source: FilesView, items: readonly CopyOp[], opts: ApplyOptions): Promise<ApplyResult>
}

export interface SharedFolder {
  readonly account: AccountId
  readonly owner: SharingPrincipal
  readonly node: FileNodeId
  readonly name: string
  readonly rights: Rights
  readonly subscribed: boolean
}

/** A change to the actor's access, kept in the grantee's own account: the source of JMAP ShareNotification (RFC 9670 §3). */
export interface ShareEvent {
  readonly id: string
  readonly at: number
  readonly changedBy: { readonly principal: PrincipalId | null; readonly name: string; readonly email: string | null }
  readonly kind: ShareKind
  readonly account: AccountId
  /** The MailboxId or CollectionId. */
  readonly object: string
  /** The object's name when the event was written. */
  readonly name: string
  /** Null: no access before (a new share) or after (a revocation). */
  readonly oldRights: Rights | null
  readonly newRights: Rights | null
}

export interface SharingService {
  /** The actor of an authenticated session; `admin` from the principal's roles. */
  actor(principal: PrincipalId, signal?: Cancellable): Promise<Actor>
  /** Throws `STORE_NO_MAILBOX` when the actor knows nothing in the account (rule 2). */
  openMail(actor: Actor, account: AccountId, signal?: Cancellable): Promise<MailView>
  /** Throws `GW_NO_COLLECTION` when the actor knows no calendar or address book there. */
  openGroupware(actor: Actor, account: AccountId, signal?: Cancellable): Promise<GroupwareView>
  /**
   * Throws `FILES_NO_NODE` when the actor knows no directory in the account, or files are not configured. The owner's
   * view creates the account's root and Trash on first use.
   */
  openFiles(actor: Actor, account: AccountId, signal?: Cancellable): Promise<FilesView>
  /** The actor's shared directories in every account that shares files with it, with its rights and subscription. */
  sharedFolders(actor: Actor, signal?: Cancellable): Promise<readonly SharedFolder[]>
  /** The actor's own account first, then the others by owner name. */
  accounts(actor: Actor, signal?: Cancellable): Promise<readonly AccessibleAccount[]>
  /** Owner or admin only. */
  accountShares(
    actor: Actor,
    account: AccountId,
    signal?: Cancellable,
  ): Promise<{ readonly shares: readonly AccountShare[]; readonly settings: AccountSharingSettings }>
  setAccountShare(
    actor: Actor,
    account: AccountId,
    share: AccountShare | { readonly grantee: Grantee; readonly remove: true },
    signal?: Cancellable,
  ): Promise<void>
  setAccountSettings(
    actor: Actor,
    account: AccountId,
    settings: AccountSharingSettings,
    signal?: Cancellable,
  ): Promise<void>
  /**
   * A grantee from protocol text: a login, an address, `$group`, `anyone` (`authenticated` is read as `anyone`), a DAV
   * principal href. Null when unknown, in another tenant, or not shareable (shared, list, domain and tenant
   * principals): one answer for all, so principals cannot be enumerated.
   */
  resolveGrantee(actor: Actor, text: string, signal?: Cancellable): Promise<Grantee | null>
  /** The text protocols show for a grantee: the login, `$name` for a group, `anyone`; null for a deleted principal. */
  granteeName(grantee: Grantee, signal?: Cancellable): Promise<string | null>
  /** Submission (SMTP, JMAP EmailSubmission, iMIP from a delegate): may the actor send with this From address? */
  sendAs(actor: Actor, address: string, signal?: Cancellable): Promise<SendPermission>
  shareEvents(actor: Actor, signal?: Cancellable): Promise<readonly ShareEvent[]>
  dismissShareEvents(actor: Actor, ids: readonly string[], signal?: Cancellable): Promise<void>
  /** Fires when the actor's set of accessible accounts or objects may have changed (grants to it, its groups, anyone). */
  watchAccess(actor: Actor, listener: () => void, signal?: Cancellable): () => void
  /** Removes a deleted principal's entries from every ACL and template that names it, and its index rows. */
  forgetPrincipal(principal: PrincipalId, signal?: Cancellable): Promise<void>
  /**
   * Before the directory deletes a principal: deletes its account (mail with its search index and Sieve scripts,
   * groupware, the shares it granted, their index rows and subscriptions; `StoreService.gc` frees the blobs), then
   * `forgetPrincipal`. A legal hold on the account refuses with `STORE_CANNOT` before anything is removed. Repeatable.
   * `principal` null: an orphan, an account whose principal the directory no longer has.
   */
  deletePrincipal(principal: PrincipalId | null, account: AccountId | null, signal?: Cancellable): Promise<void>
  /**
   * `haraka store verify`: the share index of these accounts against their ACLs and templates, which are the
   * truth. A crash between an ACL commit and its index write leaves a difference; `repair` rewrites those rows.
   */
  verifyIndex(accounts: readonly AccountId[], repair: boolean, signal?: Cancellable): Promise<IndexReport>
}

/** What `verifyIndex` found: one problem per object whose index rows differ from its ACL. */
export interface IndexReport {
  readonly problems: readonly {
    readonly account: AccountId
    readonly kind: ShareIndexEntry['kind']
    readonly object: string
    readonly detail: 'missing' | 'stale' | 'rights'
  }[]
  readonly repaired: boolean
}

export const sharingServiceRef = createServiceRef<SharingService>('store.sharing')

/** One row of the share index: grantee → object. Derived from the ACLs; `haraka store verify` rebuilds it. */
export interface ShareIndexEntry {
  readonly grantee: Grantee
  readonly tenant: TenantId | null
  readonly account: AccountId
  /** `account` rows mirror an `AccountShare`. */
  readonly kind: ShareKind | 'account'
  /** MailboxId or CollectionId; '' for `account` rows. */
  readonly object: string
  readonly rights: Rights
}

/** The global reverse index (one per installation, not per account): what can this principal see? */
export interface ShareIndexDriver {
  /** Rows naming one of `grantees`; `anyone` rows only of `tenant`. */
  find(grantees: readonly Grantee[], tenant: TenantId | null, signal?: Cancellable): Promise<readonly ShareIndexEntry[]>
  /** Replaces one object's rows after its ACL changed; idempotent. */
  replace(
    account: AccountId,
    kind: ShareIndexEntry['kind'],
    object: string,
    rows: readonly Omit<ShareIndexEntry, 'account' | 'kind' | 'object'>[],
    signal?: Cancellable,
  ): Promise<void>
  entriesOf(account: AccountId, signal?: Cancellable): Promise<readonly ShareIndexEntry[]>
  removeAccount(account: AccountId, signal?: Cancellable): Promise<void>
  removeGrantee(grantee: Grantee, signal?: Cancellable): Promise<void>
  /** Counts the principal's subscriptions per owner account (RFC 9670 §1.4 session list). */
  setSubscribed(principal: PrincipalId, account: AccountId, count: number, signal?: Cancellable): Promise<void>
  subscribedAccounts(principal: PrincipalId, signal?: Cancellable): Promise<readonly AccountId[]>
  close(): Promise<void>
}

/**
 * The per-account sharing rows each driver keeps in the account's own storage and commits (so backup, export and
 * account deletion carry them). Mailbox ACLs stay on `AccountDriver.getAcl/setAcl`; per-user \Seen, subscriptions and
 * /private metadata come from `MailStoreDriver.open(account, signal, { perUser })`. Changes enter the account's change
 * log (mail MODSEQ or groupware token), so JMAP state, IMAP MODSEQ and DAV sync tokens move with them.
 */
export interface AccountSharingDriver {
  readonly account: AccountId
  shares(
    signal?: Cancellable,
  ): Promise<{ readonly shares: readonly AccountShare[]; readonly settings: AccountSharingSettings | null }>
  setShare(
    share: AccountShare | { readonly grantee: Grantee; readonly remove: true },
    signal?: Cancellable,
  ): Promise<Modseq>
  setSettings(settings: AccountSharingSettings, signal?: Cancellable): Promise<Modseq>
  collectionAcl(collection: CollectionId, signal?: Cancellable): Promise<readonly AclEntry[]>
  setCollectionAcl(
    collection: CollectionId,
    entry: AclEntry | { readonly identifier: string; readonly rights: null },
    signal?: Cancellable,
  ): Promise<SyncToken>
  /** A sharee's per-user collection values (the owner's are on the collection). */
  perUserCollections(
    principal: PrincipalId,
    signal?: Cancellable,
  ): Promise<ReadonlyMap<CollectionId, PerUserCollection>>
  setPerUserCollection(
    principal: PrincipalId,
    collection: CollectionId,
    patch: PerUserCollection | null,
    signal?: Cancellable,
  ): Promise<SyncToken>
  perUserEvents(
    principal: PrincipalId,
    ids: readonly ObjectId[],
    signal?: Cancellable,
  ): Promise<ReadonlyMap<ObjectId, PerUserEvent>>
  setPerUserEvent(
    principal: PrincipalId,
    id: ObjectId,
    data: PerUserEvent | null,
    signal?: Cancellable,
  ): Promise<SyncToken>
  /** A deleted principal: its entries, templates and per-user rows. */
  forget(principal: PrincipalId, signal?: Cancellable): Promise<void>
  /** The ShareEvents kept for this account's owner (`SharingService.shareEvents`), oldest first. */
  shareEvents(signal?: Cancellable): Promise<readonly ShareEvent[]>
  /** Adds and removes ShareEvents in one commit. */
  putShareEvents(add: readonly ShareEvent[], remove: readonly string[], signal?: Cancellable): Promise<void>
}

/** What a store driver package provides for sharing (registered next to its mail driver). */
export interface SharingDriver {
  readonly name: string
  open(account: AccountId, signal?: Cancellable): Promise<AccountSharingDriver>
  readonly index: ShareIndexDriver
}

/** `CollectionPatch` keys a non-owner sets on its own copy (`PerUserCollection`); the rest needs `x`. */
export const PER_USER_COLLECTION_FIELDS = [
  'displayName',
  'color',
  'sortOrder',
  'isSubscribed',
  'isVisible',
  'timeZone',
  'includeInAvailability',
  'defaultAlertsWithTime',
  'defaultAlertsWithoutTime',
  'deadProperties',
] as const satisfies readonly (keyof CollectionPatch & keyof PerUserCollection)[]
