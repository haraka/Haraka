import type { AccountId, BlobId, Cancellable, Rights } from 'haraka/core'
import { hasAnyRight, hasRights, KNOWN_RIGHTS, normalizeRights, SUPPORTED_RIGHTS } from 'haraka/core'
import {
  type ApplyOptions,
  type ApplyResult,
  type CopyOp,
  type FileNode,
  type FileNodeId,
  FilesError,
  type FileOp,
  type FilesChange,
  type FilesOrigin,
  type FilesToken,
  MAX_SUBTREE_NODES,
  type OpResult,
  type Page,
  type Resolved,
  type VisibleNode,
} from '#files'
import type { FileAclRow } from '../core/files-tables.ts'
import type { FilesAccess } from '../files/service.ts'
import type { AclChain, EngineAclOp, EngineOp } from '../files/types.ts'
import type { AclEntry } from '../model.ts'
import type { FilesAclOp, FilesView, SharedFolder } from './contract.ts'
import type { Ctx, GrantTarget, Refusals, SharingCore } from './core.ts'

export const filesRefusals: Refusals = {
  hidden: (what) => new FilesError('FILES_NO_NODE', `${what} does not exist`),
  denied: (what) => new FilesError('FILES_NO_PERMISSION', what),
  cannot: (what) => new FilesError('FILES_NO_PERMISSION', what),
  limit: (what) => new FilesError('FILES_TOO_MANY', what),
}

const OWNER_RIGHTS = SUPPORTED_RIGHTS.files

/** What the actor may do with one node: its rights, and whether it only knows the node as an ancestor of a share. */
interface Info {
  readonly node: FileNode
  readonly rights: Rights
  readonly ancestorOnly: boolean
}

const hidden = (what: string) => filesRefusals.hidden(what)

/** The directories the actor reaches by ACL entries, with the ancestors that lead to them. */
interface Shares {
  readonly entries: readonly FileAclRow[]
  readonly ancestors: ReadonlySet<FileNodeId>
}

