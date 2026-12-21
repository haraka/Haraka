import { type FileNodeId, ROOT_ID, type VisibleNode } from '#files'
import { type Args, only, optBool } from '../args.ts'
import type { MethodContext } from '../dispatch.ts'
import { type AccountResolver, getArgs } from '../standard.ts'
import { asMethod } from './errors.ts'
import { FILENODE_PROPERTIES, nodeObject } from './node.ts'
import { shareWithFor } from './set.ts'
import { filesState } from './state.ts'

/** FileNode/get (D22 §3.2). */
export function fileNodeGet(resolve: AccountResolver) {
  return async (args: Args, ctx: MethodContext): Promise<Record<string, unknown>> => {
    only(args, ['accountId', 'ids', 'properties', 'fetchParents'])
    const { account, ids, properties } = await getArgs(args, ctx, resolve, {
      allowAll: false,
      properties: FILENODE_PROPERTIES,
    })
    const fetchParents = optBool(args, 'fetchParents', false)
    const view = await account.files(ctx.signal)
    const wanted = properties ? new Set(properties) : null
    return asMethod(async () => {
      const state = filesState(await view.token(ctx.signal))
      const found = new Map<string, VisibleNode>()
      for (const n of await view.get(ids as FileNodeId[], ctx.signal)) found.set(n.id, n)
      const nodes = (ids as string[]).flatMap((id) => found.get(id) ?? [])
      const listed = new Set(nodes.map((n) => n.id))
      const parents: VisibleNode[] = []
      if (fetchParents)
        // nearest first, each ancestor once, after every requested node
        for (const node of nodes)
          for (const a of (await view.ancestors(node.id, ctx.signal)).toReversed()) {
            if (a.id === node.id || a.id === ROOT_ID || listed.has(a.id)) continue
            listed.add(a.id)
            parents.push(a)
          }
      const list: Record<string, unknown>[] = []
      for (const node of [...nodes, ...parents])
        list.push(
          nodeObject(node, wanted, {
            shareWith: wanted && !wanted.has('shareWith') ? null : await shareWithFor(view, node, ctx.signal),
          }),
        )
      ctx.spend(JSON.stringify(list).length)
      return {
        accountId: account.id,
        state,
        list,
        notFound: (ids as string[]).filter((id) => !found.has(id)),
      }
    })
  }
}
