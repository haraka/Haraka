import { randomUUID } from 'node:crypto'
import type { AccountId, Cancellable, Grantee, PrincipalId, Rights, ShareKind, TemplateKind } from 'haraka/core'
import { hasAnyRight, hasRights, KNOWN_RIGHTS, normalizeRights, unionRights } from 'haraka/core'
import { FilesError } from '#files'
import { GroupwareError, type GroupwareService, recurrenceExpander, type RecurrenceExpander } from '#groupware'
import type { StoreService } from '../account-store.ts'
import type { StoreFilesService } from '../files/service.ts'
import { StoreError } from '../errors.ts'
import type { Notifier } from '../notifier.ts'
import type {
  AccessibleAccount,
  AccountShare,
  AccountSharingSettings,
  Actor,
  IndexReport,
  ShareIndexEntry,
  PrincipalResolver,
  SharingDriver,
  SharingPrincipal,
  SharedFolder,
  SharingService,
} from './contract.ts'
import {
  accessKey,
  type Ctx,
  DEFAULT_SHARING_CONFIG,
  type GrantTarget,
  type OthersWrite,
  type SharingConfig,
  SharingCore,
  onCollection,
} from './core.ts'
import { ACCOUNT_OPENS, collectionTarget, groupwareView } from './groupware-view.ts'
import { filesView } from './files-view.ts'
import { mailRefusals, mailView } from './mail-view.ts'

export interface SharingServiceOptions {
  readonly store: StoreService
  readonly groupware: GroupwareService
  /** Without it no account has files: `openFiles` refuses and no share has the files kind. */
  readonly files?: StoreFilesService
  readonly driver: SharingDriver
  readonly principals: PrincipalResolver
  /** Carries the access channel (`watchAccess`) between processes; the store's notifier will do. */
  readonly notifier: Notifier
  readonly config?: Partial<SharingConfig>
  readonly now?: () => number
  readonly newId?: () => string
  /** Expands recurrences for free/busy beyond an object's index window; the `recurrenceExpander` by default. */
  readonly expander?: RecurrenceExpander
  /** Sees each message one user writes into another's account; without it they are stored as given. */
  readonly othersWrite?: OthersWrite
}

const SYSTEM = { protocol: 'system', principal: null, session: null } as const
const KINDS: readonly TemplateKind[] = ['mailbox', 'calendar', 'addressbook']
/** Rights that make an account read-only for JMAP `isReadOnly` (DESIGN §3 "Listing"). */
const READ_ONLY = 'lrs0'

const noMailbox = (account: AccountId) => () =>
  new StoreError('STORE_NO_MAILBOX', `account ${account} is not shared with you`)
const noNode = (account: AccountId) => () =>
  new FilesError('FILES_NO_NODE', `account ${account} is not shared with you`)
const noCollection = (account: AccountId) => () =>
  new GroupwareError('GW_NO_COLLECTION', `account ${account} is not shared with you`)

