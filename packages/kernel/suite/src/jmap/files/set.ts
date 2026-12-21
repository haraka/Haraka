import type { BlobRef, FileOp, FileNode, FileNodeId, FilesOrigin, OpResult, VisibleNode } from '#files'
import type { FilesAclOp, FilesView } from '#store'
import { type Args, optBool, only } from '../args.ts'
import type { JmapAccount } from '../account.ts'
import type { MethodContext } from '../dispatch.ts'
import { invalidProperties, MethodError, SetError } from '../errors.ts'
import { utcDate } from '../mail/headers.ts'
import { type RightsObject, shareWithChanges, shareWithOf } from '../share.ts'
import { principalIdOf } from '../standalone.ts'
import { type AccountResolver, checkState, SetResult, setArgs } from '../standard.ts'
import { type FileBlob, referenceBlob } from './blob.ts'
import { filesMethodError, filesSetError } from './errors.ts'
import { createLevels } from './levels.ts'
import { FILENODE_PROPERTIES, nodeObject, storeParent } from './node.ts'
import {
  type CreateSpec,
  type ParentRef,
  parseCreate,
  parseUpdate,
  type Resolution,
  type TimeSettings,
  type UpdateSpec,
} from './props.ts'
import { filesState } from './state.ts'

export interface SetDeps {
  readonly resolve: AccountResolver
  readonly now: () => number
  readonly maxFileSize: number
}

export const originOf = (ctx: Pick<MethodContext, 'principal'>): FilesOrigin => ({
  protocol: 'jmap',
  principal: ctx.principal.principalId ?? null,
  session: null,
})

export type OnExistsArg = 'fail' | 'replace' | 'rename'

/** `onExists`, `compareCaseInsensitively` and `onDestroyRemoveChildren` of /set and /copy (D22 §3.4). */
export function conflictArgs(args: Args): { onExists: OnExistsArg; removeChildren: boolean } {
  const onExists = args.onExists
  if (onExists !== undefined && onExists !== null && onExists !== 'replace' && onExists !== 'rename')
    throw new MethodError('invalidArguments', 'onExists must be null, "replace" or "rename"')
  // names are always compared case-insensitively (`caseInsensitiveNames`), so the flag changes nothing
  optBool(args, 'compareCaseInsensitively', false)
  return { onExists: onExists ?? 'fail', removeChildren: optBool(args, 'onDestroyRemoveChildren', false) }
}

export const storeTimes = (t: TimeSettings) => (Object.keys(t).length ? { times: { ...t } } : {})

/** `alreadyExists` names the sibling only when the user can see it; a hidden one is `forbidden` (D22 §3.4). */
export async function revealed(view: FilesView, error: SetError, signal: MethodContext['signal']): Promise<SetError> {
  if (error.type !== 'alreadyExists' || typeof error.extra.existingId !== 'string') return error
  const [seen] = await view.get([error.extra.existingId as FileNodeId], signal)
  return seen ? error : new SetError('forbidden', 'the name is taken by a node you cannot see')
}

/** `shareWith` of a directory as the user may read it: null without `a` or when nothing is shared. */
export async function shareWithFor(
  view: FilesView,
  node: VisibleNode,
  signal: MethodContext['signal'],
): Promise<Record<string, RightsObject> | null> {
  if (node.type === 'file' || node.role === 'trash' || !node.myRights.includes('a')) return null
  const shares = shareWithOf('files', await view.getAcl(node.id, signal))
  return shares && Object.keys(shares).length ? shares : null
}

/**
 * What the store did for one entry of a call: its ops, and their results once committed. A create gets its parent
 * from an earlier create of the call through `make`, which runs when that create has its id.
 */
class Unit {
  readonly kind: 'create' | 'update' | 'destroy'
  readonly key: string
  ops: (FileOp | FilesAclOp)[]
  results: readonly OpResult[] = []
  error: SetError | null = null
  /** The blob a missing-blob refusal names. */
  blobId: string | null = null

  constructor(kind: Unit['kind'], key: string, ops: (FileOp | FilesAclOp)[] = []) {
    this.kind = kind
    this.key = key
    this.ops = ops
  }

