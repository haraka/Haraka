import { createHash } from 'node:crypto'
import { type Grantee, parseRights, type ShareKind } from 'haraka/core'
import { type AccountShare, type SendRight, StoreError } from 'haraka-suite/store'
import { type Args, isObject } from './args.ts'
import type { JmapAccount } from './account.ts'
import type { MethodContext, MethodSpec } from './dispatch.ts'
import { invalidProperties, MethodError, SetError } from './errors.ts'
import type { SharingContext } from './share.ts'
import { granteeOfJmapId, jmapPrincipalId } from './sharing.ts'
import { type AccountResolver, applyPatch, checkState, getArgs, pick, SetResult, setArgs } from './standard.ts'

/** Vendor capability for account shares: delegation and team mailboxes from the JMAP-only webmail. */
export const DELEGATION_CAPABILITY = 'https://harakamail.com/jmap/delegation'

export const DELEGATION_PROPERTIES = ['id', 'principalId', 'rights', 'send']

const KINDS: readonly ShareKind[] = ['mailbox', 'calendar', 'addressbook']

/**
 * A Delegation is one `AccountShare` of the account: `rights` are the per-kind templates as RFC 4314 letters (the
 * stored form; `PRESETS` in `haraka/core` names the usual ones), `send` the send right. The id is the
 * grantee's JMAP principal id.
 */
const delegationOf = (s: AccountShare) => ({
  id: jmapPrincipalId(s.grantee),
  principalId: jmapPrincipalId(s.grantee),
  rights: { ...s.rights },
  send: s.send,
})

const stateOf = (shares: readonly AccountShare[]) =>
  createHash('sha256').update(JSON.stringify(shares)).digest('hex').slice(0, 16)

/** The validated share a Delegation object asks for. */
function shareOf(grantee: Grantee, o: Readonly<Record<string, unknown>>): AccountShare {
  const bad = Object.keys(o).filter((k) => !DELEGATION_PROPERTIES.includes(k))
  const rights: Partial<Record<ShareKind, string>> = {}
  const asked = o.rights ?? {}
  if (!isObject(asked) || Object.keys(asked).some((k) => !KINDS.includes(k as ShareKind))) bad.push('rights')
  else
    for (const kind of KINDS) {
      const text = asked[kind]
      if (text === undefined || text === null) continue
      const parsed = typeof text === 'string' ? parseRights(kind, text) : null
      if (parsed === null) bad.push(`rights/${kind}`)
      else if (parsed) rights[kind] = parsed
    }
  const send = o.send ?? null
  if (send !== null && send !== 'as' && send !== 'on-behalf') bad.push('send')
  if (bad.length) throw invalidProperties(bad)
  return { grantee, rights, send: send as SendRight | null }
}

/** `Delegation/get` and `Delegation/set` over `SharingService.accountShares` / `setAccountShare`, in the user's own account. */
export function delegationMethods(shared: SharingContext): [string, MethodSpec][] {
  const shares = async (account: JmapAccount, ctx: MethodContext) => {
    try {
      return (await shared.sharing.accountShares(await shared.actor(ctx), account.id, ctx.signal)).shares
    } catch (err) {
      if (err instanceof StoreError && err.code === 'STORE_NO_PERMISSION')
        throw new MethodError('forbidden', 'only the owner manages delegation')
      throw err
    }
  }
  const resolve: AccountResolver = (ctx, id) => shared.own(ctx, id)

  async function get(args: Args, ctx: MethodContext) {
    const { account, ids, properties } = await getArgs(args, ctx, resolve, {
      allowAll: true,
      properties: DELEGATION_PROPERTIES,
    })
    const all = await shares(account, ctx)
    const byId = new Map(all.map((s) => [jmapPrincipalId(s.grantee), s]))
    const wanted = ids ?? [...byId.keys()]
    return {
      accountId: account.id,
      state: stateOf(all),
      list: wanted.flatMap((id) => {
        const s = byId.get(id)
        return s ? [pick(delegationOf(s), properties)] : []
      }),
      notFound: wanted.filter((id) => !byId.has(id)),
    }
  }

  async function set(args: Args, ctx: MethodContext) {
    const { account, ifInState, create, update, destroy } = await setArgs(args, ctx, resolve)
    const before = await shares(account, ctx)
    const oldState = stateOf(before)
    checkState(ifInState, oldState)
    const actor = await shared.actor(ctx)
    const current = new Map(before.map((s) => [jmapPrincipalId(s.grantee), s]))
    const result = new SetResult()
    const write = async (share: AccountShare | { grantee: Grantee; remove: true }) => {
      try {
        await shared.sharing.setAccountShare(actor, account.id, share, ctx.signal)
      } catch (err) {
        // unknown, foreign and non-target principals get one answer
        if (err instanceof StoreError && err.code === 'STORE_NO_PERMISSION')
          throw new SetError('forbidden', err.message)
        if (err instanceof StoreError && err.code === 'STORE_CANNOT')
          throw invalidProperties(['principalId'], err.message)
        throw err
      }
    }
    for (const [cid, obj] of Object.entries(create))
      await result.each('create', cid, ctx, async () => {
        const id = typeof obj.principalId === 'string' ? ctx.resolveId(obj.principalId) : ''
        const grantee = granteeOfJmapId(id)
        if (grantee === null) throw invalidProperties(['principalId'])
        if (current.has(id)) throw new SetError('alreadyExists', 'this principal has a delegation', { existingId: id })
        const { principalId: _p, id: _i, ...rest } = obj
        const share = shareOf(grantee, rest)
        await write(share)
        current.set(id, share)
        ctx.createdIds.set(cid, id)
        result.created[cid] = { id }
      })
    for (const [rawId, patch] of Object.entries(update))
      await result.each('update', rawId, ctx, async () => {
        const id = ctx.resolveId(rawId)
        const existing = current.get(id)
        if (!existing) throw new SetError('notFound')
        const { id: _i, principalId, ...next } = applyPatch(delegationOf(existing), patch)
        if (principalId !== id) throw invalidProperties(['principalId'], 'immutable')
        const share = shareOf(existing.grantee, next)
        await write(share)
        current.set(id, share)
        result.updated[rawId] = null
      })
    for (const rawId of destroy)
      await result.each('destroy', rawId, ctx, async () => {
        const id = ctx.resolveId(rawId)
        const existing = current.get(id)
        if (!existing) throw new SetError('notFound')
        await write({ grantee: existing.grantee, remove: true })
        current.delete(id)
        result.destroyed.push(rawId)
      })
    return result.toJSON(account.id, oldState, stateOf(await shares(account, ctx)))
  }

  return [
    ['Delegation/get', { capability: DELEGATION_CAPABILITY, handler: get }],
    ['Delegation/set', { capability: DELEGATION_CAPABILITY, handler: set }],
  ]
}
