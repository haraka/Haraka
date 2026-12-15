import { type Args, isObject, optInt, optStr, optStrList, optUint, str } from './args.ts'
import type { JmapAccount } from './account.ts'
import type { MethodContext } from './dispatch.ts'
import { MethodError, SetError } from './errors.ts'

export interface GetArgs {
  readonly account: JmapAccount
  readonly ids: string[] | null
  readonly properties: string[] | null
}

/** The account resolver the methods get from the server. */
export type AccountResolver = (ctx: MethodContext, accountId: string) => Promise<JmapAccount>

/** RFC 8620 §5.1 /get arguments. `ids` null = all (allowed only where the type is small). */
export async function getArgs(
  args: Args,
  ctx: MethodContext,
  resolve: AccountResolver,
  opts: { readonly allowAll: boolean; readonly properties: readonly string[] },
): Promise<GetArgs> {
  const account = await resolve(ctx, str(args, 'accountId'))
  const ids = optStrList(args, 'ids')
  if (ids === null && !opts.allowAll) throw new MethodError('requestTooLarge', 'ids must be given')
  if (ids && ids.length > ctx.limits.maxObjectsInGet)
    throw new MethodError('requestTooLarge', `more than ${ctx.limits.maxObjectsInGet} ids`)
  const properties = optStrList(args, 'properties')
  if (properties) {
    const unknown = properties.find((p) => !opts.properties.includes(p) && !p.startsWith('header:'))
    if (unknown) throw new MethodError('invalidArguments', `unknown property ${unknown}`)
  }
  return {
    account,
    // RFC 8620 §5.1: a repeated id is answered once
    ids: ids ? [...new Set(ids.map((id) => ctx.resolveId(id)))] : null,
    properties,
  }
}

/** Picks the requested properties; `id` is always returned (RFC 8620 §5.1). */
export function pick(obj: Readonly<Record<string, unknown>>, properties: readonly string[] | null) {
  if (!properties) return { ...obj }
  const out: Record<string, unknown> = { id: obj.id }
  for (const p of properties) if (p in obj) out[p] = obj[p]
  return out
}

export interface ChangesArgs {
  readonly account: JmapAccount
  readonly since: bigint | null
  readonly maxChanges: number | null
}

const parseState = (s: string): bigint | null => (/^(0|[1-9]\d{0,18})$/.test(s) ? BigInt(s) : null)

export async function changesArgs(args: Args, ctx: MethodContext, resolve: AccountResolver): Promise<ChangesArgs> {
  const account = await resolve(ctx, str(args, 'accountId'))
  const maxChanges = optUint(args, 'maxChanges')
  if (maxChanges === 0) throw new MethodError('invalidArguments', 'maxChanges must be positive')
  return { account, since: parseState(str(args, 'sinceState')), maxChanges }
}

export function stateNumber(s: string): number | null {
  const n = parseState(s)
  return n === null ? null : Number(n)
}

export interface SetArgs {
  readonly account: JmapAccount
  readonly ifInState: string | null
  readonly create: Record<string, Record<string, unknown>>
  readonly update: Record<string, Record<string, unknown>>
  readonly destroy: string[]
}

export async function setArgs(args: Args, ctx: MethodContext, resolve: AccountResolver): Promise<SetArgs> {
  const account = await resolve(ctx, str(args, 'accountId'))
  const objects = (name: string) => {
    const v = args[name]
    if (v === undefined || v === null) return {}
    if (!isObject(v) || !Object.values(v).every(isObject))
      throw new MethodError('invalidArguments', `${name} must map ids to objects`)
    return v as Record<string, Record<string, unknown>>
  }
  const create = objects('create')
  const update = objects('update')
  const destroy = optStrList(args, 'destroy') ?? []
  const count = Object.keys(create).length + Object.keys(update).length + destroy.length
  if (count > ctx.limits.maxObjectsInSet)
    throw new MethodError('requestTooLarge', `more than ${ctx.limits.maxObjectsInSet} objects`)
  return { account, ifInState: optStr(args, 'ifInState'), create, update, destroy }
}

export function checkState(ifInState: string | null, current: string): void {
  if (ifInState !== null && ifInState !== current) throw new MethodError('stateMismatch', `state is ${current}`)
}

