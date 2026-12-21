import { type Args, optObject, optStrList, str } from './args.ts'
import type { JmapAccount } from './account.ts'
import type { MethodContext, MethodSpec } from './dispatch.ts'
import { MethodError } from './errors.ts'
import { CAP } from './protocol.ts'
import { parseQuotaState, quotaState } from './files/state.ts'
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
 * quota object: RFC 9425 requires a `hardLimit`. With files, `storage` is the shared pool of mail, calendars,
 * contacts and files (CORE.md §4), and `filenodes` counts files and folders; both name `FileNode` in `types` only
 * for a request that uses the FileNode capability (RFC 9425 §4.1).
 */
export async function quotas(account: JmapAccount, ctx: MethodContext): Promise<Record<string, unknown>[]> {
  const view = ctx.using.has(CAP.filenode) ? await account.filesOrNull(ctx.signal) : null
  const pool = view ? await view.quota(ctx.signal) : null
  const roots = account.hasMail ? await account.store.quota(ctx.signal) : []
  const usage = (resource: 'STORAGE' | 'MESSAGE') =>
    roots.reduce((n, r) => n + (r.resources.get(resource)?.usage ?? 0), 0)
  const limitFrom = (resource: 'STORAGE' | 'MESSAGE') => {
    const store = roots.map((r) => r.resources.get(resource)?.limit).find((l) => l !== null && l !== undefined)
    const dir = resource === 'STORAGE' ? account.owner.quota?.storage : account.owner.quota?.messages
    return dir ?? store ?? null
  }
  const out: Record<string, unknown>[] = []
  // the pool's limit is the directory's, read by the same service that holds the files
  const storage = pool ? pool.limit : limitFrom('STORAGE')
  if (storage !== null)
    out.push({
      id: 'storage',
      resourceType: 'octets',
      used: pool ? pool.used : usage('STORAGE'),
      hardLimit: storage,
      scope: 'account',
      name: pool ? 'Storage' : 'Mail storage',
      types: [...(account.hasMail ? ['Email'] : []), ...(pool ? ['FileNode'] : [])],
    })
  const messages = account.hasMail ? limitFrom('MESSAGE') : null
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
  if (pool && pool.maxNodes !== null)
    out.push({
      id: 'filenodes',
      resourceType: 'count',
      used: pool.files.nodes,
      hardLimit: pool.maxNodes,
      scope: 'account',
      name: 'Files',
      types: ['FileNode'],
    })
  return out
}

export function quotaMethods(resolve: AccountResolver): [string, MethodSpec][] {
  const synced: AccountResolver = async (ctx, id) => {
    const account = await resolve(ctx, id)
    if (account.hasMail) await account.view.sync(ctx.signal)
    return account
  }
  /** Usage moves with every email change and every file change: the state has both halves. */
  const parts = async (account: JmapAccount, ctx: MethodContext) => ({
    mail: account.hasMail ? account.view.states.Email : null,
    files: (await (await account.filesOrNull(ctx.signal))?.token(ctx.signal)) ?? null,
  })
  const state = async (account: JmapAccount, ctx: MethodContext) => {
    const p = await parts(account, ctx)
    return quotaState(p.mail, p.files)
  }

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
      state: await state(account, ctx),
      list: wanted.filter((id) => byId.has(id)).map((id) => pick(byId.get(id) as Record<string, unknown>, properties)),
      notFound: wanted.filter((id) => !byId.has(id)),
    }
  }

  async function changes(args: Args, ctx: MethodContext) {
    const { account } = await changesArgs(args, ctx, synced)
    const since = parseQuotaState(str(args, 'sinceState'))
    const now = await parts(account, ctx)
    if (
      since === null ||
      (now.mail === null ? since.mail !== 0n : since.mail > account.view.modseq) ||
      (since.files !== null && (now.files === null || since.files > now.files))
    )
      throw new MethodError('cannotCalculateChanges')
    // a state from before the account had files lacks the files half: files moved since
    const mailMoved = now.mail !== null && since.mail < now.mail
    const filesMoved = now.files !== null && (since.files === null || since.files < now.files)
    const changed = mailMoved || filesMoved
    // the pool holds both, the message count only mail, the node count only files
    const moved = new Set([
      ...(mailMoved ? ['messages'] : []),
      ...(filesMoved ? ['filenodes'] : []),
      ...(changed ? ['storage'] : []),
    ])
    return {
      accountId: account.id,
      oldState: str(args, 'sinceState'),
      newState: changed ? quotaState(now.mail, now.files) : str(args, 'sinceState'),
      hasMoreChanges: false,
      created: [],
      updated: (await quotas(account, ctx)).map((q) => q.id).filter((id) => moved.has(id as string)),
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
      queryState: await state(account, ctx),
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
