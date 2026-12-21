import type {
  AccountId,
  Cancellable,
  Grantee,
  PrincipalId,
  Rights,
  ShareKind,
  TemplateKind,
  TenantId,
} from 'haraka/core'
import {
  checkGrant,
  effectiveRights,
  hasRights,
  minusRights,
  normalizeRights,
  SUPPORTED_RIGHTS,
  unionRights,
} from 'haraka/core'
import type { SendRight } from 'haraka/core/submission'
import type { CollectionId } from '#groupware'
import type { AccountStore, AppendInput } from '../account-store.ts'
import type { AclEntry } from '../model.ts'
import type { Notifier } from '../notifier.ts'
import type {
  AccountShare,
  AccountSharingDriver,
  AccountSharingSettings,
  Actor,
  PrincipalResolver,
  ShareEvent,
  ShareIndexDriver,
  SharingDriver,
  SharingPrincipal,
} from './contract.ts'

/** `store.ini [sharing]` as the service uses it (docs/reference/sharing.md "Config"). */
export interface SharingConfig {
  readonly enabled: boolean
  /** Milliseconds a cached group membership is trusted. */
  readonly membershipTtl: number
  readonly maxGrants: number
  readonly usersMayShareWithAnyone: boolean
  readonly freebusy: 'tenant' | 'none'
}

export const DEFAULT_SHARING_CONFIG: SharingConfig = {
  enabled: true,
  membershipTtl: 60_000,
  maxGrants: 100,
  usersMayShareWithAnyone: false,
  freebusy: 'tenant',
}

/** Who acts on which account, resolved once per view. */
export interface Ctx {
  readonly actor: Actor
  readonly account: AccountId
  readonly owner: SharingPrincipal
  readonly isOwner: boolean
  /** The actor's own principal, for its addresses (organizer checks, ShareEvent `changedBy`). */
  readonly self: SharingPrincipal
  /** The actor's groups; `SharingCore.refresh` re-reads them once `membership_ttl` passed. */
  groups: readonly PrincipalId[]
}

/** The refusals of one store: mail (`StoreError`) or groupware (`GroupwareError`). */
export interface Refusals {
  hidden(what: string): Error
  denied(what: string): Error
  cannot(what: string): Error
  limit(what: string): Error
}

/** One object whose ACL a grant changes. */
export interface GrantTarget {
  readonly kind: ShareKind
  readonly object: string
  readonly name: string
  readonly acl: readonly AclEntry[]
  write(entry: AclEntry | { readonly identifier: string; readonly rights: null }): Promise<void>
  /** A direct grant of `l` to an individual subscribes it. */
  subscribe(principal: PrincipalId): Promise<void>
}

/** `k` in a calendar or address book template creates collections; on a collection it means nothing (DESIGN §1). */
export const onCollection = (rights: Rights | null): Rights | null => (rights && minusRights(rights, 'k')) || null

/** The access channel of a grantee on the notifier: its own key, a group's, or `anyone` of a tenant. */
export const accessKey = (grantee: Grantee, tenant: TenantId | null) =>
  (grantee === 'anyone' ? `access:anyone@${tenant ?? ''}` : `access:${grantee}`) as AccountId

/** A beacon on an access channel (`accessKey`): no mail account. */
export const isAccessKey = (account: AccountId) => account.startsWith('access:')

const aclRights = (kind: ShareKind, acl: readonly AclEntry[], grantee: string) =>
  normalizeRights(kind, acl.find((e) => e.identifier === grantee)?.rights ?? '')

/** What the service lends the core: opening stores and walking every object of an account. */
export interface SharingHooks {
  /** The owner's first open creates its account, as `GroupwareService.open` does (DAV and JMAP rely on it). */
  ensureAccount(account: AccountId, signal?: Cancellable): Promise<void>
  /** Whether the account exists in the store; a sharee never creates one. */
  exists(account: AccountId, signal?: Cancellable): Promise<boolean>
  /** The account opened with a principal's per-user state. */
  openFor(account: AccountId, principal: PrincipalId, signal?: Cancellable): Promise<AccountStore>
  /** The principal's subscribed objects in an account, into the index (RFC 9670 §1.4 session list). */
  recount(principal: PrincipalId, account: AccountId, signal?: Cancellable): Promise<void>
  /** Writes a template's entry for `grantee` on every object of a kind (null removes it). */
  applyTemplate(
    ctx: Ctx,
    grantee: Grantee,
    kind: TemplateKind,
    rights: Rights | null,
    signal?: Cancellable,
  ): Promise<void>
  /** `SharingServiceOptions.othersWrite`. */
  readonly othersWrite?: OthersWrite
}

