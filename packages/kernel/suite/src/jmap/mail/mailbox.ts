import { type MailboxId, SUPPORTED_RIGHTS } from 'haraka/core'
import type { MailboxInfo, SpecialUse } from '#store'
import { uidSet } from '#store'
import { type Args, isObject, optBool, optObject, optUint, str } from '../args.ts'
import type { JmapAccount } from '../account.ts'
import type { MethodContext, MethodSpec } from '../dispatch.ts'
import { invalidProperties, MethodError, SetError } from '../errors.ts'
import { CAP } from '../protocol.ts'
import {
  myRightsOf,
  normalisedShareWith,
  patchedShareWith,
  type RightsObject,
  type ShareChange,
  shareWithChanges,
  shareWithOf,
} from '../share.ts'
import { SNOOZE_USE } from './snooze.ts'
import { type AccountResolver, changesArgs, checkState, getArgs, page, pick, SetResult, setArgs } from '../standard.ts'

export const MAILBOX_PROPERTIES = [
  'id',
  'name',
  'parentId',
  'role',
  'sortOrder',
  'totalEmails',
  'unreadEmails',
  'totalThreads',
  'unreadThreads',
  'myRights',
  'isSubscribed',
  'shareWith',
]

/** RFC 8621 §2 roles are the IANA IMAP mailbox name attributes (RFC 6154, RFC 8457), lower-cased. */
export function roleOf(mb: MailboxInfo): string | null {
  if (mb.name === 'INBOX') return 'inbox'
  const use = mb.specialUse[0]
  return use ? use.slice(1).toLowerCase() : null
}

const ROLES: ReadonlyMap<string, SpecialUse> = new Map(
  (
    [
      '\\All',
      '\\Archive',
      '\\Drafts',
      '\\Flagged',
      '\\Junk',
      '\\Sent',
      '\\Trash',
      '\\Important',
      SNOOZE_USE,
    ] as SpecialUse[]
  ).map((u) => [u.slice(1).toLowerCase(), u]),
)

const leaf = (mb: MailboxInfo) => mb.name.slice(mb.name.lastIndexOf(mb.delimiter) + 1)

/** Value equality for patches that repeat current values; numbers and ids may come back as strings. */
function same(a: unknown, b: unknown): boolean {
  if (isObject(a) && isObject(b))
    return Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => same(a[k], b[k]))
  if (a === null || b === null || isObject(a) || isObject(b)) return a === b
  return String(a) === String(b)
}

/**
 * A Mailbox as the user sees it: `myRights` from its RFC 4314 rights (maySubmit = `p`), `shareWith` only for
 * holders of `a` (draft-ietf-jmap-mail-sharing §2), the user's own subscription.
 */
export function mailboxObject(
  account: JmapAccount,
  mb: MailboxInfo,
  rights: string,
  shareWith: Record<string, RightsObject> | null = null,
) {
  return {
    id: mb.id,
    name: mb.name === 'INBOX' ? 'Inbox' : leaf(mb),
    parentId: mb.parent,
    role: roleOf(mb),
    sortOrder: mb.sortOrder,
    ...account.view.mailboxCounts(mb.id),
    myRights: myRightsOf('mailbox', rights),
    isSubscribed: mb.subscribed,
    shareWith,
  }
}

/** The mailbox's `shareWith`, read only when the user holds `a`. */
async function shareWithFor(account: JmapAccount, mailbox: MailboxId, rights: string, ctx: MethodContext) {
  return rights.includes('a') ? shareWithOf('mailbox', await account.store.getAcl(mailbox, ctx.signal)) : null
}

/** Writes `shareWith` changes through the view's grant rules (`max_grants`). */
async function writeShares(
  account: JmapAccount,
  mailbox: MailboxId,
  changes: readonly ShareChange[],
  ctx: MethodContext,
) {
  for (const c of changes)
    await account.store.setAcl(
      mailbox,
      c.rights === null ? { identifier: c.grantee, rights: null } : { identifier: c.grantee, rights: c.rights },
      ctx.signal,
    )
}

export async function syncedAccount(resolve: AccountResolver, ctx: MethodContext, args: Args) {
  const account = await resolve(ctx, str(args, 'accountId'))
  await account.view.sync(ctx.signal)
  return account
}

function childrenOf(account: JmapAccount, id: MailboxId) {
  return [...account.view.mailboxes.values()].filter((m) => m.parent === id)
}

