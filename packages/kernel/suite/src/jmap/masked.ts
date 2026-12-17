import type { PrincipalId } from 'haraka/core'
import {
  DirectoryError,
  type MaskedEmail,
  type MaskedEmailPatch,
  type MaskedEmailStore,
  maskedFieldProblem,
} from '#auth'
import type { JmapAccount } from './account.ts'
import type { Args } from './args.ts'
import type { MethodContext, MethodSpec } from './dispatch.ts'
import { invalidProperties, MethodError, SetError } from './errors.ts'
import { utcDate } from './mail/headers.ts'
import {
  type AccountResolver,
  applyPatch,
  changesArgs,
  checkState,
  getArgs,
  patchedProperties,
  pick,
  SetResult,
  setArgs,
} from './standard.ts'

/**
 * Fastmail's MaskedEmail extension, from its public documentation (https://www.fastmail.com/dev/): the capability,
 * the type and its /get and /set. /changes is the RFC 8620 §5.2 method over the same states.
 */
export const MASKED_EMAIL_CAPABILITY = 'https://www.fastmail.com/dev/maskedemail'

export const MASKED_EMAIL_PROPERTIES = [
  'id',
  'email',
  'state',
  'forDomain',
  'description',
  'lastMessageAt',
  'createdAt',
  'createdBy',
  'url',
]

const WRITABLE = ['state', 'forDomain', 'description', 'url']

/** Who made an address when the request does not say: `JmapPrincipal.client` names the client otherwise. */
export const DEFAULT_CREATED_BY = 'JMAP'

export function maskedEmailObject(m: MaskedEmail): Record<string, unknown> {
  return {
    id: m.id,
    email: m.email,
    state: m.state,
    forDomain: m.forDomain,
    description: m.description,
    lastMessageAt: m.lastMessageAt === null ? null : utcDate(m.lastMessageAt),
    createdAt: utcDate(m.createdAt),
    createdBy: m.createdBy,
    url: m.url,
  }
}

/** The store and the principal whose addresses `account` holds; null when it has none (another's account). */
export function maskedOf(
  store: MaskedEmailStore | undefined,
  account: JmapAccount,
): { readonly store: MaskedEmailStore; readonly principal: PrincipalId } | null {
  const principal = account.owner.principalId
  return store && account.isOwn && principal ? { store, principal } : null
}

function setErrorOf(err: unknown, prefixed: boolean): SetError {
  if (!(err instanceof DirectoryError)) throw err
  switch (err.code) {
    case 'DIRECTORY_NOT_FOUND':
      return new SetError('notFound', err.message)
    case 'DIRECTORY_LIMIT':
      return new SetError('rateLimit', err.message)
    case 'DIRECTORY_CONFLICT':
      return prefixed ? invalidProperties(['emailPrefix'], err.message) : new SetError('forbidden', err.message)
    case 'DIRECTORY_INVALID':
      return new SetError('forbidden', err.message)
  }
  throw err
}

const checked = (input: Record<string, unknown>, creating: boolean) => {
  const problem = maskedFieldProblem(input as MaskedEmailPatch, creating)
  if (problem) throw invalidProperties([problem.property], problem.message)
}