/**
 * A message one user writes into another's account (append, replace, copy in; never a delivery), before it is stored:
 * the input to store, written to `store`. The suite renames there what only the server may write (RFC 8601 §5
 * Authentication-Results).
 */
export type OthersWrite = (message: AppendInput, store: AccountStore, signal?: Cancellable) => Promise<AppendInput>

/** The shared machinery of the service and its views. */
export class SharingCore {
  readonly config: SharingConfig
  readonly principals: PrincipalResolver
  readonly driver: SharingDriver
  readonly notifier: Notifier
  readonly now: () => number
  readonly newId: () => string
  readonly hooks: SharingHooks
  readonly #memberships = new Map<PrincipalId, { readonly at: number; readonly groups: readonly PrincipalId[] }>()
  readonly #prepared = new Set<AccountId>()

  constructor(opts: {
    readonly config: SharingConfig
    readonly principals: PrincipalResolver
    readonly driver: SharingDriver
    readonly notifier: Notifier
    readonly now: () => number
    readonly newId: () => string
    readonly hooks: SharingHooks
  }) {
    this.hooks = opts.hooks
    this.config = opts.config
    this.principals = opts.principals
    this.driver = opts.driver
    this.notifier = opts.notifier
    this.now = opts.now
    this.newId = opts.newId
  }

  get index(): ShareIndexDriver {
    return this.driver.index
  }

  /** Memberships are re-read at most `membershipTtl` apart. */
  async groupsOf(principal: PrincipalId, signal?: Cancellable): Promise<readonly PrincipalId[]> {
    const cached = this.#memberships.get(principal)
    if (cached && this.now() - cached.at < this.config.membershipTtl) return cached.groups
    const groups = await this.principals.groupsOf(principal, signal)
    this.#memberships.set(principal, { at: this.now(), groups })
    return groups
  }

  /** `creates`: a non-owner who, like the owner, creates the account when it is missing (an admin managing it). */
  async context(
    actor: Actor,
    account: AccountId,
    hidden: () => Error,
    signal?: Cancellable,
    creates?: (owner: SharingPrincipal) => boolean,
  ): Promise<Ctx> {
    const owner = await this.principals.byAccount(account, signal)
    const isOwner = owner?.id === actor.principal
    const self = isOwner ? owner : await this.principals.principal(actor.principal, signal)
    if (!owner || !self) throw hidden()
    if (isOwner || creates?.(owner)) await this.hooks.ensureAccount(account, signal)
    // a missing account answers as one without rights
    else if (!(await this.hooks.exists(account, signal))) throw hidden()
    await this.prepare(account, owner, signal)
    return {
      actor,
      account,
      owner,
      isOwner,
      self,
      groups: isOwner ? [] : await this.groupsOf(actor.principal, signal),
    }
  }

  /** Called before every rights decision of a view, so a membership change applies within `membership_ttl`. */
  async refresh(ctx: Ctx, signal?: Cancellable): Promise<void> {
    if (!ctx.isOwner) ctx.groups = await this.groupsOf(ctx.actor.principal, signal)
  }

  /** Rule 4: another tenant, or sharing switched off, sees nothing. */
  reaches(ctx: Ctx): boolean {
    return ctx.isOwner || (this.config.enabled && ctx.owner.tenant === ctx.actor.tenant)
  }

  /**
   * A non-owner's rights on one object. The views answer the owner's themselves, and exist only for actors the
   * owner's account `reaches`; `accounts` filters other tenants first.
   */
  rights(kind: ShareKind, acl: readonly AclEntry[], ctx: Ctx): Rights {
    const grants = acl.map((e) => ({ grantee: e.identifier as Grantee, rights: e.rights }))
    return effectiveRights(kind, grants, { principal: ctx.actor.principal, groups: ctx.groups, isOwner: false })
  }

