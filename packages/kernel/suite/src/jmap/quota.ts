import { type Args, optObject, optStrList, str } from './args.ts'
import type { JmapAccount } from './account.ts'
import type { MethodContext, MethodSpec } from './dispatch.ts'
import { MethodError } from './errors.ts'
import { CAP } from './protocol.ts'
import { type AccountResolver, changesArgs, getArgs, pick } from './standard.ts'

export const QUOTA_PROPERTIES = [
  'id',
  'resourceType',
  'used',
  'hardLimit',
  'scope',
  'name',
  'types',
  'warnLimit',
  'softLimit',
  'description',
]

/**
 * RFC 9425 quotas from the store's usage counters and the directory's limits. A resource without a limit has no
 * quota object: RFC 9425 requires a `hardLimit`.
 */
export async function quotas(account: JmapAccount, ctx: MethodContext): Promise<Record<string, unknown>[]> {
  const roots = await account.store.quota(ctx.signal)
  const usage = (resource: 'STORAGE' | 'MESSAGE') =>
    roots.reduce((n, r) => n + (r.resources.get(resource)?.usage ?? 0), 0)
  const limitFrom = (resource: 'STORAGE' | 'MESSAGE') => {
    const store = roots.map((r) => r.resources.get(resource)?.limit).find((l) => l !== null && l !== undefined)
    const dir = resource === 'STORAGE' ? account.owner.quota?.storage : account.owner.quota?.messages
    return dir ?? store ?? null
  }
  const out: Record<string, unknown>[] = []
  const storage = limitFrom('STORAGE')
  if (storage !== null)
    out.push({
      id: 'storage',
      resourceType: 'octets',
      used: usage('STORAGE'),
      hardLimit: storage,
      scope: 'account',
      name: 'Mail storage',
      types: ['Email'],
    })
  const messages = limitFrom('MESSAGE')
  if (messages !== null)
    out.push({
      id: 'messages',
      resourceType: 'count',
      used: usage('MESSAGE'),
      hardLimit: messages,
      scope: 'account',
      name: 'Messages',
      types: ['Email'],
    })
  return out
}

export function quotaMethods(resolve: AccountResolver): [string, MethodSpec][] {
  const synced: AccountResolver = async (ctx, id) => {
    const account = await resolve(ctx, id)
    await account.view.sync(ctx.signal)
    return account
  }
  /** Usage moves with every email change, so the Email state is the quota state. */
  const state = (account: JmapAccount) => String(account.view.states.Email)

  async function get(args: Args, ctx: MethodContext) {
    const { account, ids, properties } = await getArgs(args, ctx, synced, {
      allowAll: true,
      properties: QUOTA_PROPERTIES,
    })
    const all = await quotas(account, ctx)
    const byId = new Map(all.map((q) => [q.id as string, q]))
    const wanted = ids ?? [...byId.keys()]
    return {
      accountId: account.id,
      state: state(account),
      list: wanted.filter((id) => byId.has(id)).map((id) => pick(byId.get(id) as Record<string, unknown>, properties)),
      notFound: wanted.filter((id) => !byId.has(id)),
    }
  }

  async function changes(args: Args, ctx: MethodContext) {
    const { account, since } = await changesArgs(args, ctx, synced)
    if (since === null || since > account.view.modseq) throw new MethodError('cannotCalculateChanges')
    const changed = since < account.view.states.Email
    return {
      accountId: account.id,
      oldState: String(since),
      newState: changed ? state(account) : String(since),
      hasMoreChanges: false,
      created: [],
      updated: changed ? (await quotas(account, ctx)).map((q) => q.id) : [],
      destroyed: [],
      updatedProperties: changed ? ['used'] : null,
    }
  }

  async function query(args: Args, ctx: MethodContext) {
    const account = await synced(ctx, str(args, 'accountId'))
    const filter = optObject(args, 'filter') ?? {}
    for (const k of ['scope', 'resourceType']) if (filter[k] !== undefined) optStrList(filter, k)
    for (const k of ['name', 'type']) if (filter[k] !== undefined) str(filter, k)
    const all = (await quotas(account, ctx)).filter(
      (q) =>
        (filter.scope === undefined || (filter.scope as string[]).includes(q.scope as string)) &&
        (filter.name === undefined || q.name === filter.name) &&
        (filter.resourceType === undefined || (filter.resourceType as string[]).includes(q.resourceType as string)) &&
        (filter.type === undefined || (q.types as string[]).includes(filter.type as string)),
    )
    return {
      accountId: account.id,
      queryState: state(account),
      canCalculateChanges: false,
      position: 0,
      ids: all.map((q) => q.id),
      ...(args.calculateTotal === true ? { total: all.length } : {}),
    }
  }

  async function queryChanges(args: Args, ctx: MethodContext): Promise<Record<string, unknown>> {
    await resolve(ctx, str(args, 'accountId'))
    throw new MethodError('cannotCalculateChanges', 'Quota/queryChanges is not supported; query again')
  }

  return [
    ['Quota/get', { capability: CAP.quota, handler: get }],
    ['Quota/changes', { capability: CAP.quota, handler: changes }],
    ['Quota/query', { capability: CAP.quota, handler: query }],
    ['Quota/queryChanges', { capability: CAP.quota, handler: queryChanges }],
  ]
}