/** `MaskedEmail/get|set|changes` in the user's own account. */
export function maskedEmailMethods(
  resolve: AccountResolver,
  masked: () => MaskedEmailStore | undefined,
): [string, MethodSpec][] {
  const open = (account: JmapAccount) => {
    const found = maskedOf(masked(), account)
    if (!found) throw new MethodError('accountNotSupportedByMethod', 'this server keeps no masked addresses')
    return found
  }

  async function get(args: Args, ctx: MethodContext) {
    const { account, ids, properties } = await getArgs(args, ctx, resolve, {
      allowAll: true,
      properties: MASKED_EMAIL_PROPERTIES,
    })
    const { store, principal } = open(account)
    const all = new Map((await store.list(principal, ctx.signal)).map((m) => [m.id, maskedEmailObject(m)]))
    const wanted = ids ?? [...all.keys()]
    return {
      accountId: account.id,
      state: await store.state(principal, ctx.signal),
      list: wanted.flatMap((id) => {
        const m = all.get(id)
        return m ? [pick(m, properties)] : []
      }),
      notFound: wanted.filter((id) => !all.has(id)),
    }
  }

  async function set(args: Args, ctx: MethodContext) {
    const { account, ifInState, create, update, destroy } = await setArgs(args, ctx, resolve)
    const { store, principal } = open(account)
    const oldState = await store.state(principal, ctx.signal)
    checkState(ifInState, oldState)
    const result = new SetResult()
    for (const [cid, obj] of Object.entries(create))
      await result.each('create', cid, ctx, async () => {
        const bad = Object.keys(obj).filter((p) => !WRITABLE.includes(p) && p !== 'emailPrefix')
        if (bad.length) throw invalidProperties(bad, 'server-set or unknown')
        checked(obj, true)
        const input = { ...obj, createdBy: ctx.principal.client ?? DEFAULT_CREATED_BY }
        const m = await store
          .create(principal, input as Parameters<MaskedEmailStore['create']>[1], ctx.signal)
          .catch((err) => {
            throw setErrorOf(err, obj.emailPrefix !== undefined)
          })
        ctx.createdIds.set(cid, m.id)
        result.created[cid] = maskedEmailObject(m)
      })
    if (Object.keys(update).length) {
      const current = new Map((await store.list(principal, ctx.signal)).map((m) => [m.id, maskedEmailObject(m)]))
      for (const [rawId, patch] of Object.entries(update))
        await result.each('update', rawId, ctx, async () => {
          const id = ctx.resolveId(rawId)
          const before = current.get(id)
          if (!before) throw new SetError('notFound')
          const touched = patchedProperties(patch)
          const immutable = touched.filter((p) => !WRITABLE.includes(p))
          if (immutable.length) throw invalidProperties(immutable, 'server-set')
          const next = applyPatch(before, patch)
          const change: Record<string, unknown> = {}
          for (const p of touched) {
            if (next[p] === undefined && p !== 'url') throw invalidProperties([p], `${p} cannot be removed`)
            change[p] = next[p] ?? null
          }
          checked(change, false)
          await store.update(principal, id, change as MaskedEmailPatch, ctx.signal).catch((err) => {
            throw setErrorOf(err, false)
          })
          result.updated[rawId] = null
        })
    }
    for (const rawId of destroy)
      await result.each('destroy', rawId, ctx, async () => {
        await store.destroy(principal, ctx.resolveId(rawId), ctx.signal).catch((err) => {
          throw setErrorOf(err, false)
        })
        result.destroyed.push(rawId)
      })
    return result.toJSON(account.id, oldState, await store.state(principal, ctx.signal))
  }

  async function changes(args: Args, ctx: MethodContext) {
    const { account, since, maxChanges } = await changesArgs(args, ctx, resolve)
    const { store, principal } = open(account)
    if (since === null) throw new MethodError('cannotCalculateChanges', 'unknown state')
    try {
      return { accountId: account.id, ...(await store.changes(principal, String(since), maxChanges, ctx.signal)) }
    } catch (err) {
      if (err instanceof DirectoryError && (err.code === 'DIRECTORY_INVALID' || err.code === 'DIRECTORY_LIMIT'))
        throw new MethodError('cannotCalculateChanges', err.message)
      throw err
    }
  }

  return [
    ['MaskedEmail/get', { capability: MASKED_EMAIL_CAPABILITY, handler: get }],
    ['MaskedEmail/set', { capability: MASKED_EMAIL_CAPABILITY, handler: set }],
    ['MaskedEmail/changes', { capability: MASKED_EMAIL_CAPABILITY, handler: changes }],
  ]
}
