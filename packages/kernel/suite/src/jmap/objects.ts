import type { Args } from './args.ts'
import { JmapAccount, type StoredObject } from './account.ts'
import type { MethodContext, MethodSpec } from './dispatch.ts'
import { MethodError, SetError } from './errors.ts'
import {
  type AccountResolver,
  applyPatch,
  changesArgs,
  checkState,
  getArgs,
  pick,
  SetResult,
  setArgs,
} from './standard.ts'

/** Strips the storage stamps; what the client sees of a stored object. */
export function visible(o: StoredObject): Record<string, unknown> {
  const { createdAt: _c, updatedAt: _u, at: _a, destroyed: _d, ...rest } = o
  return rest
}

/** /get over a metadata-backed type. `seed` fills the type the first time it is read empty. */
export function objectGet(
  type: string,
  resolve: AccountResolver,
  properties: readonly string[],
  seed?: (account: JmapAccount) => Map<string, Record<string, unknown>>,
) {
  return async (args: Args, ctx: MethodContext) => {
    const { account, ids, properties: props } = await getArgs(args, ctx, resolve, { allowAll: true, properties })
    let all = await account.objects(type, ctx.signal)
    if (!all.size && seed) {
      await account.updateObjects(type, (live) => (live.size ? new Map() : seed(account)), ctx.signal)
      all = await account.objects(type, ctx.signal)
    }
    const live = [...all.values()].filter((o) => !o.destroyed)
    const list: Record<string, unknown>[] = []
    const notFound: string[] = []
    for (const id of ids ?? live.map((o) => o.id)) {
      const o = all.get(id)
      if (!o || o.destroyed) notFound.push(id)
      else list.push(pick(visible(o), props))
    }
    return { accountId: account.id, state: JmapAccount.state(all), list, notFound }
  }
}

export function objectChanges(type: string, resolve: AccountResolver) {
  return async (args: Args, ctx: MethodContext) => {
    const { account, since, maxChanges } = await changesArgs(args, ctx, resolve)
    const sinceN = since === null ? -1 : Number(since)
    if (sinceN < 0) throw new MethodError('cannotCalculateChanges', 'unknown state')
    return { accountId: account.id, ...(await account.objectChanges(type, sinceN, maxChanges, ctx.signal)) }
  }
}

/**
 * /get, /set and /changes of a singleton type (RFC 8621 §8 VacationResponse): one object, id `singleton`, that reads
 * as `defaults` until written. `validate` gets the patched object and returns what is stored (without `id`).
 */
export function singletonMethods(
  type: string,
  capability: string,
  resolve: AccountResolver,
  defaults: Readonly<Record<string, unknown>> & { readonly id: 'singleton' },
  validate: (o: Readonly<Record<string, unknown>>) => Record<string, unknown>,
): [string, MethodSpec][] {
  const properties = Object.keys(defaults)
  const current = (stored: StoredObject | undefined) =>
    stored && !stored.destroyed ? { ...defaults, ...visible(stored) } : defaults

  async function get(args: Args, ctx: MethodContext) {
    const { account, ids, properties: props } = await getArgs(args, ctx, resolve, { allowAll: true, properties })
    const all = await account.objects(type, ctx.signal)
    const wantsIt = ids === null || ids.includes('singleton')
    return {
      accountId: account.id,
      state: JmapAccount.state(all),
      list: wantsIt ? [pick(current(all.get('singleton')), props)] : [],
      notFound: (ids ?? []).filter((id) => id !== 'singleton'),
    }
  }

  async function set(args: Args, ctx: MethodContext) {
    const { account, ifInState, create, update, destroy } = await setArgs(args, ctx, resolve)
    const oldState = JmapAccount.state(await account.objects(type, ctx.signal))
    checkState(ifInState, oldState)
    const result = new SetResult()
    for (const cid of Object.keys(create)) result.notCreated[cid] = new SetError('singleton').toJSON()
    for (const id of destroy) result.notDestroyed[id] = new SetError('singleton').toJSON()
    await account.updateObjects(
      type,
      async (live) => {
        const out = new Map<string, Record<string, unknown> | null>()
        for (const [id, patch] of Object.entries(update))
          await result.each('update', id, ctx, async () => {
            if (id !== 'singleton') throw new SetError('notFound')
            out.set('singleton', validate(applyPatch(current(live.get('singleton')), patch)))
            result.updated[id] = null
          })
        return out
      },
      ctx.signal,
    )
    const newState = JmapAccount.state(await account.objects(type, ctx.signal))
    return result.toJSON(account.id, oldState, newState)
  }

  return [
    [`${type}/get`, { capability, handler: get }],
    [`${type}/set`, { capability, handler: set }],
    [
      `${type}/changes`,
      {
        capability,
        // the singleton always exists, so its first write is an update
        handler: async (args, ctx) => {
          const r = await objectChanges(type, resolve)(args, ctx)
          return { ...r, created: [], updated: [...r.created, ...r.updated] }
        },
      },
    ],
  ]
}