/** Removes every copy in the mailbox: emails with copies elsewhere lose this one, the rest are destroyed. */
async function emptyMailbox(account: JmapAccount, mailbox: MailboxId, ctx: MethodContext) {
  const uids = [...account.view.emails.values()].flatMap((r) =>
    r.copies.filter((c) => c.mailbox === mailbox).map((c) => c.uid),
  )
  if (!uids.length) return
  const origin = account.origin(null)
  const set = uidSet(uids)
  await account.store.store(mailbox, set, { op: 'add', flags: ['\\Deleted'] }, null, origin, ctx.signal)
  await account.store.expunge(mailbox, set, origin, ctx.signal)
}

export function mailboxMethods(resolve: AccountResolver): [string, MethodSpec][] {
  const synced: AccountResolver = async (ctx, id) => {
    const account = await resolve(ctx, id)
    await account.view.sync(ctx.signal)
    return account
  }

  async function get(args: Args, ctx: MethodContext) {
    const { account, ids, properties } = await getArgs(args, ctx, synced, {
      allowAll: true,
      properties: MAILBOX_PROPERTIES,
    })
    const wantShareWith = !properties || properties.includes('shareWith')
    const wantRights = !properties || properties.includes('myRights') || wantShareWith
    const found: MailboxInfo[] = []
    const notFound: string[] = []
    for (const id of ids ?? [...account.view.mailboxes.keys()]) {
      const mb = account.view.mailboxes.get(id as MailboxId)
      if (!mb) notFound.push(id)
      else found.push(mb)
    }
    const list = await Promise.all(
      found.map(async (mb) => {
        // Owner mailboxes always hold all supported rights; sharee mailboxes must query live
        // myRights so group-membership revocations take effect immediately (stale mb.myRights in
        // AccountView would otherwise report revoked rights and crash getAcl with NOPERM).
        const rights = !wantRights
          ? ''
          : account.isOwn
            ? SUPPORTED_RIGHTS.mailbox
            : await account.store.myRights(mb.id, ctx.signal)
        const shareWith = wantShareWith ? await shareWithFor(account, mb.id, rights, ctx) : null
        return pick(mailboxObject(account, mb, rights, shareWith), properties)
      }),
    )
    return { accountId: account.id, state: String(account.view.states.Mailbox), list, notFound }
  }

  async function changes(args: Args, ctx: MethodContext) {
    const { account, since, maxChanges } = await changesArgs(args, ctx, synced)
    return { accountId: account.id, ...(await account.view.mailboxChanges(since, maxChanges, ctx.signal)) }
  }

  async function results(args: Args, ctx: MethodContext) {
    const account = await syncedAccount(resolve, ctx, args)
    const filter = optObject(args, 'filter')
    const sort = (args.sort ?? []) as unknown
    if (!Array.isArray(sort)) throw new MethodError('invalidArguments', 'sort must be a list')
    const all = [...account.view.mailboxes.values()]
    const byId = new Map(all.map((m) => [m.id, m]))
    const matches = (mb: MailboxInfo, f: Record<string, unknown>): boolean => {
      if ('operator' in f) {
        const conds = (f.conditions ?? []) as Record<string, unknown>[]
        if (f.operator === 'AND') return conds.every((c) => matches(mb, c))
        if (f.operator === 'OR') return conds.some((c) => matches(mb, c))
        if (f.operator === 'NOT') return !conds.some((c) => matches(mb, c))
        throw new MethodError('unsupportedFilter', `operator ${String(f.operator)}`)
      }
      for (const [k, v] of Object.entries(f)) {
        if (k === 'parentId' && mb.parent !== v) return false
        else if (k === 'name' && !leaf(mb).toLowerCase().includes(String(v).toLowerCase())) return false
        else if (k === 'role' && roleOf(mb) !== v) return false
        else if (k === 'hasAnyRole' && (roleOf(mb) !== null) !== v) return false
        else if (k === 'isSubscribed' && mb.subscribed !== v) return false
        else if (!['parentId', 'name', 'role', 'hasAnyRole', 'isSubscribed'].includes(k))
          throw new MethodError('unsupportedFilter', `unknown condition ${k}`)
      }
      return true
    }
    const compare = (a: MailboxInfo, b: MailboxInfo) => {
      for (const s of sort as Record<string, unknown>[]) {
        if (!isObject(s) || typeof s.property !== 'string') throw new MethodError('invalidArguments', 'bad sort')
        const asc = s.isAscending !== false
        let c = 0
        if (s.property === 'sortOrder') c = a.sortOrder - b.sortOrder
        else if (s.property === 'name') c = leaf(a).localeCompare(leaf(b))
        else throw new MethodError('unsupportedSort', `cannot sort by ${s.property}`)
        if (c) return asc ? c : -c
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    }
    let ids: MailboxInfo[]
    if (optBool(args, 'sortAsTree', false)) {
      const walk = (parent: MailboxId | null): MailboxInfo[] =>
        all
          .filter((m) => m.parent === parent)
          .toSorted(compare)
          .flatMap((m) => [m, ...walk(m.id)])
      ids = walk(null)
    } else ids = all.toSorted(compare)
    if (filter) {
      const asTree = optBool(args, 'filterAsTree', false)
      const ok = (m: MailboxInfo): boolean =>
        matches(m, filter) && (!asTree || m.parent === null || ok(byId.get(m.parent) as MailboxInfo))
      ids = ids.filter(ok)
    }
    return { account, ids }
  }

  async function query(args: Args, ctx: MethodContext) {
    const { account, ids } = await results(args, ctx)
    const { position, items } = page(ids, args)
    return {
      accountId: account.id,
      queryState: String(account.view.states.Mailbox),
      canCalculateChanges: true,
      position,
      ids: items.map((m) => m.id),
      total: ids.length,
    }
  }

  /** RFC 8620 §5.6 as for Email: every changed mailbox is removed, and added back where it now sorts. */
  async function queryChanges(args: Args, ctx: MethodContext) {
    const { account, ids } = await results(args, ctx)
    const raw = str(args, 'sinceQueryState')
    const since = /^(0|[1-9]\d{0,18})$/.test(raw) ? BigInt(raw) : null
    const ch = await account.view.mailboxChanges(since, null, ctx.signal)
    const changed = new Set([...ch.created, ...ch.updated, ...ch.destroyed])
    const added = ids.flatMap((mb, index) => (changed.has(mb.id) ? [{ id: mb.id, index }] : []))
    const removed = [...ch.updated, ...ch.destroyed]
    const max = optUint(args, 'maxChanges')
    if (max !== null && removed.length + added.length > max) throw new MethodError('tooManyChanges')
    return {
      accountId: account.id,
      oldQueryState: raw,
      newQueryState: String(account.view.states.Mailbox),
      removed,
      added,
      ...(args.calculateTotal === true ? { total: ids.length } : {}),
    }
  }

  async function set(args: Args, ctx: MethodContext) {
    const { account, ifInState, create, update, destroy } = await setArgs(args, ctx, synced)
    const oldState = String(account.view.states.Mailbox)
    checkState(ifInState, oldState)
    const result = new SetResult()
    const origin = account.origin(null)
    const view = account.view
    const parentName = (parentId: unknown): string | null => {
      if (parentId === null || parentId === undefined) return null
      const id = ctx.resolveId(String(parentId))
      const parent = view.mailboxes.get(id as MailboxId)
      if (!parent) throw invalidProperties(['parentId'], 'no such parent')
      return parent.name
    }
    const checkName = (name: unknown) => {
      if (typeof name !== 'string' || !name || name.includes('/')) throw invalidProperties(['name'], 'bad name')
      return name
    }
    // RFC 8620 §5.3: a create runs after the create whose creation id its parentId references
    const order: [string, Record<string, unknown>][] = []
    const waiting = new Map(Object.entries(create))
    while (waiting.size) {
      const ready = [...waiting].filter(([, o]) => {
        const p = typeof o.parentId === 'string' && o.parentId.startsWith('#') ? o.parentId.slice(1) : null
        return p === null || !waiting.has(p)
      })
      const next = ready.length ? ready : [...waiting]
      for (const [cid, o] of next) {
        order.push([cid, o])
        waiting.delete(cid)
      }
    }
    for (const [cid, obj] of order)
      await result.each('create', cid, ctx, async () => {
        const unknown = Object.keys(obj).filter(
          (k) => !['name', 'parentId', 'role', 'sortOrder', 'isSubscribed', 'shareWith'].includes(k),
        )
        if (unknown.length)
          throw invalidProperties(
            unknown.flatMap((k) =>
              k === 'myRights' && isObject(obj.myRights) ? Object.keys(obj.myRights).map((r) => `myRights/${r}`) : [k],
            ),
          )
        const name = checkName(obj.name)
        const parent = parentName(obj.parentId)
        const role = obj.role === undefined || obj.role === null ? null : String(obj.role)
        const use = role === null ? undefined : ROLES.get(role)
        if (role !== null && !use) throw invalidProperties(['role'], 'unknown role')
        if (use && [...view.mailboxes.values()].some((m) => m.specialUse.includes(use)))
          throw invalidProperties(['role'], 'role in use')
        const full = parent === null ? name : `${parent}/${name}`
        if (obj.sortOrder !== undefined && (!Number.isSafeInteger(obj.sortOrder) || (obj.sortOrder as number) < 0))
          throw invalidProperties(['sortOrder'], 'sortOrder must be an UnsignedInt')
        const mb = await account.store.createMailbox(full, use ? { specialUse: [use] } : {}, origin, ctx.signal)
        if (typeof obj.sortOrder === 'number' && obj.sortOrder !== mb.sortOrder)
          await account.store.updateMailbox(mb.id, { sortOrder: obj.sortOrder }, origin, ctx.signal)
        if (obj.isSubscribed === true) {
          await account.store.subscribe(mb.name, true, ctx.signal)
          if (!account.isOwn) account.access?.subscriptionsChanged()
        }
        const shares =
          obj.shareWith === undefined || obj.shareWith === null
            ? []
            : shareWithChanges('mailbox', {}, obj.shareWith, account.owner.principalId)
        await writeShares(account, mb.id, shares, ctx)
        await view.sync(ctx.signal)
        ctx.createdIds.set(cid, mb.id)
        // a sharee holding only `k` on the parent may not see what it created (RFC 4314 §5.1.1)
        const made = view.mailboxes.get(mb.id) ?? mb
        const rights = await account.store.myRights(mb.id, ctx.signal)
        const full2 = mailboxObject(account, made, rights, await shareWithFor(account, mb.id, rights, ctx))
        const normalised = normalisedShareWith('mailbox', shares, full2.shareWith)
        result.created[cid] = {
          ...(normalised ? { shareWith: normalised } : {}),
          id: mb.id,
          sortOrder: full2.sortOrder,
          totalEmails: full2.totalEmails,
          unreadEmails: full2.unreadEmails,
          totalThreads: full2.totalThreads,
          unreadThreads: full2.unreadThreads,
          myRights: full2.myRights,
          isSubscribed: full2.isSubscribed,
        }
      })
    for (const [rawId, patch] of Object.entries(update)) {
      const id = ctx.resolveId(rawId) as MailboxId
      await result.each('update', rawId, ctx, async () => {
        const mb = view.mailboxes.get(id)
        if (!mb) throw new SetError('notFound')
        const rights = await account.store.myRights(mb.id, ctx.signal)
        const currentShares = await shareWithFor(account, mb.id, rights, ctx)
        const sharing = Object.keys(patch).some((k) => k === 'shareWith' || k.startsWith('shareWith/'))
        if (sharing && !rights.includes('a')) throw new SetError('forbidden', 'changing shareWith needs mayShare')
        const shares = sharing
          ? shareWithChanges(
              'mailbox',
              currentShares ?? {},
              patchedShareWith(currentShares, patch),
              account.owner.principalId,
            )
          : []
        // RFC 8620 §5.3: server-set properties may come back in a patch when they equal the current value
        const current = mailboxObject(account, mb, rights) as Record<string, unknown>
        const readOnly: string[] = []
        for (const p of ['id', 'totalEmails', 'unreadEmails', 'totalThreads', 'unreadThreads', 'myRights']) {
          if (!(p in patch)) continue
          if (same(patch[p], current[p])) delete patch[p]
          else if (p === 'myRights' && isObject(patch.myRights) && isObject(current.myRights)) {
            const mine = current.myRights
            const keys = new Set([...Object.keys(patch.myRights), ...Object.keys(mine)])
            for (const r of keys)
              if (!same((patch.myRights as Record<string, unknown>)[r], mine[r])) readOnly.push(`myRights/${r}`)
          } else readOnly.push(p)
        }
        if (readOnly.length) throw invalidProperties(readOnly, 'server-set')
        for (const p of ['name', 'parentId', 'role', 'sortOrder', 'isSubscribed'])
          if (p in patch && same(patch[p], current[p])) delete patch[p]
        const bad = Object.keys(patch).filter(
          (k) => !['name', 'parentId', 'role', 'sortOrder', 'isSubscribed'].includes(k),
        )
        if (bad.length) throw invalidProperties(bad)
        // every property is checked before the first write, so a refused update changes nothing
        const mailboxPatch: { specialUse?: SpecialUse[]; sortOrder?: number } = {}
        if ('role' in patch && patch.role !== roleOf(mb)) {
          if (mb.name === 'INBOX' || patch.role === 'inbox')
            throw invalidProperties(['role'], 'the inbox role is fixed')
          const use = patch.role === null ? null : ROLES.get(String(patch.role))
          if (use === undefined) throw invalidProperties(['role'], 'unknown role')
          if (use && [...view.mailboxes.values()].some((o) => o.id !== mb.id && o.specialUse.includes(use)))
            throw invalidProperties(['role'], 'role in use')
          mailboxPatch.specialUse = use ? [use] : []
        }
        if ('sortOrder' in patch) {
          if (!Number.isSafeInteger(patch.sortOrder) || (patch.sortOrder as number) < 0)
            throw invalidProperties(['sortOrder'], 'sortOrder must be an UnsignedInt')
          mailboxPatch.sortOrder = patch.sortOrder as number
        }
        let rename: string | null = null
        if ('name' in patch || 'parentId' in patch) {
          if (mb.name === 'INBOX') throw new SetError('forbidden', 'the inbox cannot be renamed')
          const name = 'name' in patch ? checkName(patch.name) : leaf(mb)
          const parent =
            'parentId' in patch
              ? parentName(patch.parentId)
              : mb.parent === null
                ? null
                : (view.mailboxes.get(mb.parent)?.name ?? null)
          const full = parent === null ? name : `${parent}/${name}`
          if (parent !== null && (parent === mb.name || parent.startsWith(`${mb.name}/`)))
            throw invalidProperties(['parentId'], 'a mailbox cannot move under itself')
          if (full !== mb.name) rename = full
        }
        if ('isSubscribed' in patch && typeof patch.isSubscribed !== 'boolean')
          throw invalidProperties(['isSubscribed'])
        await writeShares(account, mb.id, shares, ctx)
        if (Object.keys(mailboxPatch).length) await account.store.updateMailbox(mb.id, mailboxPatch, origin, ctx.signal)
        if (rename !== null) await account.store.renameMailbox(mb.id, rename, origin, ctx.signal)
        if ('isSubscribed' in patch) {
          const current = view.mailboxes.get(id) as MailboxInfo
          await view.sync(ctx.signal)
          await account.store.subscribe(
            (view.mailboxes.get(id) ?? current).name,
            patch.isSubscribed as boolean,
            ctx.signal,
          )
          if (!account.isOwn) account.access?.subscriptionsChanged()
        }
        await view.sync(ctx.signal)
        const normalised = shares.length
          ? normalisedShareWith('mailbox', shares, await shareWithFor(account, mb.id, rights, ctx))
          : null
        result.updated[rawId] = normalised ? { shareWith: normalised } : null
      })
    }
    const removeEmails = optBool(args, 'onDestroyRemoveEmails', false)
    const depth = (rawId: string) => view.mailboxes.get(ctx.resolveId(rawId) as MailboxId)?.name.split('/').length ?? 0
    for (const rawId of destroy.toSorted((a, b) => depth(b) - depth(a))) {
      const id = ctx.resolveId(rawId) as MailboxId
      await result.each('destroy', rawId, ctx, async () => {
        const mb = view.mailboxes.get(id)
        if (!mb) throw new SetError('notFound')
        if (mb.name === 'INBOX') throw new SetError('forbidden', 'the inbox cannot be destroyed')
        if (!(await account.store.myRights(id, ctx.signal)).includes('x'))
          throw new SetError('forbidden', 'needs mayDelete')
        if (childrenOf(account, id).length) throw new SetError('mailboxHasChild')
        if (view.mailboxCounts(id).totalEmails && !removeEmails) throw new SetError('mailboxHasEmail')
        await emptyMailbox(account, id, ctx)
        await account.store.deleteMailbox(id, origin, ctx.signal)
        await view.sync(ctx.signal)
        result.destroyed.push(rawId)
      })
    }
    await view.sync(ctx.signal)
    return result.toJSON(account.id, oldState, String(view.states.Mailbox))
  }

  return [
    ['Mailbox/get', { capability: CAP.mail, handler: get }],
    ['Mailbox/changes', { capability: CAP.mail, handler: changes }],
    ['Mailbox/query', { capability: CAP.mail, handler: query }],
    ['Mailbox/queryChanges', { capability: CAP.mail, handler: queryChanges }],
    ['Mailbox/set', { capability: CAP.mail, handler: set }],
  ]
}
