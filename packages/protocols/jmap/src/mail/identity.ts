import { createHash } from 'node:crypto'
import { ownsAddress, type SubmissionRight, submissionRight } from 'haraka-suite/store'
import { JmapAccount, newObjectId } from '../account.ts'
import type { Args } from '../args.ts'
import type { MethodContext, MethodSpec } from '../dispatch.ts'
import { invalidProperties, MethodError, SetError } from '../errors.ts'
import { objectChanges, objectGet, visible } from '../objects.ts'
import { CAP } from '../protocol.ts'
import type { SharingContext } from '../share.ts'
import {
  type AccountResolver,
  applyPatch,
  changesArgs,
  checkState,
  getArgs,
  pick,
  SetResult,
  setArgs,
} from '../standard.ts'

export const IDENTITY_PROPERTIES = [
  'id',
  'name',
  'email',
  'replyTo',
  'bcc',
  'textSignature',
  'htmlSignature',
  'mayDelete',
]

/** May the account's owner send as `email`? Exact address, or `*@domain` granted in the directory. */
export function maySendAs(account: Pick<JmapAccount, 'owner'>, email: string): boolean {
  return ownsAddress(account.owner.emails, email)
}

const addresses = (v: unknown, property: string) => {
  if (v === null || v === undefined) return null
  if (!Array.isArray(v) || !v.every((a) => typeof a?.email === 'string')) throw invalidProperties([property])
  return v.map((a) => ({ name: typeof a.name === 'string' ? a.name : null, email: a.email as string }))
}

function identity(obj: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const str = (p: string) => {
    const v = obj[p] ?? ''
    if (typeof v !== 'string') throw invalidProperties([p])
    return v
  }
  return {
    name: str('name'),
    email: str('email'),
    replyTo: addresses(obj.replyTo, 'replyTo'),
    bcc: addresses(obj.bcc, 'bcc'),
    textSignature: str('textSignature'),
    htmlSignature: str('htmlSignature'),
    mayDelete: true,
  }
}

/** One identity per directory address the first time the account is read; those cannot be deleted. */
function seed(account: JmapAccount) {
  const out = new Map<string, Record<string, unknown>>()
  for (const email of account.owner.emails.filter((e) => !e.startsWith('*@'))) {
    out.set(newObjectId('i'), { ...identity({ name: account.owner.name, email }), mayDelete: false })
  }
  return out
}

/**
 * A From address may be used in `account` when the shared rule allows it (`submissionRight`); in another's
 * account only that account's addresses.
 */
export function usableIn(account: JmapAccount, right: SubmissionRight | null): boolean {
  return right !== null && (account.isOwn || (right.account === account.id && right.mode !== 'own'))
}

/**
 * Identities in another's account: one per owner address, read-only, and only while the user holds a send right
 * there (DESIGN §5.2). They are derived, not stored: the owner's own Identity objects are its private metadata.
 */
async function sharedIdentities(account: JmapAccount, shared: SharingContext, ctx: MethodContext) {
  const listed = (await shared.accessible(ctx)).find((a) => a.account === account.id)
  if (!listed?.send) return []
  return account.owner.emails
    .filter((e) => !e.startsWith('*@'))
    .map((email) => ({
      id: `i${createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 20)}`,
      ...identity({ name: account.owner.name, email }),
      mayDelete: false,
    }))
}

const listState = (list: readonly unknown[]) =>
  `s${createHash('sha256').update(JSON.stringify(list)).digest('hex').slice(0, 16)}`

/** The identities a submission in `account` may name. */
export async function identitiesOf(account: JmapAccount, shared: SharingContext, ctx: MethodContext) {
  if (account.isOwn)
    return new Map([...(await account.live('Identity', ctx.signal))].map(([id, o]) => [id, visible(o)]))
  return new Map((await sharedIdentities(account, shared, ctx)).map((i) => [i.id, i as Record<string, unknown>]))
}

