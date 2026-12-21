import type { CopyOp, FileNodeId, VisibleNode } from '#files'
import type { FilesView } from '#store'
import { type Args, isObject, only, str, optStr } from '../args.ts'
import type { JmapAccount } from '../account.ts'
import type { MethodContext } from '../dispatch.ts'
import { invalidProperties, MethodError, SetError } from '../errors.ts'
import { SetResult } from '../standard.ts'
import { asMethod, filesSetError } from './errors.ts'
import { createLevels } from './levels.ts'
import { storeParent } from './node.ts'
import { isMediaType, parseUtcDate, type TimeSettings } from './props.ts'
import { conflictArgs, createdObject, originOf, revealed, type SetDeps, storeTimes } from './set.ts'
import { filesState } from './state.ts'
import { validateName } from '#files'

/** The members of a `create` entry of /copy besides `id` (D22 §3.5): what the copy may override. */
const OVERRIDES = ['parentId', 'name', 'created', 'modified', 'accessed', 'mediaType', 'executable']

interface CopyPlan {
  readonly cid: string
  readonly sent: Readonly<Record<string, unknown>>
  readonly source: VisibleNode
  readonly name: string
  readonly parentId: string | null
  readonly parentCid: string | null
  readonly override: NonNullable<CopyOp['override']>
  error: SetError | null
  op: CopyOp | null
  node: VisibleNode | null
  destroyed: readonly string[]
}

/** FileNode/copy (D22 §3.5, RFC 8620 §5.4); within an account or between two. */
export function fileNodeCopy(deps: SetDeps) {
  return async (args: Args, ctx: MethodContext): Promise<Record<string, unknown>> => {
    only(args, [
      'fromAccountId',
      'ifFromInState',
      'accountId',
      'ifInState',
      'create',
      'onSuccessDestroyOriginal',
      'destroyFromIfInState',
      'onDestroyRemoveChildren',
      'onExists',
      'compareCaseInsensitively',
    ])
    const fromId = str(args, 'fromAccountId')
    let from: JmapAccount
    try {
      from = await deps.resolve(ctx, fromId)
    } catch (err) {
      if (err instanceof MethodError && err.type === 'accountNotFound')
        throw new MethodError('fromAccountNotFound', `no account ${fromId}`)
      throw err
    }
    const account = await deps.resolve(ctx, str(args, 'accountId'))
    const { onExists, removeChildren } = conflictArgs(args)
    const create = args.create
    if (!isObject(create) || !Object.values(create).every(isObject))
      throw new MethodError('invalidArguments', 'create must map creation ids to objects')
    const destroyOriginal = args.onSuccessDestroyOriginal === true
    if (args.onSuccessDestroyOriginal !== undefined && typeof args.onSuccessDestroyOriginal !== 'boolean')
      throw new MethodError('invalidArguments', 'onSuccessDestroyOriginal must be a boolean')
    const source = await from.files(ctx.signal)
    const view = await account.files(ctx.signal)
    const fromToken = filesState(await source.token(ctx.signal))
    const oldState = filesState(await view.token(ctx.signal))
    for (const [given, current] of [
      [optStr(args, 'ifFromInState'), fromToken],
      [optStr(args, 'ifInState'), oldState],
    ] as const)
      if (given !== null && given !== current) throw new MethodError('stateMismatch', `state is ${current}`)
    const run = new CopyRun(deps, from, account, source, view, ctx, onExists, removeChildren)
    const out = await run.execute(create as Record<string, Record<string, unknown>>)
    if (destroyOriginal && run.copied.length)
      await ctx.invoke('FileNode/set', {
        accountId: from.id,
        destroy: run.copied,
        onDestroyRemoveChildren: true,
        ...(args.destroyFromIfInState != null && { ifInState: args.destroyFromIfInState }),
      })
    return out
  }
}

class CopyRun {
  readonly copied: string[] = []
  readonly #deps: SetDeps
  readonly #from: JmapAccount
  readonly #account: JmapAccount
  readonly #source: FilesView
  readonly #view: FilesView
  readonly #ctx: MethodContext
  readonly #onExists: 'fail' | 'replace' | 'rename'
  readonly #removeChildren: boolean
  readonly #result = new SetResult()

  constructor(
    deps: SetDeps,
    from: JmapAccount,
    account: JmapAccount,
    source: FilesView,
    view: FilesView,
    ctx: MethodContext,
    onExists: 'fail' | 'replace' | 'rename',
    removeChildren: boolean,
  ) {
    this.#deps = deps
    this.#from = from
    this.#account = account
    this.#source = source
    this.#view = view
    this.#ctx = ctx
    this.#onExists = onExists
    this.#removeChildren = removeChildren
  }