  get node(): FileNode | null {
    for (const r of this.results) if (r.ok && r.node) return r.node
    return null
  }

  get destroyed(): readonly string[] {
    return this.results.flatMap((r) => (r.ok ? r.destroyed : []))
  }
}

interface UpdatePlan {
  readonly unit: Unit
  readonly id: string
  readonly rawId: string
  readonly node: VisibleNode
  readonly spec: UpdateSpec
  readonly blob: FileBlob | null
  readonly nullDates: readonly string[]
}

interface CreatePlan {
  readonly unit: Unit
  readonly cid: string
  readonly spec: CreateSpec
  readonly sent: Readonly<Record<string, unknown>>
  readonly blob: FileBlob | null
  /** The creation id of the create this one's parent is. */
  readonly parentCid: string | null
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

const nullDateKeys = (patch: Readonly<Record<string, unknown>>) =>
  ['created', 'modified', 'accessed'].filter((p) => Object.hasOwn(patch, p) && patch[p] === null)

/** FileNode/set (D22 §3.4): validated entry by entry, committed in as few store commits as the `#creationId` chains allow. */
export function fileNodeSet(deps: SetDeps) {
  return async (args: Args, ctx: MethodContext): Promise<Record<string, unknown>> => {
    only(args, [
      'accountId',
      'ifInState',
      'create',
      'update',
      'destroy',
      'onDestroyRemoveChildren',
      'onExists',
      'compareCaseInsensitively',
    ])
    const { account, ifInState, create, update, destroy } = await setArgs(args, ctx, deps.resolve)
    const { onExists, removeChildren } = conflictArgs(args)
    const view = await account.files(ctx.signal)
    const startToken = await view.token(ctx.signal)
    const oldState = filesState(startToken)
    checkState(ifInState, oldState)
    const run = new SetRun(deps, account, view, ctx, onExists, removeChildren)
    return run.execute(create, update, destroy, ifInState === null ? undefined : startToken)
  }
}

class SetRun {
  readonly #deps: SetDeps
  readonly #account: JmapAccount
  readonly #view: FilesView
  readonly #ctx: MethodContext
  readonly #onExists: OnExistsArg
  readonly #removeChildren: boolean
  readonly #result = new SetResult()
  readonly #nodes = new Map<string, VisibleNode>()
  /** The id each create of the call got. */
  readonly #made = new Map<string, string>()
  #first: bigint | null = null

  constructor(
    deps: SetDeps,
    account: JmapAccount,
    view: FilesView,
    ctx: MethodContext,
    onExists: OnExistsArg,
    removeChildren: boolean,
  ) {
    this.#deps = deps
    this.#account = account
    this.#view = view
    this.#ctx = ctx
    this.#onExists = onExists
    this.#removeChildren = removeChildren
  }

  async #load(ids: Iterable<string>): Promise<void> {
    const wanted = [...new Set(ids)].filter((id) => id !== '' && !this.#nodes.has(id))
    if (!wanted.length) return
    for (const node of await this.#view.get(wanted as FileNodeId[], this.#ctx.signal)) this.#nodes.set(node.id, node)
  }

  #checkParent(parent: ParentRef): void {
    if ('ref' in parent || parent.id === null) return
    const node = this.#nodes.get(parent.id)
    if (node?.type !== 'directory') throw invalidProperties(['parentId'], 'no such directory')
  }