/** One account's files through the actor's rights (CORE.md §5). The owner holds every right and sees everything. */
export function filesView(core: SharingCore, ctx: Ctx, access: FilesAccess): FilesView {
  const { isOwner } = ctx
  const principal = ctx.actor.principal

  const rightsFrom = (acl: readonly FileAclRow[]): Rights =>
    core.rights(
      'files',
      acl.map((e) => ({ identifier: e.grantee, rights: e.rights })),
      ctx,
    )

  /** The actor's entries on the account's directories that give it a known right. */
  const shareRoots = async (signal?: Cancellable): Promise<Shares> => {
    if (isOwner) return { entries: [], ancestors: new Set() }
    await core.refresh(ctx, signal)
    const found = await access.aclFor([principal, ...ctx.groups, 'anyone'], signal)
    const entries: FileAclRow[] = []
    const ancestors = new Set<FileNodeId>()
    for (const e of found) {
      if (!hasAnyRight(normalizeRights('files', e.rights), KNOWN_RIGHTS)) continue
      const chain = await access.aclChain(e.node, signal)
      if (!chain || chain.chain.some((n) => n.role === 'trash')) continue
      entries.push(e)
      for (const n of chain.chain.slice(0, -1)) ancestors.add(n.id)
    }
    return { entries, ancestors }
  }

  const infoOf = async (id: FileNodeId, shares?: Shares, signal?: Cancellable): Promise<Info | null> => {
    if (isOwner) {
      const [node] = await access.get([id], signal)
      return node ? { node, rights: OWNER_RIGHTS, ancestorOnly: false } : null
    }
    const found = await access.aclChain(id, signal)
    if (!found) return null
    const node = found.chain.at(-1) as FileNode
    // the owner's Trash is the owner's
    if (found.chain.some((n) => n.role === 'trash')) return null
    await core.refresh(ctx, signal)
    const rights = normalizeRights('files', rightsFrom(found.acl))
    if (hasAnyRight(rights, KNOWN_RIGHTS)) return { node, rights, ancestorOnly: false }
    if (node.type === 'directory' && (shares ?? (await shareRoots(signal))).ancestors.has(node.id))
      return { node, rights: '', ancestorOnly: true }
    return null
  }

  const subscriptions = async (signal?: Cancellable): Promise<ReadonlyMap<FileNodeId, boolean>> =>
    isOwner ? new Map() : new Map((await access.subscriptions(principal, signal)).map((s) => [s.node, s.subscribed]))

  const visible = (info: Info, subs: ReadonlyMap<FileNodeId, boolean>): VisibleNode => ({
    ...info.node,
    myRights: info.rights,
    redacted: !hasRights(info.rights, 'r'),
    isSubscribed: isOwner || (subs.get(info.node.id) ?? false),
  })

  /** The node when the actor knows it and holds `letters`; rule 2 of the sharing contract. */
  const need = async (id: FileNodeId, letters: Rights, signal?: Cancellable): Promise<Info> => {
    const info = await infoOf(id, undefined, signal)
    if (!info) throw hidden(`node ${id}`)
    if (!hasRights(info.rights, letters)) throw filesRefusals.denied(`node ${id} needs ${letters}`)
    return info
  }

  const known = async (id: FileNodeId, signal?: Cancellable): Promise<Info> => {
    const info = await infoOf(id, undefined, signal)
    if (!info) throw hidden(`node ${id}`)
    return info
  }

  const aclEntries = async (dir: FileNodeId, signal?: Cancellable): Promise<AclEntry[]> => {
    const found = (await access.aclChain(dir, signal)) as AclChain
    return found.acl
      .filter((e) => e.node === dir)
      .map((e) => ({ identifier: e.grantee, rights: normalizeRights('files', e.rights) }))
  }

  const target = (dir: FileNode, acl: readonly AclEntry[]): GrantTarget => ({
    kind: 'files',
    object: dir.id,
    name: dir.name,
    acl,
    // the batch that carries the entry wrote it already
    write: async () => {},
    async subscribe(grantee) {
      await access.setSubscription(grantee, dir.id, true)
    },
  })

  /** The visible form of children of `parent`: files have the parent's rights, directories their own. */
  const childrenOf = async (
    parent: Info,
    items: readonly FileNode[],
    shares: Shares,
    signal?: Cancellable,
  ): Promise<VisibleNode[]> => {
    if (isOwner) return items.map((node) => visible({ node, rights: OWNER_RIGHTS, ancestorOnly: false }, new Map()))
    const subs = await subscriptions(signal)
    const out: VisibleNode[] = []
    for (const node of items) {
      const info =
        node.type === 'file' && !parent.ancestorOnly
          ? { node, rights: parent.rights, ancestorOnly: false }
          : await infoOf(node.id, shares, signal)
      if (info) out.push(visible({ ...info, node }, subs))
    }
    return out
  }

  /** Reaches into the owner's Trash only for the owner. */
  const forOwner = (what: string) => {
    if (!isOwner) throw hidden(what)
  }

  const resolveParent = async (ref: FileNodeId | { readonly after: number }, letters: Rights, signal?: Cancellable) => {
    if (typeof ref !== 'string') return
    await need(ref, letters, signal)
  }

  /** The engine op for one caller op, after its rights; throws the refusal. */
  const translate = async (
    op: FileOp | FilesAclOp,
    o: ApplyOptions,
    post: (() => Promise<void>)[],
  ): Promise<EngineOp> => {
    const signal = o.signal
    switch (op.op) {
      case 'acl': {
        const info = await need(op.id, 'a', signal)
        if (info.node.type !== 'directory') throw new FilesError('FILES_NOT_DIRECTORY', `${info.node.name} is a file`)
        const acl = await aclEntries(op.id, signal)
        const dir = target(info.node, acl)
        const { grantee, after } = await core.checkEntry(ctx, dir, op.entry, info.rights, filesRefusals, signal)
        post.push(() => core.writeEntry(ctx, dir, grantee, after || null, true, signal))
        return { op: 'acl', id: op.id, grantee, rights: after || null } satisfies EngineAclOp
      }
      case 'mkdir':
      case 'create':
        if (!isOwner) await resolveParent(op.parent, 'i', signal)
        if (!isOwner && o.onExists === 'replace' && typeof op.parent === 'string') {
          const existing = await access.child(op.parent, op.name, signal)
          if (existing) await need(existing.id, 'x', signal)
        }
        return op
      case 'set-content':
        if (!isOwner) await need(op.id, 'w', signal)
        return op
      case 'update': {
        if (isOwner) return op
        const { patch } = op
        const info = await need(op.id, '', signal)
        const moves = patch.parent !== undefined && patch.parent !== info.node.parent
        const renames = patch.name !== undefined && patch.name !== info.node.name
        if (patch.role !== undefined && patch.role !== info.node.role)
          throw filesRefusals.denied('roles are the owner’s')
        if (moves || renames) await need(op.id, 'x', signal)
        if (moves) {
          await need(op.id, 'r', signal)
          await need(patch.parent as FileNodeId, 'i', signal)
        }
        if (patch.mediaType !== undefined || patch.executable !== undefined || patch.times !== undefined)
          await need(op.id, 'w', signal)
        if (o.onExists === 'replace' && (moves || renames)) {
          const dest = patch.parent ?? (info.node.parent as FileNodeId)
          const existing = await access.child(dest, patch.name ?? info.node.name, signal)
          if (existing && existing.id !== op.id) await need(existing.id, 'x', signal)
        }
        return op
      }
      case 'copy': {
        const info = await need(op.id, 'r', signal)
        await need(op.parent, 'i', signal)
        if (!isOwner && o.onExists === 'replace') {
          const existing = await access.child(op.parent, op.name, signal)
          if (existing) await need(existing.id, 'x', signal)
        }
        void info
        return op
      }
      case 'trash':
        if (!isOwner) await need(op.id, 'x', signal)
        return op
      case 'destroy': {
        if (isOwner) return op
        // a sharee's delete moves to the owner's Trash
        const info = await need(op.id, 'x', signal)
        if (
          info.node.type === 'directory' &&
          !op.recursive &&
          (await access.list(op.id, { limit: 1 }, signal)).items.length
        )
          throw new FilesError('FILES_HAS_CHILDREN', `${info.node.name} is not empty`)
        return { op: 'trash', id: op.id }
      }
      case 'restore':
        forOwner('the Trash')
        return op
    }
  }

  const apply = async (ops: readonly (FileOp | FilesAclOp)[], opts: ApplyOptions): Promise<ApplyResult> => {
    const origin: FilesOrigin = { ...opts.origin, principal }
    const o: ApplyOptions = { ...opts, origin }
    const refused = new Map<number, FilesError>()
    const engineOps: EngineOp[] = []
    const postOf: (() => Promise<void>)[][] = []
    for (const [i, op] of ops.entries()) {
      const mine: (() => Promise<void>)[] = []
      try {
        engineOps.push(await translate(op, o, mine))
        postOf.push(mine)
      } catch (err) {
        if (!(err instanceof FilesError) || o.atomic) throw err
        refused.set(i, err)
        postOf.push([])
        engineOps.push(op.op === 'acl' ? { op: 'acl', id: op.id, grantee: '', rights: null } : op)
      }
    }
    const r = await access.applyOps(engineOps, o, refused)
    const { unshared, ...result } = r
    const results: OpResult[] = result.results.map((x, i) => {
      const op = ops[i] as FileOp | FilesAclOp
      if (!x.ok || isOwner || (op.op !== 'trash' && op.op !== 'destroy')) return x
      return { ok: true, node: null, destroyed: [op.id] }
    })
    for (const [i, x] of results.entries())
      if (x.ok) for (const run of postOf[i] as (() => Promise<void>)[]) await run()
    for (const dir of unshared) await core.forgetObject(ctx.account, 'files', dir, o.signal)
    return { ...result, results }
  }

  const one = async (op: FileOp, o: ApplyOptions): Promise<OpResult> => (await apply([op], o)).results[0] as OpResult
  const many = async (ops: readonly FileOp[], o: ApplyOptions): Promise<readonly OpResult[]> =>
    (await apply(ops, o)).results

  const view: FilesView = {
    account: ctx.account,
    actor: ctx.actor,
    owner: ctx.owner,
    isOwner,

    async root(signal) {
      const root = await access.root(signal)
      const info = await infoOf(root.id, undefined, signal)
      if (!info || info.ancestorOnly) throw hidden('the root')
      return visible(info, await subscriptions(signal))
    },
    async trashRoot(signal) {
      forOwner('the Trash')
      const trash = await access.trashRoot(signal)
      return visible({ node: trash, rights: OWNER_RIGHTS, ancestorOnly: false }, new Map())
    },
    async get(ids, signal) {
      const subs = await subscriptions(signal)
      const shares = await shareRoots(signal)
      const out: VisibleNode[] = []
      for (const id of ids) {
        const info = await infoOf(id, shares, signal)
        if (info) out.push(visible(info, subs))
      }
      return out
    },
    async child(parent, name, signal) {
      const info = await infoOf(parent, undefined, signal)
      if (info?.node.type !== 'directory') return null
      if (!isOwner && !info.ancestorOnly && !hasRights(info.rights, 'l')) return null
      const node = await access.child(parent, name, signal)
      if (!node) return null
      return (await childrenOf(info, [node], await shareRoots(signal), signal))[0] ?? null
    },
    async list(parent, page, signal): Promise<Page<VisibleNode>> {
      const info = await known(parent, signal)
      if (!isOwner && !info.ancestorOnly && !hasRights(info.rights, 'l'))
        throw filesRefusals.denied(`listing ${info.node.name} needs l`)
      const inner = await access.list(parent, page, signal)
      // a page may hold fewer than `limit` nodes when some are not the actor's to see
      return { items: await childrenOf(info, inner.items, await shareRoots(signal), signal), next: inner.next }
    },
    async resolve(from, segments, signal): Promise<Resolved<VisibleNode>> {
      let node = (await view.get([from], signal))[0]
      if (!node) throw hidden(`node ${from}`)
      for (const [i, segment] of segments.entries()) {
        const next = await view.child(node.id, segment, signal)
        if (!next) return { node, rest: segments.slice(i) }
        node = next
      }
      return { node, rest: [] }
    },
    async ancestors(id, signal) {
      await known(id, signal)
      const found = (await access.aclChain(id, signal)) as AclChain
      return view.get(
        found.chain.map((n) => n.id),
        signal,
      )
    },
    async *walk(from, opts, signal) {
      await known(from, signal)
      const subs = await subscriptions(signal)
      const shares = await shareRoots(signal)
      for await (const page of access.walk(from, opts, signal)) {
        if (isOwner) {
          yield page.map((n) => visible({ node: n, rights: OWNER_RIGHTS, ancestorOnly: false }, subs))
          continue
        }
        const seen: VisibleNode[] = []
        for (const n of page) {
          const found = await infoOf(n.id, shares, signal)
          if (found) seen.push(visible(found, subs))
        }
        if (seen.length) yield seen
      }
    },
    async query(q, window, signal) {
      if (isOwner) return access.query(q, window, signal)
      const shares = await shareRoots(signal)
      if (shares.entries.length === 0) return { ids: [], total: 0 }
      const found = await access.query(
        { ...q, scope: [...new Set(shares.entries.map((e) => e.node))], scopeNodes: [...shares.ancestors] },
        { position: 0, limit: null },
        signal,
      )
      const ids: FileNodeId[] = []
      for (const id of found.ids) if (await infoOf(id, shares, signal)) ids.push(id)
      const start = Math.max(0, window.position)
      return { ids: ids.slice(start, window.limit === null ? undefined : start + window.limit), total: ids.length }
    },
    async nodesByBlob(blob: BlobId, limit, signal) {
      const subs = await subscriptions(signal)
      const out: VisibleNode[] = []
      for (const n of await access.nodesByBlob(blob, limit, signal)) {
        const info = await infoOf(n.id, undefined, signal)
        if (info && hasRights(info.rights, 'r')) out.push(visible(info, subs))
      }
      return out
    },
    usage: (signal) => access.usage(signal),
    quota: (signal) => access.quota(signal),
    token: (signal) => access.token(signal),
    async changesSince(scope, since, limit, signal) {
      if ('dir' in scope) await known(scope.dir, signal)
      const r = await access.changesSince(scope, since, limit, signal)
      if (isOwner || r.status === 'expired') return r
      // the actor cannot be told what changed in the rights anyone holds, a revoked share included: it starts over
      if (r.changes.some((c) => c.op === 'acl')) return { status: 'expired', oldest: r.token, token: r.token }
      const shares = await shareRoots(signal)
      const changes: FilesChange[] = []
      for (const c of r.changes) {
        if (c.op === 'acl') continue
        const seen = (await infoOf(c.node, shares, signal)) !== null
        // a node that left the actor's sight was removed from a directory it saw: that row tells it
        if (c.op === 'put' ? seen : c.parent !== null && (await infoOf(c.parent, shares, signal)) !== null)
          changes.push(c)
      }
      return { ...r, changes }
    },
    watch: (listener, signal) => access.watch(listener, signal),

    async read(id, range, signal) {
      await need(id, 'r', signal)
      return access.read(id, range, signal)
    },
    async put(target, body, o) {
      const origin: FilesOrigin = { ...o.origin, principal }
      if (!isOwner) {
        if (target.id !== undefined) await need(target.id, 'w', o.signal)
        else {
          const parent = target.parent as FileNodeId
          const existing = await access.child(parent, target.name as string, o.signal)
          await need(parent, existing ? 'w' : 'i', o.signal)
        }
      }
      return access.put(target, body, { ...o, origin })
    },
    blobWriter: (signal) => access.blobWriter(signal),

    apply,
    async mkdir(parent, name, o) {
      const r = (await apply([{ op: 'mkdir', parent, name }], { ...o, atomic: true })).results[0]
      return (r as { node: FileNode }).node
    },
    move: (id, to, o) => one({ op: 'update', id, patch: { parent: to.parent, name: to.name } }, o),
    copy: (id, to, { recursive, ...o }) => one({ op: 'copy', id, parent: to.parent, name: to.name, recursive }, o),
    trash: (ids, o) =>
      many(
        ids.map((id) => ({ op: 'trash', id })),
        o,
      ),
    restore: (ids, o) =>
      many(
        ids.map((id) => ({ op: 'restore', id })),
        o,
      ),
    destroy: (ids, recursive, o) =>
      many(
        ids.map((id) => ({ op: 'destroy', id, recursive })),
        o,
      ),

    async lock(t, req, o) {
      if (!isOwner) {
        if ('id' in t) await need(t.id, 'w', o.signal)
        else await need(t.parent, (await access.child(t.parent, t.name, o.signal)) ? 'w' : 'i', o.signal)
      }
      return access.lock(t, { ...req, principal }, { ...o, origin: { ...o.origin, principal } })
    },
    refreshLock: (token, _principal, timeout, signal) => access.refreshLock(token, principal, timeout, signal),
    unlock: (token, _principal, signal) => access.unlock(token, principal, signal),
    async locksOn(id, signal) {
      await known(id, signal)
      return access.locksOn(id, signal)
    },
    async locksRootedAt(ids, signal) {
      const shares = await shareRoots(signal)
      const ok: FileNodeId[] = []
      for (const id of ids) if (await infoOf(id, shares, signal)) ok.push(id)
      return access.locksRootedAt(ok, signal)
    },
    async verify(signal) {
      forOwner('the account')
      return access.verify(signal)
    },

    async myRights(id, signal) {
      return (await infoOf(id, undefined, signal))?.rights ?? ''
    },
    async getAcl(dir, signal) {
      await need(dir, 'a', signal)
      return aclEntries(dir, signal)
    },
    async setAcl(dir, entry, origin, signal): Promise<FilesToken> {
      const r = await apply([{ op: 'acl', id: dir, entry }], {
        onExists: 'fail',
        origin,
        atomic: true,
        ...(signal ? { signal } : {}),
      })
      return r.newToken
    },
    async setSubscribed(dir, subscribed, signal) {
      await known(dir, signal)
      await access.setSubscription(principal, dir, subscribed, signal)
      if (!isOwner) await core.hooks.recount(principal, ctx.account, signal)
    },
    async shares(signal): Promise<readonly SharedFolder[]> {
      const found = await shareRoots(signal)
      const nodes = [...new Set(found.entries.map((e) => e.node))]
      const subs = await subscriptions(signal)
      const out: SharedFolder[] = []
      for (const id of nodes) {
        const info = await infoOf(id, found, signal)
        // an entry inside another share is part of it
        const chain = ((await access.aclChain(id, signal)) as AclChain).chain
        if (!info || chain.slice(0, -1).some((n) => nodes.includes(n.id))) continue
        out.push({
          account: ctx.account,
          owner: ctx.owner,
          node: id,
          name: info.node.name,
          rights: info.rights,
          subscribed: subs.get(id) ?? false,
        })
      }
      return out
    },
    async copyFrom(source, items, opts): Promise<ApplyResult> {
      if (source.account === ctx.account) return apply(items, opts)
      const signal = opts.signal
      const ops: FileOp[] = []
      const tops: number[] = []
      const errors = new Map<number, FilesError>()
      for (const [k, item] of items.entries()) {
        try {
          const [src] = await source.get([item.id], signal)
          if (!src || !hasRights(src.myRights, 'r')) throw hidden(`node ${item.id}`)
          await need(item.parent, 'i', signal)
          const planned = await planCopy(source, item, src, ops.length)
          tops.push(ops.length)
          for (const op of planned) ops.push(op)
        } catch (err) {
          if (!(err instanceof FilesError) || opts.atomic) throw err
          errors.set(k, err)
          tops.push(-1)
        }
      }
      const r = await apply(ops, opts)
      const results: OpResult[] = tops.map((at, k) =>
        at < 0 ? { ok: false, error: errors.get(k) as FilesError } : (r.results[at] as OpResult),
      )
      return { ...r, results }
    },
  }

  /** `create` ops that copy a node of another account and, as far as the actor may read them, what is under it. */
  async function planCopy(source: FilesView, item: CopyOp, src: VisibleNode, base: number): Promise<FileOp[]> {
    const out: FileOp[] = []
    const add = (n: FileNode, parent: FileNodeId | { readonly after: number }, name: string, top: boolean): number => {
      const i = base + out.length
      if (out.length >= MAX_SUBTREE_NODES)
        throw new FilesError('FILES_TOO_MANY', `at most ${MAX_SUBTREE_NODES} nodes in one copy`)
      const o = top ? item.override : undefined
      out.push(
        n.type === 'directory'
          ? { op: 'mkdir', parent, name, ...(o?.times ? { times: o.times } : {}) }
          : {
              op: 'create',
              parent,
              name,
              blob: { id: n.blob as BlobId, size: n.size, from: source.account as AccountId },
              mediaType: o?.mediaType ?? (n.mediaType as string),
              executable: o?.executable ?? n.executable,
              ...(o?.times ? { times: o.times } : {}),
            },
      )
      return i
    }
    const walk = async (dir: VisibleNode, at: number): Promise<void> => {
      let after: string | undefined
      for (;;) {
        const page = await source.list(dir.id, { limit: 500, ...(after ? { after } : {}) })
        for (const child of page.items) {
          const i = add(child, { after: at }, child.name, false)
          if (child.type === 'directory') await walk(child, i)
        }
        if (page.next === null) return
        after = page.next
      }
    }
    const top = add(src, item.parent, item.name, true)
    if (src.type === 'directory' && item.recursive) await walk(src, top)
    return out
  }
  return view
}