  async #plan(create: Record<string, Record<string, unknown>>): Promise<CopyPlan[]> {
    const ctx = this.#ctx
    const local = new Set(Object.keys(create))
    const plans: CopyPlan[] = []
    for (const [cid, sent] of Object.entries(create)) {
      await this.#result.each('create', cid, ctx, async () => {
        if (typeof sent.id !== 'string' || sent.id === '') throw invalidProperties(['id'], 'the source node is needed')
        const bad = Object.keys(sent).filter((k) => k !== 'id' && !OVERRIDES.includes(k))
        if (!Object.hasOwn(sent, 'parentId')) bad.push('parentId')
        const times: TimeSettings = {}
        for (const k of ['created', 'modified', 'accessed'] as const) {
          if (sent[k] === undefined) continue
          const ms = sent[k] === null ? this.#deps.now() : parseUtcDate(sent[k])
          if (ms === null) bad.push(k)
          else times[k] = ms
        }
        let mediaType: string | undefined
        if (sent.mediaType !== undefined && sent.mediaType !== null) {
          if (typeof sent.mediaType !== 'string' || !isMediaType(sent.mediaType)) bad.push('mediaType')
          else mediaType = sent.mediaType
        }
        if (sent.executable !== undefined && sent.executable !== null && typeof sent.executable !== 'boolean')
          bad.push('executable')
        const rawParent = sent.parentId
        let parentCid: string | null = null
        let parentId: string | null = null
        if (typeof rawParent === 'string' && rawParent.startsWith('#') && local.has(rawParent.slice(1)))
          parentCid = rawParent.slice(1)
        else if (rawParent === null) parentId = null
        else if (typeof rawParent === 'string' && rawParent !== '') {
          const id = ctx.resolveId(rawParent)
          if (id.startsWith('#')) bad.push('parentId')
          else parentId = id
        } else if (Object.hasOwn(sent, 'parentId')) bad.push('parentId')
        const [node] = await this.#source.get([sent.id as FileNodeId], ctx.signal)
        if (bad.length) throw invalidProperties([...new Set(bad)])
        if (!node) throw new SetError('notFound', 'no such node')
        const name = sent.name === undefined ? node.name : sent.name
        if (typeof name !== 'string' || validateName(name, { topLevel: parentId === null && parentCid === null }))
          throw invalidProperties(['name'])
        if (node.redacted || !node.myRights.includes('r')) throw new SetError('forbidden', 'the node cannot be read')
        if (parentId !== null) {
          const [parent] = await this.#view.get([parentId as FileNodeId], ctx.signal)
          if (parent?.type !== 'directory') throw invalidProperties(['parentId'], 'no such directory')
        }
        plans.push({
          cid,
          sent,
          source: node,
          name: name as string,
          parentId,
          parentCid,
          override: {
            ...(mediaType !== undefined && { mediaType }),
            ...(typeof sent.executable === 'boolean' && { executable: sent.executable }),
            // D22 §3.5: the copy keeps the dates of its source unless the client gives others
            ...storeTimes({ created: node.created, modified: node.modified, accessed: node.accessed, ...times }),
          },
          error: null,
          op: null,
          node: null,
          destroyed: [],
        })
      })
    }
    return plans
  }

  #opOf(p: CopyPlan, parent: string): CopyOp {
    return {
      op: 'copy',
      id: p.source.id,
      parent: parent as FileNodeId,
      name: p.name,
      recursive: true,
      ...(Object.keys(p.override).length && { override: p.override }),
    }
  }

  async execute(create: Record<string, Record<string, unknown>>): Promise<Record<string, unknown>> {
    const ctx = this.#ctx
    const plans = await this.#plan(create)
    const levels = createLevels(new Map(plans.map((p) => [p.cid, p.parentCid])))
    const made = new Map<string, string>()
    const runnable = plans.filter((p) => levels.get(p.cid) !== null)
    for (const p of plans)
      if (levels.get(p.cid) === null)
        this.#result.notCreated[p.cid] = invalidProperties(['parentId'], 'unknown or circular parent').toJSON()
    const depth = runnable.reduce((deepest, p) => Math.max(deepest, levels.get(p.cid) as number), -1)
    let first: bigint | null = null
    for (let level = 0; level <= depth; level++) {
      const batch = runnable.filter((p) => levels.get(p.cid) === level && p.error === null)
      for (const p of batch) {
        const parent = p.parentCid === null ? storeParent(p.parentId) : made.get(p.parentCid)
        if (parent === undefined) p.error = invalidProperties(['parentId'], 'the parent was not copied')
        else p.op = this.#opOf(p, parent)
      }
      const ready = batch.filter((p) => p.op)
      if (!ready.length) continue
      const applied = await asMethod(() =>
        this.#view.copyFrom(
          this.#source,
          ready.map((p) => p.op as CopyOp),
          {
            onExists: this.#onExists,
            removeChildren: this.#removeChildren,
            origin: originOf(ctx),
            atomic: false,
            signal: ctx.signal,
          },
        ),
      )
      first ??= applied.oldToken
      for (const [i, p] of ready.entries()) {
        const r = applied.results[i]
        if (!r?.ok) {
          p.error = r
            ? await revealed(this.#view, filesSetError(r.error, 'create'), ctx.signal)
            : new SetError('serverUnavailable')
          continue
        }
        p.destroyed = r.destroyed
        if (r.node) {
          made.set(p.cid, r.node.id)
          const [seen] = await this.#view.get([r.node.id], ctx.signal)
          p.node = seen ?? null
        }
      }
    }
    const destroyed = new Set<string>()
    for (const p of runnable) {
      if (p.error || !p.node) {
        this.#result.notCreated[p.cid] = (p.error ?? new SetError('serverUnavailable')).toJSON()
        continue
      }
      ctx.createdIds.set(p.cid, p.node.id)
      this.#result.created[p.cid] = await createdObject(this.#view, p.node, p.sent, ctx.signal)
      this.copied.push(p.source.id)
      for (const id of p.destroyed) destroyed.add(id)
    }
    const newState = filesState(await this.#view.token(ctx.signal))
    const json = this.#result.toJSON(this.#account.id, first === null ? newState : filesState(first), newState)
    return {
      fromAccountId: this.#from.id,
      accountId: json.accountId,
      oldState: json.oldState,
      newState: json.newState,
      created: json.created,
      notCreated: json.notCreated,
      destroyed: destroyed.size ? [...destroyed] : null,
    }
  }
}
