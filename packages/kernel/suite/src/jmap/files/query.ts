import type { FileNodeId } from '#files'
import { type Args, only, optBool, optInt, optStr, optUint, str } from '../args.ts'
import type { MethodContext } from '../dispatch.ts'
import { MethodError } from '../errors.ts'
import type { AccountResolver } from '../standard.ts'
import { nodeChanges } from './changes.ts'
import { asMethod } from './errors.ts'
import { parseQuery } from './filter.ts'
import { filesState } from './state.ts'

/** FileNode/query (D22 §3.6, RFC 8620 §5.5). */
export function fileNodeQuery(resolve: AccountResolver) {
  return async (args: Args, ctx: MethodContext): Promise<Record<string, unknown>> => {
    only(args, [
      'accountId',
      'filter',
      'sort',
      'position',
      'anchor',
      'anchorOffset',
      'limit',
      'calculateTotal',
      'depth',
    ])
    const account = await resolve(ctx, str(args, 'accountId'))
    const parsed = parseQuery(args, ctx.resolveId)
    const position = optInt(args, 'position') ?? 0
    const anchor = optStr(args, 'anchor')
    const anchorOffset = optInt(args, 'anchorOffset') ?? 0
    const requested = optUint(args, 'limit')
    const cap = ctx.limits.maxObjectsInGet
    const limit = Math.min(requested ?? cap, cap)
    const calculateTotal = optBool(args, 'calculateTotal', false)
    const view = await account.files(ctx.signal)
    return asMethod(async () => {
      const queryState = filesState(await view.token(ctx.signal))
      let ids: readonly FileNodeId[]
      let total: number
      let at = position
      if (anchor !== null || position < 0) {
        const all = await view.query(parsed.query, { position: 0, limit: null }, ctx.signal)
        if (anchor !== null) {
          const found = all.ids.indexOf(ctx.resolveId(anchor) as FileNodeId)
          if (found < 0) throw new MethodError('anchorNotFound')
          at = Math.max(0, found + anchorOffset)
        } else at = Math.max(0, all.total + position)
        ids = all.ids.slice(at, at + limit)
        total = all.total
      } else {
        const page = await view.query(parsed.query, { position, limit }, ctx.signal)
        ids = page.ids
        total = page.total
      }
      return {
        accountId: account.id,
        queryState,
        canCalculateChanges: parsed.canCalculateChanges,
        position: at,
        ids,
        ...(calculateTotal ? { total } : {}),
        ...(requested === limit ? {} : { limit }),
      }
    })
  }
}

/**
 * FileNode/queryChanges (D22 §3.7, RFC 8620 §5.6). Every changed node leaves the result and the ones that still match
 * come back at their index, as Mailbox/queryChanges does.
 */
export function fileNodeQueryChanges(resolve: AccountResolver) {
  return async (args: Args, ctx: MethodContext): Promise<Record<string, unknown>> => {
    only(args, ['accountId', 'filter', 'sort', 'sinceQueryState', 'maxChanges', 'upToId', 'calculateTotal', 'depth'])
    const account = await resolve(ctx, str(args, 'accountId'))
    const parsed = parseQuery(args, ctx.resolveId)
    const since = str(args, 'sinceQueryState')
    const maxChanges = optUint(args, 'maxChanges')
    if (maxChanges === 0) throw new MethodError('invalidArguments', 'maxChanges must be positive')
    const calculateTotal = optBool(args, 'calculateTotal', false)
    const view = await account.files(ctx.signal)
    if (!parsed.canCalculateChanges) throw new MethodError('cannotCalculateChanges', 'this query cannot be followed')
    const changes = await nodeChanges(view, since, null, ctx.signal)
    const changed = changes.created.length + changes.updated.length + changes.destroyed.length
    if (changes.hasMoreChanges || (maxChanges !== null && changed > maxChanges))
      throw new MethodError('tooManyChanges', `more than ${maxChanges ?? 'the window of'} changes`)
    const all = await asMethod(() => view.query(parsed.query, { position: 0, limit: null }, ctx.signal))
    const index = new Map(all.ids.map((id, i) => [id as string, i]))
    return {
      accountId: account.id,
      oldQueryState: since,
      newQueryState: changes.newState,
      ...(calculateTotal ? { total: all.total } : {}),
      removed: [...changes.updated, ...changes.destroyed],
      added: [...changes.created, ...changes.updated]
        .filter((id) => index.has(id))
        .map((id) => ({ id, index: index.get(id) as number }))
        .toSorted((a, b) => a.index - b.index),
    }
  }
}