/** Accumulates a /set response (RFC 8620 §5.3). */
export class SetResult {
  readonly created: Record<string, Record<string, unknown>> = {}
  readonly updated: Record<string, Record<string, unknown> | null> = {}
  readonly destroyed: string[] = []
  readonly notCreated: Record<string, unknown> = {}
  readonly notUpdated: Record<string, unknown> = {}
  readonly notDestroyed: Record<string, unknown> = {}

  /** Runs one object's operation; a SetError (or an unexpected error) is recorded against it. */
  async each(
    kind: 'create' | 'update' | 'destroy',
    id: string,
    ctx: MethodContext,
    op: () => Promise<void>,
  ): Promise<void> {
    try {
      await op()
    } catch (err) {
      const e = err instanceof SetError ? err : toSetError(err, ctx)
      const target = kind === 'create' ? this.notCreated : kind === 'update' ? this.notUpdated : this.notDestroyed
      target[id] = e.toJSON()
    }
  }

  toJSON(accountId: string, oldState: string, newState: string): Record<string, unknown> {
    const nonEmpty = (o: Record<string, unknown>) => (Object.keys(o).length ? o : null)
    return {
      accountId,
      oldState,
      newState,
      created: nonEmpty(this.created),
      updated: nonEmpty(this.updated),
      destroyed: this.destroyed.length ? this.destroyed : null,
      notCreated: nonEmpty(this.notCreated),
      notUpdated: nonEmpty(this.notUpdated),
      notDestroyed: nonEmpty(this.notDestroyed),
    }
  }
}

function toSetError(err: unknown, ctx: MethodContext): SetError {
  const code = (err as { code?: string }).code
  switch (code) {
    case 'STORE_NO_MAILBOX':
    case 'STORE_NO_MESSAGE':
    case 'BLOB_NOT_FOUND':
      return new SetError('notFound', (err as Error).message)
    case 'STORE_OVER_QUOTA':
      return new SetError('overQuota', (err as Error).message)
    case 'STORE_TOO_BIG':
      return new SetError('tooLarge', (err as Error).message)
    case 'STORE_EXISTS':
      return new SetError('alreadyExists', (err as Error).message)
    case 'STORE_NO_PERMISSION':
      return new SetError('forbidden', (err as Error).message)
    case 'STORE_CANNOT':
    case 'STORE_LIMIT':
      return new SetError('invalidProperties', (err as Error).message)
  }
  if (err instanceof MethodError) throw err
  ctx.log.error('set operation failed', err as Error)
  throw err
}

const FORBIDDEN_PATCH_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * RFC 8620 §5.3 PatchObject: each key is a JSON pointer (implicit leading `/`) into the object; null removes. A patch
 * may not reach into a path another key of the same patch sets, nor through a missing parent.
 */
export function applyPatch(target: Readonly<Record<string, unknown>>, patch: Readonly<Record<string, unknown>>) {
  const out = structuredClone(target) as Record<string, unknown>
  const paths = Object.keys(patch)
  for (const p of paths)
    if (paths.some((q) => q !== p && p.startsWith(`${q}/`))) throw new SetError('invalidPatch', `${p} overlaps`)
  for (const [path, value] of Object.entries(patch)) {
    const tokens = path.split('/').map((t) => t.replaceAll('~1', '/').replaceAll('~0', '~'))
    if (tokens.some((t) => FORBIDDEN_PATCH_KEYS.has(t)))
      throw new SetError('invalidPatch', `forbidden property in ${path}`)
    let node: Record<string, unknown> = out
    for (const t of tokens.slice(0, -1)) {
      const next = Object.hasOwn(node, t) ? node[t] : undefined
      if (!isObject(next)) throw new SetError('invalidPatch', `${path} has no parent`)
      node = next
    }
    const last = tokens.at(-1) as string
    if (value === null) delete node[last]
    else node[last] = value
  }
  return out
}

/** The top-level property names a patch touches. */
export const patchedProperties = (patch: Readonly<Record<string, unknown>>) => [
  ...new Set(Object.keys(patch).map((p) => (p.split('/')[0] as string).replaceAll('~1', '/').replaceAll('~0', '~'))),
]

/**
 * RFC 8620 §5.5 paging without anchors: a negative `position` counts from the end (clamped to 0), `limit` is an
 * UnsignedInt.
 */
export function page<T>(items: readonly T[], args: Args): { position: number; items: T[] } {
  const asked = optInt(args, 'position') ?? 0
  const limit = optUint(args, 'limit')
  const position = asked < 0 ? Math.max(0, items.length + asked) : asked
  return { position, items: items.slice(position, limit === null ? undefined : position + limit) }
}