export function identityMethods(resolve: AccountResolver, shared: SharingContext): [string, MethodSpec][] {
  const getOwn = objectGet('Identity', resolve, IDENTITY_PROPERTIES, seed)

  async function get(args: Args, ctx: MethodContext) {
    const { account, ids, properties } = await getArgs(args, ctx, resolve, {
      allowAll: true,
      properties: IDENTITY_PROPERTIES,
    })
    if (account.isOwn) return getOwn(args, ctx)
    const all = await sharedIdentities(account, shared, ctx)
    const byId = new Map(all.map((i) => [i.id, i]))
    const wanted = ids ?? [...byId.keys()]
    return {
      accountId: account.id,
      state: listState(all),
      list: wanted.flatMap((id) => {
        const i = byId.get(id)
        return i ? [pick(i, properties)] : []
      }),
      notFound: wanted.filter((id) => !byId.has(id)),
    }
  }

  const changesOwn = objectChanges('Identity', resolve)
  async function changes(args: Args, ctx: MethodContext) {
    const { account } = await changesArgs(args, ctx, resolve)
    if (account.isOwn) return changesOwn(args, ctx)
    const state = listState(await sharedIdentities(account, shared, ctx))
    if (args.sinceState !== state) throw new MethodError('cannotCalculateChanges', 'get the identities again')
    return {
      accountId: account.id,
      oldState: state,
      newState: state,
      hasMoreChanges: false,
      created: [],
      updated: [],
      destroyed: [],
    }
  }

  async function set(args: Args, ctx: MethodContext) {
    const { account, ifInState, create, update, destroy } = await setArgs(args, ctx, resolve)
    if (!account.isOwn) {
      const state = listState(await sharedIdentities(account, shared, ctx))
      checkState(ifInState, state)
      const result = new SetResult()
      const refuse = async () => {
        throw new SetError('forbidden', "another account's identities come from its owner")
      }
      for (const id of Object.keys(create)) await result.each('create', id, ctx, refuse)
      for (const id of Object.keys(update)) await result.each('update', id, ctx, refuse)
      for (const id of destroy) await result.each('destroy', id, ctx, refuse)
      return result.toJSON(account.id, state, state)
    }
    if (!(await account.objects('Identity', ctx.signal)).size) await get({ accountId: account.id }, ctx)
    const before = await account.objects('Identity', ctx.signal)
    const oldState = JmapAccount.state(before)
    checkState(ifInState, oldState)
    const result = new SetResult()
    const created = new Map<string, string>()
    await account.updateObjects(
      'Identity',
      async (live) => {
        const out = new Map<string, Record<string, unknown> | null>()
        for (const [cid, obj] of Object.entries(create))
          await result.each('create', cid, ctx, async () => {
            for (const p of Object.keys(obj))
              if (!IDENTITY_PROPERTIES.includes(p) || p === 'id' || p === 'mayDelete') throw invalidProperties([p])
            const value = identity(obj)
            const right = await submissionRight(
              shared.sharing,
              await shared.actor(ctx),
              ctx.principal.emails,
              value.email as string,
              ctx.signal,
            )
            if (!usableIn(account, right)) throw new SetError('forbiddenFrom', 'not an address you may send as')
            const id = newObjectId('i')
            out.set(id, value)
            created.set(cid, id)
            result.created[cid] = { id, mayDelete: true }
          })
        for (const [rawId, patch] of Object.entries(update))
          await result.each('update', rawId, ctx, async () => {
            const id = ctx.resolveId(rawId)
            const current = live.get(id)
            if (!current) throw new SetError('notFound')
            if ('email' in patch && patch.email !== current.email) throw invalidProperties(['email'], 'immutable')
            if ('id' in patch || 'mayDelete' in patch)
              throw invalidProperties(['id', 'mayDelete'].filter((p) => p in patch))
            const next = applyPatch(visible(current), patch)
            out.set(id, { ...identity(next), mayDelete: current.mayDelete })
            result.updated[rawId] = null
          })
        for (const rawId of destroy)
          await result.each('destroy', rawId, ctx, async () => {
            const id = ctx.resolveId(rawId)
            const current = live.get(id)
            if (!current) throw new SetError('notFound')
            if (current.mayDelete === false) throw new SetError('forbidden', 'this identity comes from the directory')
            out.set(id, null)
            result.destroyed.push(rawId)
          })
        return out
      },
      ctx.signal,
    )
    for (const [cid, id] of created) ctx.createdIds.set(cid, id)
    const after = await account.objects('Identity', ctx.signal)
    return result.toJSON(account.id, oldState, JmapAccount.state(after))
  }

  return [
    ['Identity/get', { capability: CAP.submission, handler: get }],
    ['Identity/changes', { capability: CAP.submission, handler: changes }],
    ['Identity/set', { capability: CAP.submission, handler: set }],
  ]
}