  async #blob(id: string, size: number | null): Promise<FileBlob> {
    const blob = await referenceBlob(this.#account, this.#view, this.#ctx.resolveId(id), this.#ctx)
    if (!blob) throw new SetError('blobNotFound', `blob ${id} not found`, { notFound: [id] })
    if (blob.size > this.#deps.maxFileSize)
      throw new SetError('tooLarge', `a file is at most ${this.#deps.maxFileSize} bytes`)
    if (size !== null && size !== blob.size) throw invalidProperties(['size'], 'size differs from the blob')
    return blob
  }

  async execute(
    create: Record<string, Record<string, unknown>>,
    update: Record<string, Record<string, unknown>>,
    destroy: readonly string[],
    ifToken: bigint | undefined,
  ): Promise<Record<string, unknown>> {
    const ctx = this.#ctx
    const result = this.#result
    const local = new Set(Object.keys(create))
    const resolution: Resolution & { defaultSubscribed: boolean } = {
      resolveId: ctx.resolveId,
      isLocal: (cid) => local.has(cid),
      now: this.#deps.now(),
      defaultSubscribed: this.#view.isOwner,
    }
    const destroyIds = [...new Set(destroy.map((d) => ctx.resolveId(d)))]
    const wanted = [...Object.keys(update).map((k) => ctx.resolveId(k)), ...destroyIds]
    for (const o of [...Object.values(create), ...Object.values(update)])
      if (typeof o.parentId === 'string' && !o.parentId.startsWith('#')) wanted.push(o.parentId)
    await this.#load(wanted)

    const destroying = new Set(destroyIds)
    const units: Unit[] = []
    for (const id of destroyIds) {
      const node = this.#nodes.get(id)
      if (!node) result.notDestroyed[id] = new SetError('notFound').toJSON()
      else units.push(new Unit('destroy', id, [{ op: 'destroy', id: node.id, recursive: this.#removeChildren }]))
    }

    const updates: UpdatePlan[] = []
    for (const [rawId, patch] of Object.entries(update)) {
      await result.each('update', rawId, ctx, async () => {
        const id = ctx.resolveId(rawId)
        if (destroying.has(id)) throw new SetError('willDestroy', 'the node is destroyed in this call')
        const node = this.#nodes.get(id)
        if (!node) throw new SetError('notFound')
        const current = nodeObject(node, new Set(FILENODE_PROPERTIES), {
          shareWith: await shareWithFor(this.#view, node, ctx.signal),
        })
        const spec = parseUpdate(current, patch, resolution)
        if (spec.parent) this.#checkParent(spec.parent)
        if (spec.size !== undefined && !spec.blobId) throw invalidProperties(['size'], 'size is set by the server')
        const blob = spec.blobId ? await this.#blob(spec.blobId, spec.size ?? null) : null
        if (spec.shareWith && node.role === 'trash') throw new SetError('forbidden', 'the Trash cannot be shared')
        const unit = new Unit('update', rawId)
        unit.ops = await this.#updateOps(node, spec, blob, unit)
        updates.push({ unit, id, rawId, node, spec, blob, nullDates: nullDateKeys(patch) })
        units.push(unit)
      })
    }

    const creates = await this.#planCreates(create, resolution)
    const levels = createLevels(new Map(creates.map((p) => [p.cid, p.parentCid])))
    for (const p of creates) {
      if (levels.get(p.cid) === null) {
        result.notCreated[p.cid] = invalidProperties(['parentId'], 'unknown or circular parent').toJSON()
      } else units.push(p.unit)
    }
    const planned = creates.filter((p) => levels.get(p.cid) !== null)
    const byLevel = (n: number) => planned.filter((p) => levels.get(p.cid) === n)
    const depth = planned.reduce((deepest, p) => Math.max(deepest, levels.get(p.cid) as number), -1)

    if (this.#onExists === 'replace') await this.#replaceBlocked(updates, planned)
    // a create below another create has no ops until that one has its id
    await this.#commit(units, ifToken)
    await this.#after(byLevel(0))
    for (let level = 1; level <= depth; level++) {
      const batch = byLevel(level)
      for (const p of batch) this.#bindParent(p)
      await this.#commit(batch.filter((p) => p.unit.error === null).map((p) => p.unit))
      await this.#after(batch)
    }
    await this.#subscriptions(updates)
    return this.#respond(units, updates, planned)
  }

  /**
   * D22 §3.4 replace check 2: a name held by a node that another update of the call renames or moves is
   * `alreadyExists`, whether or not that update succeeds.
   */
  async #replaceBlocked(updates: readonly UpdatePlan[], creates: readonly CreatePlan[]): Promise<void> {
    const moving = new Set(updates.filter((u) => u.spec.name !== undefined || u.spec.parent).map((u) => u.id))
    const check = async (unit: Unit, parent: string, name: string, self: string | null) => {
      const holder = await this.#view.child(parent as FileNodeId, name, this.#ctx.signal)
      if (holder && holder.id !== self && moving.has(holder.id))
        unit.error = new SetError('alreadyExists', 'another update moves the node holding the name', {
          existingId: holder.id,
        })
    }
    for (const p of creates)
      if ('id' in p.spec.parent) await check(p.unit, storeParent(p.spec.parent.id), p.spec.name, null)
    for (const u of updates) {
      if (u.unit.error || (u.spec.name === undefined && !u.spec.parent)) continue
      const parent = u.spec.parent ? this.#parentOf(u.spec.parent) : (u.node.parent as string)
      await check(u.unit, parent, u.spec.name ?? u.node.name, u.id)
    }
  }

  async #planCreates(create: Record<string, Record<string, unknown>>, resolution: Resolution): Promise<CreatePlan[]> {
    const plans: CreatePlan[] = []
    for (const [cid, sent] of Object.entries(create)) {
      await this.#result.each('create', cid, this.#ctx, async () => {
        const spec = parseCreate(sent, resolution)
        this.#checkParent(spec.parent)
        // a creator inherits the rights of the parent, and sharing the new directory needs `a` there
        const under = 'id' in spec.parent && spec.parent.id !== null ? this.#nodes.get(spec.parent.id) : undefined
        if (spec.shareWith && (under ? !under.myRights.includes('a') : 'id' in spec.parent && !this.#view.isOwner))
          throw new SetError('forbidden', 'sharing a directory needs mayShare')
        const blob = spec.blobId ? await this.#blob(spec.blobId, spec.size) : null
        const unit = new Unit('create', cid)
        const parentCid = 'ref' in spec.parent ? spec.parent.ref : null
        if (blob) unit.blobId = spec.blobId
        plans.push({ unit, cid, spec, sent, blob, parentCid })
        if (parentCid === null)
          unit.ops = [this.#createOp(spec, blob, storeParent((spec.parent as { id: string | null }).id))]
      })
    }
    return plans
  }

  #createOp(spec: CreateSpec, blob: FileBlob | null, parent: string): FileOp {
    const times = storeTimes(spec.times)
    if (spec.type === 'Directory') return { op: 'mkdir', parent: parent as FileNodeId, name: spec.name, ...times }
    const ref: BlobRef = { id: (blob as FileBlob).id, size: (blob as FileBlob).size }
    return {
      op: 'create',
      parent: parent as FileNodeId,
      name: spec.name,
      blob: ref,
      ...(spec.mediaType !== null && { mediaType: spec.mediaType }),
      ...(spec.executable !== null && { executable: spec.executable }),
      ...times,
    }
  }

  /** A create under an earlier create of the call: its parent is that create's id, known once the earlier level ran. */
  #bindParent(p: CreatePlan): void {
    const parentId = this.#made.get(p.parentCid as string)
    if (parentId === undefined) {
      p.unit.error = invalidProperties(['parentId'], 'the parent was not created')
      return
    }
    p.unit.ops = [this.#createOp(p.spec, p.blob, parentId)]
  }

  async #updateOps(
    node: VisibleNode,
    spec: UpdateSpec,
    blob: FileBlob | null,
    unit: Unit,
  ): Promise<(FileOp | FilesAclOp)[]> {
    const ops: (FileOp | FilesAclOp)[] = []
    if (spec.restore) ops.push({ op: 'restore', id: node.id })
    if (blob) {
      unit.blobId = blob.id
      ops.push({
        op: 'set-content',
        id: node.id,
        blob: { id: blob.id, size: blob.size },
        ...(spec.mediaType !== undefined && { mediaType: spec.mediaType }),
        // a content update through /set leaves `modified` to the client (D22 §3.1.1)
        times: { modified: spec.times.modified ?? node.modified },
      })
    }
    // `modified` rides with the content when there is one
    const { modified: _modified, ...otherTimes } = spec.times
    const patch = {
      ...(spec.name !== undefined && { name: spec.name }),
      ...(spec.parent !== undefined && { parent: this.#parentOf(spec.parent) }),
      ...(!blob && spec.mediaType !== undefined && { mediaType: spec.mediaType }),
      ...(spec.executable !== undefined && { executable: spec.executable }),
      ...storeTimes(blob ? otherTimes : spec.times),
    }
    if (Object.keys(patch).length) ops.push({ op: 'update', id: node.id, patch })
    if (spec.shareWith) {
      const current = (await shareWithFor(this.#view, node, this.#ctx.signal)) ?? {}
      for (const op of await this.#aclOps(node, spec.shareWith, current)) ops.push(op)
    }
    return ops
  }

  #parentOf(parent: ParentRef): FileNodeId {
    return storeParent('id' in parent ? parent.id : null) as FileNodeId
  }

  async #aclOps(
    node: Pick<VisibleNode, 'id'>,
    wanted: Record<string, Record<string, boolean>>,
    current: Record<string, RightsObject>,
  ): Promise<FilesAclOp[]> {
    const changes = shareWithChanges('files', current, wanted, principalIdOf(this.#account.owner))
    return changes.map((c) => ({
      op: 'acl',
      id: node.id,
      entry: c.rights === null ? { identifier: c.grantee, rights: null } : { identifier: c.grantee, rights: c.rights },
    }))
  }

  async #commit(units: readonly Unit[], ifToken?: bigint): Promise<void> {
    const ready = units.filter((u) => u.error === null && u.ops.length && !u.results.length)
    const ops = ready.flatMap((u) => u.ops)
    if (!ops.length) return
    let applied: Awaited<ReturnType<FilesView['apply']>>
    try {
      applied = await this.#view.apply(ops, {
        onExists: this.#onExists,
        removeChildren: this.#removeChildren,
        origin: originOf(this.#ctx),
        atomic: false,
        ...(ifToken !== undefined && { ifToken }),
        signal: this.#ctx.signal,
      })
    } catch (err) {
      return filesMethodError(err)
    }
    if (ifToken !== undefined && applied.results.every((r) => !r.ok && r.error.code === 'FILES_PRECONDITION'))
      throw new MethodError('stateMismatch', 'the state changed')
    this.#first ??= applied.oldToken
    let at = 0
    for (const u of ready) {
      u.results = applied.results.slice(at, at + u.ops.length)
      at += u.ops.length
      const failed = u.results.find((r) => !r.ok)
      if (failed && !failed.ok) {
        const error = filesSetError(failed.error, u.kind)
        u.error = await revealed(this.#view, withBlob(error, u.blobId), this.#ctx.signal)
      }
    }
  }

  /** A created directory's `shareWith` and `isSubscribed`, which need its id; a failure takes the directory back. */
  async #after(plans: readonly CreatePlan[]): Promise<void> {
    for (const p of plans) {
      const node = p.unit.node
      if (!node || p.unit.error) continue
      this.#made.set(p.cid, node.id)
      if (p.spec.type !== 'Directory') continue
      try {
        if (p.spec.shareWith) {
          const ops = await this.#aclOps(node, p.spec.shareWith, {})
          const applied = await this.#view.apply(ops, {
            onExists: 'fail',
            origin: originOf(this.#ctx),
            atomic: true,
            signal: this.#ctx.signal,
          })
          const failed = applied.results.find((r) => !r.ok)
          if (failed && !failed.ok) throw failed.error
        }
        if (p.spec.isSubscribed !== null) await this.#subscribe(node.id, p.spec.isSubscribed)
      } catch (err) {
        p.unit.error = asSetError(err, 'create')
        this.#made.delete(p.cid)
        await this.#view.destroy([node.id], true, {
          onExists: 'fail',
          origin: originOf(this.#ctx),
          atomic: true,
          signal: this.#ctx.signal,
        })
      }
    }
  }

  async #subscribe(id: string, value: boolean): Promise<void> {
    await this.#view.setSubscribed(id as FileNodeId, value, this.#ctx.signal)
    if (!this.#account.isOwn) this.#account.access?.subscriptionsChanged()
  }

  async #subscriptions(updates: readonly UpdatePlan[]): Promise<void> {
    for (const u of updates) {
      if (u.unit.error || u.spec.isSubscribed === undefined) continue
      try {
        await this.#subscribe(u.id, u.spec.isSubscribed ?? this.#view.isOwner)
      } catch (err) {
        u.unit.error = asSetError(err, 'update')
      }
    }
  }

  async #respond(
    units: readonly Unit[],
    updates: readonly UpdatePlan[],
    creates: readonly CreatePlan[],
  ): Promise<Record<string, unknown>> {
    const result = this.#result
    const ctx = this.#ctx
    const view = this.#view
    const fresh = new Map<string, VisibleNode>()
    const ids = [
      ...creates.filter((p) => !p.unit.error && p.unit.node).map((p) => (p.unit.node as FileNode).id),
      ...updates.filter((u) => !u.unit.error).map((u) => u.id),
    ]
    for (const n of await view.get(ids as FileNodeId[], ctx.signal)) fresh.set(n.id, n)
    const destroyed = new Set<string>()
    for (const u of units) if (!u.error) for (const id of u.destroyed) destroyed.add(id)
    for (const u of units)
      if (u.kind === 'destroy') {
        if (u.error) result.notDestroyed[u.key] = u.error.toJSON()
        else {
          destroyed.add(u.key)
          for (const id of u.destroyed) destroyed.add(id)
        }
      }
    for (const p of creates) {
      if (p.unit.error) {
        result.notCreated[p.cid] = p.unit.error.toJSON()
        continue
      }
      const node = fresh.get((p.unit.node as FileNode).id) as VisibleNode
      ctx.createdIds.set(p.cid, node.id)
      result.created[p.cid] = await createdObject(this.#view, node, p.sent, ctx.signal)
    }
    for (const u of updates) {
      if (u.unit.error) {
        result.notUpdated[u.rawId] = u.unit.error.toJSON()
        continue
      }
      result.updated[u.rawId] = this.#updatedObject(fresh.get(u.id), u, u.unit.results)
    }
    for (const id of destroyed) result.destroyed.push(id)
    const newState = filesState(await view.token(ctx.signal))
    return result.toJSON(this.#account.id, this.#first === null ? newState : filesState(this.#first), newState)
  }

  #updatedObject(
    after: VisibleNode | undefined,
    u: UpdatePlan,
    results: readonly OpResult[],
  ): Record<string, unknown> | null {
    if (!after) return null
    const out: Record<string, unknown> = {}
    if (after.changed !== u.node.changed) out.changed = utcDate(after.changed)
    if (u.blob) {
      out.size = after.size
      if (after.blob !== u.spec.blobId) out.blobId = after.blob
    }
    if (u.spec.name !== undefined && after.name !== u.spec.name) out.name = after.name
    for (const p of u.nullDates) out[p] = utcDate((after as unknown as Record<string, number>)[p] as number)
    if (u.spec.restore) {
      out.parentId = after.parent === null || after.parent === 'root' ? null : after.parent
      out.name = after.name
      if (results.some((r) => r.ok && r.restoredToTopLevel)) out['harakamail.com:restoredToTopLevel'] = true
    }
    return Object.keys(out).length ? out : null
  }
}

/** A `created` entry: the id and every property the client did not send, or sent and the server changed. */
export async function createdObject(
  view: FilesView,
  node: VisibleNode,
  sent: Readonly<Record<string, unknown>>,
  signal: MethodContext['signal'],
): Promise<Record<string, unknown>> {
  const full = nodeObject(node, null, { shareWith: await shareWithFor(view, node, signal) })
  const out: Record<string, unknown> = { id: node.id }
  for (const [k, v] of Object.entries(full)) {
    if (k === 'id' || k === '@type' || k === 'parentId') continue
    if (Object.hasOwn(sent, k) && sameJson(sent[k], v)) continue
    out[k] = v
  }
  return out
}

const asSetError = (err: unknown, kind: Unit['kind']): SetError =>
  err instanceof SetError ? err : filesSetError(err, kind)

function withBlob(error: SetError, blobId: string | null): SetError {
  return error.type === 'blobNotFound' && blobId !== null
    ? new SetError('blobNotFound', error.message, { notFound: [blobId] })
    : error
}