  #names(ctx: Ctx, share: AccountShare): boolean {
    return share.grantee === 'anyone' || share.grantee === ctx.actor.principal || ctx.groups.includes(share.grantee)
  }

  /** The actor's account-level rights of a kind: the union of the templates naming it. Callers check `reaches`. */
  template(kind: TemplateKind, shares: readonly AccountShare[], ctx: Ctx): Rights {
    if (ctx.isOwner) return SUPPORTED_RIGHTS[kind]
    return normalizeRights(
      kind,
      unionRights(...shares.filter((s) => this.#names(ctx, s)).map((s) => s.rights[kind] ?? '')),
    )
  }

  /** Callers check `reaches`. */
  sendRight(shares: readonly AccountShare[], ctx: Ctx): SendRight | null {
    const mine = shares.filter((s) => this.#names(ctx, s)).map((s) => s.send)
    return mine.includes('as') ? 'as' : mine.includes('on-behalf') ? 'on-behalf' : null
  }

  async sharing(account: AccountId, signal?: Cancellable): Promise<AccountSharingDriver> {
    return this.driver.open(account, signal)
  }

  defaultSettings(owner: SharingPrincipal): AccountSharingSettings {
    return { seen: owner.kind === 'shared' ? 'shared' : 'per-user' }
  }

  /** `prepare` wrote the row before any view or admin call reads it. */
  async settings(account: AccountId, signal?: Cancellable): Promise<AccountSharingSettings> {
    return (await (await this.sharing(account, signal)).shares(signal)).settings as AccountSharingSettings
  }

  /**
   * Once per account: free/busy for the tenant with `freebusy = tenant`, then the settings row. The row goes last: an
   * account without it is prepared again, and every step before it may run twice.
   */
  async prepare(account: AccountId, owner: SharingPrincipal, signal?: Cancellable): Promise<void> {
    if (this.#prepared.has(account)) return
    const sd = await this.sharing(account, signal)
    if ((await sd.shares(signal)).settings === null) {
      if (this.config.freebusy === 'tenant') {
        const share: AccountShare = { grantee: 'anyone', rights: { calendar: '0' }, send: null }
        await sd.setShare(share, signal)
        const ctx = { actor: systemActor(owner), account, owner, isOwner: true, self: owner, groups: [] }
        await this.hooks.applyTemplate(ctx, 'anyone', 'calendar', '0', signal)
        await this.indexShares(account, owner.tenant, signal)
      }
      await sd.setSettings(this.defaultSettings(owner), signal)
    }
    this.#prepared.add(account)
  }

  /** The account rows of the index mirror the account shares. */
  async indexShares(account: AccountId, tenant: TenantId | null, signal?: Cancellable): Promise<void> {
    const { shares } = await (await this.sharing(account, signal)).shares(signal)
    await this.index.replace(
      account,
      'account',
      '',
      shares.map((s) => ({ grantee: s.grantee, tenant, rights: unionRights(...Object.values(s.rights)) })),
      signal,
    )
  }

  /** Who may be named. One refusal for unknown, foreign, disabled and non-target principals. */
  async checkTarget(ctx: Ctx, grantee: Grantee, refuse: Refusals, signal?: Cancellable): Promise<void> {
    // a list's account holds its archive: an entry naming the list itself reaches its members, as a group's does
    const ownList = grantee === ctx.owner.id && ctx.owner.kind === 'list'
    if (grantee === ctx.owner.id && !ownList) throw refuse.cannot("the owner's rights cannot change")
    if (grantee === 'anyone') {
      if (ctx.actor.admin === null && !this.config.usersMayShareWithAnyone)
        throw refuse.denied('sharing with anyone is not allowed')
      return
    }
    const p = await this.principals.principal(grantee, signal)
    if (
      !p ||
      p.disabled ||
      !(ownList || p.kind === 'individual' || p.kind === 'group') ||
      p.tenant !== ctx.owner.tenant
    )
      throw refuse.denied('not a share target')
  }

  /**
   * The grant rules (`max_grants`) for one ACL entry: `actorRights` are what the actor holds on the object. Removing
   * needs only `a`. Returns what to write.
   */
  async checkEntry(
    ctx: Ctx,
    target: GrantTarget,
    entry: AclEntry | { readonly identifier: string; readonly rights: null },
    actorRights: Rights,
    refuse: Refusals,
    signal?: Cancellable,
  ): Promise<{ readonly grantee: Grantee; readonly after: Rights }> {
    const grantee = entry.identifier as Grantee
    const after = entry.rights === null ? '' : normalizeRights(target.kind, entry.rights)
    if (after !== '' || grantee === ctx.owner.id) await this.checkTarget(ctx, grantee, refuse, signal)
    const before = aclRights(target.kind, target.acl, grantee)
    const check = checkGrant(actorRights, ctx.isOwner, before, after)
    if (!check.ok) throw refuse.denied(`granting needs ${check.missing}`)
    const known = target.acl.some((e) => e.identifier === grantee)
    if (after && !known && target.acl.length >= this.config.maxGrants)
      throw refuse.limit(`at most ${this.config.maxGrants} entries`)
    return { grantee, after }
  }

  /** One ACL entry through the grant rules, then written. */
  async grant(
    ctx: Ctx,
    target: GrantTarget,
    entry: AclEntry | { readonly identifier: string; readonly rights: null },
    actorRights: Rights,
    refuse: Refusals,
    signal?: Cancellable,
  ): Promise<void> {
    const { grantee, after } = await this.checkEntry(ctx, target, entry, actorRights, refuse, signal)
    await this.writeEntry(ctx, target, grantee, after || null, true, signal)
  }

  /** Writes one entry, then the index, the grantee's ShareEvent and subscription, and its access channel. */
  async writeEntry(
    ctx: Ctx,
    target: GrantTarget,
    grantee: Grantee,
    rights: Rights | null,
    notify: boolean,
    signal?: Cancellable,
  ): Promise<void> {
    const before = aclRights(target.kind, target.acl, grantee)
    const after = rights ?? ''
    if (before === after && target.acl.some((e) => e.identifier === grantee) === (rights !== null)) return
    await target.write(rights === null ? { identifier: grantee, rights: null } : { identifier: grantee, rights })
    const acl = [
      ...target.acl.filter((e) => e.identifier !== grantee),
      ...(rights === null ? [] : [{ identifier: grantee, rights }]),
    ]
    await this.index.replace(
      ctx.account,
      target.kind,
      target.object,
      acl.map((e) => ({
        grantee: e.identifier as Grantee,
        tenant: ctx.owner.tenant,
        rights: normalizeRights(target.kind, e.rights),
      })),
      signal,
    )
    const individual = grantee === 'anyone' ? null : await this.principals.principal(grantee, signal)
    if (individual?.kind === 'individual' && before !== after) {
      if (notify) await this.shareEvent(ctx, individual, target, before, after, signal)
      if (!hasRights(before, 'l') && hasRights(after, 'l')) {
        await target.subscribe(individual.id)
        await this.hooks.recount(individual.id, ctx.account, signal)
      }
    }
    await this.publishAccess(grantee, ctx.owner.tenant)
  }

  /** ShareEvents go to individuals named directly, into their own account. */
  async shareEvent(
    ctx: Ctx,
    to: SharingPrincipal,
    target: GrantTarget,
    before: Rights,
    after: Rights,
    signal?: Cancellable,
  ): Promise<void> {
    if (to.account === null) return
    const by = ctx.self
    const event: ShareEvent = {
      id: this.newId(),
      at: this.now(),
      changedBy: { principal: by.id, name: by.displayName ?? by.name, email: by.emails[0] ?? null },
      kind: target.kind,
      account: ctx.account,
      object: target.object,
      name: target.name,
      oldRights: before || null,
      newRights: after || null,
    }
    // the grantee may never have signed in: its account is created as its first login would
    await this.hooks.ensureAccount(to.account, signal)
    await (await this.sharing(to.account, signal)).putShareEvents([event], [], signal)
  }

  async publishAccess(grantee: Grantee, tenant: TenantId | null): Promise<void> {
    await this.notifier.publish({
      account: accessKey(grantee, tenant),
      mailbox: null,
      modseq: BigInt(this.now()),
      types: ['acl'],
    })
  }

  /** Mailboxes and collections a removed object leaves in the index. */
  async forgetObject(account: AccountId, kind: ShareKind, object: string | CollectionId, signal?: Cancellable) {
    await this.index.replace(account, kind, object, [], signal)
  }
}

/** The account's owner acting as the system: template and default writes. */
export function systemActor(owner: SharingPrincipal): Actor {
  return { principal: owner.id, account: owner.account, tenant: owner.tenant, admin: null }
}