/** `SharingService` over the store, the groupware store, a sharing driver and the directory (DESIGN §3). */
export function createSharingService(opts: SharingServiceOptions): SharingService {
  const config: SharingConfig = { ...DEFAULT_SHARING_CONFIG, ...opts.config }
  const { store, groupware, principals } = opts
  const openFor = (account: AccountId, principal: PrincipalId, signal?: Cancellable) =>
    store.open(account, signal, { perUser: principal })

  const recount = async (principal: PrincipalId, account: AccountId, signal?: Cancellable) => {
    const mail = await openFor(account, principal, signal)
    let count: number
    try {
      const names = new Set((await mail.mailboxes(signal)).map((m) => m.name))
      count = (await mail.subscriptions(signal)).filter((n) => names.has(n)).length
    } finally {
      await mail.close()
    }
    const sd = await core.sharing(account, signal)
    for (const c of (await sd.perUserCollections(principal, signal)).values()) if (c.isSubscribed) count++
    if (opts.files && (await core.index.entriesOf(account, signal)).some((r) => r.kind === 'files')) {
      const files = await opts.files.openAccess(account, signal)
      const subscribed = (await files.subscriptions(principal, signal)).filter((s) => s.subscribed).map((s) => s.node)
      count += (await files.get(subscribed, signal)).length
    }
    await core.index.setSubscribed(principal, account, count, signal)
  }

  const applyTemplate = async (
    ctx: Ctx,
    grantee: Grantee,
    kind: TemplateKind,
    rights: Rights | null,
    signal?: Cancellable,
  ) => {
    if (kind === 'mailbox') {
      const owner = await store.open(ctx.account, signal)
      try {
        for (const mb of await owner.mailboxes(signal)) {
          const target: GrantTarget = {
            kind,
            object: mb.id,
            name: mb.name,
            acl: await owner.getAcl(mb.id, signal),
            write: (entry) => owner.setAcl(mb.id, entry, signal),
            async subscribe(principal) {
              const theirs = await openFor(ctx.account, principal, signal)
              try {
                await theirs.subscribe(mb.name, true, signal)
              } finally {
                await theirs.close()
              }
            },
          }
          await core.writeEntry(ctx, target, grantee, rights, true, signal)
        }
      } finally {
        await owner.close()
      }
      return
    }
    const gw = await groupware.open(ctx.account, signal)
    const sd = await core.sharing(ctx.account, signal)
    for (const c of await gw.collections(kind, signal)) {
      // the scheduling inbox reads the template itself (DESIGN §2)
      if (c.role === 'inbox') continue
      const acl = await sd.collectionAcl(c.id, signal)
      await core.writeEntry(ctx, collectionTarget(core, ctx, sd, c, acl), grantee, onCollection(rights), true, signal)
    }
  }

  const core: SharingCore = new SharingCore({
    config,
    principals,
    driver: opts.driver,
    notifier: opts.notifier,
    now: opts.now ?? Date.now,
    newId: opts.newId ?? randomUUID,
    hooks: {
      openFor,
      recount,
      applyTemplate,
      ensureAccount: (account, signal) => store.ensureAccount(account, signal),
      ...(opts.othersWrite && { othersWrite: opts.othersWrite }),
      async exists(account, signal) {
        try {
          await (await store.open(account, signal)).close()
          return true
        } catch (err) {
          if (err instanceof StoreError && err.code === 'STORE_NO_MAILBOX') return false
          throw err
        }
      },
    },
  })

  const administers = (actor: Actor, owner: SharingPrincipal) =>
    actor.admin === 'operator' || (actor.admin === 'tenant-admin' && actor.tenant === owner.tenant)

  /**
   * Owners, operators, and tenant admins of the owner's tenant manage an account's shares. An admin, like the owner,
   * creates a missing account: a new shared account is set up before any mail reaches it.
   */
  const manage = async (actor: Actor, account: AccountId, signal?: Cancellable): Promise<Ctx> => {
    const ctx = await core.context(actor, account, noMailbox(account), signal, (owner) => administers(actor, owner))
    if (!ctx.isOwner && !administers(actor, ctx.owner))
      throw new StoreError('STORE_NO_PERMISSION', `account ${account} is not yours`)
    // an admin writes as the owner would, without data access of its own
    return { ...ctx, isOwner: true }
  }

  const service: SharingService = {
    async actor(principal, signal) {
      const p = await principals.principal(principal, signal)
      if (!p) throw new StoreError('STORE_NO_PERMISSION', `principal ${principal} does not exist`)
      const roles = p.roles ?? []
      return {
        principal,
        account: p.account,
        tenant: p.tenant,
        admin: roles.includes('operator') ? 'operator' : roles.includes('tenant-admin') ? 'tenant-admin' : null,
      }
    },

    async openMail(actor, account, signal) {
      const ctx = await core.context(actor, account, noMailbox(account), signal)
      if (ctx.isOwner)
        return mailView(core, ctx, await store.open(account, signal), { seen: 'per-user' }, () =>
          store.open(account, signal),
        )
      if (!core.reaches(ctx)) throw noMailbox(account)()
      const settings = await core.settings(account, signal)
      const inner = await store.open(account, signal, { perUser: actor.principal, seen: settings.seen })
      const { shares } = await (await core.sharing(account, signal)).shares(signal)
      // the account opens for any known right, and for `p` alone (delivery)
      let known = hasAnyRight(core.template('mailbox', shares, ctx), KNOWN_RIGHTS)
      for (const m of known ? [] : await inner.mailboxes(signal))
        known ||= hasAnyRight(core.rights('mailbox', await inner.getAcl(m.id, signal), ctx), `${KNOWN_RIGHTS}p`)
      if (!known) {
        await inner.close()
        throw noMailbox(account)()
      }
      return mailView(core, ctx, inner, settings, () => store.open(account, signal))
    },

    async openGroupware(actor, account, signal) {
      const ctx = await core.context(actor, account, noCollection(account), signal)
      if (!ctx.isOwner && !core.reaches(ctx)) throw noCollection(account)()
      const inner = await groupware.open(account, signal)
      const sd = await core.sharing(account, signal)
      const view = groupwareView(core, ctx, inner, sd, opts.expander ?? recurrenceExpander)
      if (ctx.isOwner) return view
      // known collections, free/busy alone (it lists nothing but feeds `freeBusy`) and the scheduling templates
      const { shares } = await sd.shares(signal)
      let known = false
      for (const kind of ['calendar', 'addressbook'] as const) {
        known ||= hasAnyRight(core.template(kind, shares, ctx), ACCOUNT_OPENS)
        for (const c of known ? [] : await inner.collections(kind, signal))
          known ||= hasAnyRight(core.rights(kind, await sd.collectionAcl(c.id, signal), ctx), ACCOUNT_OPENS)
      }
      if (!known) {
        await inner.close()
        throw noCollection(account)()
      }
      return view
    },

    async openFiles(actor, account, signal) {
      const files = opts.files
      if (!files) throw noNode(account)()
      const ctx = await core.context(actor, account, noNode(account), signal)
      if (ctx.isOwner) return filesView(core, ctx, await files.openAccess(account, signal))
      if (!core.reaches(ctx)) throw noNode(account)()
      const view = filesView(core, ctx, await files.openAccess(account, signal))
      // the account opens for an actor that knows a directory in it
      if ((await view.shares(signal)).length === 0) throw noNode(account)()
      return view
    },

    async sharedFolders(actor, signal) {
      if (!opts.files || !config.enabled) return []
      const groups = await core.groupsOf(actor.principal, signal)
      const rows = await core.index.find([actor.principal, ...groups, 'anyone'], actor.tenant, signal)
      const out: SharedFolder[] = []
      for (const account of new Set(
        rows.filter((r) => r.kind === 'files' && r.account !== actor.account).map((r) => r.account),
      )) {
        try {
          for (const share of await (await service.openFiles(actor, account, signal)).shares(signal)) out.push(share)
        } catch (err) {
          if (!(err instanceof FilesError) || err.code !== 'FILES_NO_NODE') throw err
        }
      }
      return out
    },

    async accounts(actor, signal) {
      const out: AccessibleAccount[] = []
      const self = await principals.principal(actor.principal, signal)
      if (!self) return out
      if (actor.account)
        out.push({
          account: actor.account,
          owner: self,
          namespace: 'personal',
          kinds: KINDS,
          subscribed: true,
          send: null,
          mayCreate: { mailbox: true, calendar: true, addressbook: true, files: true },
          readOnly: false,
        })
      if (!config.enabled) return out
      const groups = await core.groupsOf(actor.principal, signal)
      const rows = await core.index.find([actor.principal, ...groups, 'anyone'], actor.tenant, signal)
      const subscribed = new Set(await core.index.subscribedAccounts(actor.principal, signal))
      const byAccount = Map.groupBy(
        rows.filter((r) => r.account !== actor.account),
        (r) => r.account,
      )
      const others: AccessibleAccount[] = []
      for (const [account, found] of byAccount) {
        const owner = await principals.byAccount(account, signal)
        if (!owner || owner.tenant !== actor.tenant) continue
        const ctx: Ctx = { actor, account, owner, isOwner: false, self, groups }
        const { shares } = await (await core.sharing(account, signal)).shares(signal)
        const objects = found.filter((r) => r.kind !== 'account')
        const kinds = KINDS.filter((k) =>
          objects.some(
            (r) =>
              r.kind === k &&
              hasAnyRight(core.rights(k, [{ identifier: r.grantee, rights: r.rights }], ctx), KNOWN_RIGHTS),
          ),
        )
        const mayCreate = {
          mailbox: core.template('mailbox', shares, ctx).includes('k'),
          calendar: core.template('calendar', shares, ctx).includes('k'),
          addressbook: core.template('addressbook', shares, ctx).includes('k'),
          files: false,
        }
        const send = core.sendRight(shares, ctx)
        const hasFiles = objects.some(
          (r) =>
            r.kind === 'files' &&
            hasAnyRight(core.rights('files', [{ identifier: r.grantee, rights: r.rights }], ctx), KNOWN_RIGHTS),
        )
        if (!kinds.length && !hasFiles && !send && !Object.values(mayCreate).some(Boolean)) continue
        others.push({
          account,
          owner,
          namespace: owner.kind === 'shared' ? 'shared' : 'other',
          kinds: hasFiles ? [...kinds, 'files'] : kinds,
          subscribed: subscribed.has(account),
          send,
          mayCreate,
          readOnly: objects.every((r) => hasRights(READ_ONLY, normalizeRights(r.kind as ShareKind, r.rights))),
        })
      }
      return [...out, ...others.sort((a, b) => a.owner.name.localeCompare(b.owner.name))]
    },

    async accountShares(actor, account, signal) {
      await manage(actor, account, signal)
      const { shares, settings } = await (await core.sharing(account, signal)).shares(signal)
      return { shares, settings: settings as AccountSharingSettings }
    },

    async setAccountShare(actor, account, share, signal) {
      const ctx = await manage(actor, account, signal)
      const sd = await core.sharing(account, signal)
      const before = (await sd.shares(signal)).shares.find((s) => s.grantee === share.grantee)
      let next: AccountShare | null = null
      if (!('remove' in share)) {
        await core.checkTarget(ctx, share.grantee, mailRefusals, signal)
        const rights: Partial<Record<ShareKind, string>> = {}
        for (const k of KINDS) {
          const r = share.rights[k]
          if (r !== undefined && normalizeRights(k, r) !== '') rights[k] = normalizeRights(k, r)
        }
        next = { grantee: share.grantee, rights, send: share.send }
      }
      await sd.setShare(next ?? { grantee: share.grantee, remove: true }, signal)
      for (const k of KINDS) {
        const old = before?.rights[k] ?? null
        const now = next?.rights[k] ?? null
        if (old !== now) await applyTemplate(ctx, share.grantee, k, now, signal)
      }
      await core.indexShares(account, ctx.owner.tenant, signal)
      await core.publishAccess(share.grantee, ctx.owner.tenant)
    },

    async setAccountSettings(actor, account, settings, signal) {
      const ctx = await manage(actor, account, signal)
      await (await core.sharing(account, signal)).setSettings({ seen: settings.seen }, signal)
      // sessions that opened the account hold its old read/unread mode; the access channel tells them to look again
      const grantees = new Set((await core.index.entriesOf(account, signal)).map((e) => e.grantee))
      for (const grantee of grantees) await core.publishAccess(grantee, ctx.owner.tenant)
    },

    async resolveGrantee(actor, text, signal) {
      const t = text.trim()
      if (t.toLowerCase() === 'anyone' || t.toLowerCase() === 'authenticated') return 'anyone'
      const at = t.indexOf('/principals/')
      const segments =
        at < 0
          ? []
          : t
              .slice(at + '/principals/'.length)
              .replace(/\/$/, '')
              .split('/')
      const last = segments.every(Boolean) ? segments.at(-1) : undefined
      let name: string
      try {
        name = last ? decodeURIComponent(last) : t.replace(/^mailto:/i, '')
      } catch {
        return null
      }
      const p = await principals.lookup(name, signal)
      // an operator manages every tenant's accounts (the admin API); checkTarget still refuses other tenants' owners
      const tenant = actor.admin === 'operator' || p?.tenant === actor.tenant
      if (!p || p.disabled || !tenant || (p.kind !== 'individual' && p.kind !== 'group')) return null
      return p.id
    },

    async granteeName(grantee, signal) {
      if (grantee === 'anyone') return 'anyone'
      const p = await principals.principal(grantee, signal)
      if (!p) return null
      return p.kind === 'group' ? `$${p.name}` : p.name
    },

    async sendAs(actor, address, signal) {
      const p = await principals.lookup(address, signal)
      if (!p?.account) return { allowed: false }
      if (p.id === actor.principal) return { allowed: true, account: p.account, mode: 'own' }
      if (!config.enabled || p.tenant !== actor.tenant) return { allowed: false }
      const ctx: Ctx = {
        actor,
        account: p.account,
        owner: p,
        isOwner: false,
        self: p,
        groups: await core.groupsOf(actor.principal, signal),
      }
      const mode = core.sendRight((await (await core.sharing(p.account, signal)).shares(signal)).shares, ctx)
      return mode ? { allowed: true, account: p.account, mode } : { allowed: false }
    },

    async shareEvents(actor, signal) {
      if (!actor.account) return []
      return (await core.sharing(actor.account, signal)).shareEvents(signal)
    },

    async dismissShareEvents(actor, ids, signal) {
      if (!actor.account) return
      await (await core.sharing(actor.account, signal)).putShareEvents([], ids, signal)
    },

    watchAccess(actor, listener, signal) {
      const stops: (() => void)[] = []
      let stopped = false
      const watch = (grantee: Grantee) => {
        if (!stopped)
          stops.push(
            opts.notifier.subscribe(accessKey(grantee, actor.tenant), { type: 'account' }, () => listener(), signal),
          )
      }
      watch(actor.principal)
      watch('anyone')
      void core.groupsOf(actor.principal, signal).then(
        (groups) => {
          for (const g of groups) watch(g)
        },
        () => {},
      )
      const stop = () => {
        stopped = true
        for (const s of stops) s()
      }
      return stop
    },

    async verifyIndex(accounts, repair, signal) {
      const problems: IndexReport['problems'][number][] = []
      for (const account of accounts) {
        const owner = await principals.byAccount(account, signal)
        const tenant = owner?.tenant ?? null
        const truth = new Map<string, { kind: ShareIndexEntry['kind']; object: string; rows: string[] }>()
        const add = (
          kind: ShareIndexEntry['kind'],
          object: string,
          rows: readonly { grantee: string; rights: string }[],
        ) => {
          if (rows.length)
            truth.set(`${kind}\u0000${object}`, {
              kind,
              object,
              rows: rows.map((r) => `${r.grantee}\u0000${r.rights}`).sort(),
            })
        }
        const mail = await store.open(account, signal)
        try {
          for (const mb of await mail.mailboxes(signal))
            add(
              'mailbox',
              mb.id,
              (await mail.getAcl(mb.id, signal)).map((e) => ({
                grantee: e.identifier,
                rights: normalizeRights('mailbox', e.rights),
              })),
            )
        } finally {
          await mail.close()
        }
        const sd = await core.sharing(account, signal)
        const gw = await groupware.open(account, signal)
        for (const kind of ['calendar', 'addressbook'] as const)
          for (const c of await gw.collections(kind, signal))
            add(
              kind,
              c.id,
              (await sd.collectionAcl(c.id, signal)).map((e) => ({
                grantee: e.identifier,
                rights: normalizeRights(kind, e.rights),
              })),
            )
        if (opts.files)
          for (const [dir, entries] of Map.groupBy(
            await (await opts.files.openAccess(account, signal)).aclAll(signal),
            (e) => e.node,
          ))
            add(
              'files',
              dir,
              entries.map((e) => ({ grantee: e.grantee, rights: normalizeRights('files', e.rights) })),
            )
        const { shares } = await sd.shares(signal)
        add(
          'account',
          '',
          shares.map((s) => ({ grantee: s.grantee, rights: unionRights(...Object.values(s.rights)) })),
        )
        const indexed = Map.groupBy(await core.index.entriesOf(account, signal), (r) => `${r.kind}\u0000${r.object}`)
        for (const [key, { kind, object, rows }] of truth) {
          const have = (indexed.get(key) ?? []).map((r) => `${r.grantee}\u0000${r.rights}`).sort()
          if (have.join('\u0001') === rows.join('\u0001')) continue
          problems.push({ account, kind, object, detail: have.length ? 'rights' : 'missing' })
          if (repair)
            await core.index.replace(
              account,
              kind,
              object,
              rows.map((r) => {
                const [grantee, rights] = r.split('\u0000') as [Grantee, string]
                return { grantee, tenant, rights }
              }),
              signal,
            )
        }
        for (const [key, [first]] of indexed) {
          if (truth.has(key)) continue
          const { kind, object } = first as ShareIndexEntry
          problems.push({ account, kind, object, detail: 'stale' })
          if (repair) await core.index.replace(account, kind, object, [], signal)
        }
      }
      return { problems, repaired: repair }
    },

    async forgetPrincipal(principal, signal) {
      const rows = await core.index.find([principal], null, signal)
      for (const account of new Set(rows.map((r) => r.account))) {
        const owner = await principals.byAccount(account, signal)
        const mail = await store.open(account, signal)
        try {
          for (const mb of await mail.mailboxes(signal))
            if ((await mail.getAcl(mb.id, signal)).some((e) => e.identifier === principal))
              await mail.setAcl(mb.id, { identifier: principal, rights: null }, signal)
        } finally {
          await mail.close()
        }
        if (opts.files && rows.some((r) => r.account === account && r.kind === 'files')) {
          const files = await opts.files.openAccess(account, signal)
          const ops = (await files.aclFor([principal], signal)).map((e) => ({
            op: 'acl' as const,
            id: e.node,
            grantee: principal,
            rights: null,
          }))
          if (ops.length) await files.applyOps(ops, { onExists: 'fail', origin: SYSTEM, atomic: false }, undefined)
        }
        await (await core.sharing(account, signal)).forget(principal, signal)
        if (owner) await core.indexShares(account, owner.tenant, signal)
      }
      await core.index.removeGrantee(principal, signal)
    },

    async deletePrincipal(principal, account, signal) {
      if (account) {
        // the mail store asks the legal hold first; the index rows go last so a refusal leaves every share listed
        await store.deleteAccount(account, signal)
        await groupware.deleteAccount(account, signal)
        await opts.files?.deleteAccount(account, signal)
        await core.index.removeAccount(account, signal)
      }
      if (principal) await service.forgetPrincipal(principal, signal)
    },
  }
  return service
}
