import type { Args } from './args.ts'
import { JmapAccount, type StoredObject } from './account.ts'
import type { MethodContext } from './dispatch.ts'
import { MethodError } from './errors.ts'
import { type AccountResolver, changesArgs, getArgs, pick } from './standard.ts'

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
