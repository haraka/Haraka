/**
 * The FileNode methods of the JMAP fake (draft-ietf-jmap-filenode-22, as the server implements them: FILENODE.md
 * of the Files design). One owner per account, so rights come only from `restrict`. Written from the draft and the
 * design, for the webmail's unit tests; the Playwright suites run against the real server.
 */
import { foldName, numberedName, validateName } from '../../../src/files/names.ts'
import { MethodError, type Obj, windowChanges } from './fake-core.ts'

export interface FileHost {
  readonly id: string
  readonly blobs: Map<string, { type: string; data: Uint8Array }>
  readonly state: { FileNode: number }
  readonly changes: {
    FileNode: { state: number; id: string; kind: 'created' | 'updated' | 'destroyed'; countsOnly: boolean }[]
  }
  newId(prefix: string): string
}

export interface FakeNode {
  id: string
  type: 'File' | 'Directory'
  parentId: string | null
  name: string
  created: string
  modified: string
  accessed: string
  changed: string
  blobId?: string
  size?: number
  mediaType?: string
  executable?: boolean
  role: string | null
  isSubscribed: boolean
  shareWith: Obj | null
  trashedFrom: { parentId: string | null; name: string; at: string } | null
}

export interface FilesOptions {
  /** What the files may use in octets, `null` for no limit; read at each write. Default 1 GiB. */
  readonly limit?: number | null | (() => number | null)
  readonly maxObjectsInGet?: number
  readonly maxObjectsInSet?: number
  readonly now?: () => Date
}

type Rights = Record<
  'mayRead' | 'mayAddChildren' | 'mayRename' | 'mayDelete' | 'mayModifyContent' | 'mayShare',
  boolean
>
const ALL: Rights = {
  mayRead: true,
  mayAddChildren: true,
  mayRename: true,
  mayDelete: true,
  mayModifyContent: true,
  mayShare: true,
}

export const FILENODE_CAPABILITY: Obj = {
  maxFileNodeDepth: 32,
  maxSizeFileNodeName: 255,
  forbiddenNameChars: '<>:"\\|?*',
  supportedNodeTypes: ['Directory', 'File'],
  fileNodeQuerySortOptions: ['id', 'name', 'tree', 'nodeType', 'size', 'mediaType', 'created', 'modified'],
  mayCreateTopLevelFileNode: true,
  webTrashUrl: null,
  caseInsensitiveNames: true,
  webUrlTemplate: null,
  webWriteUrlTemplate: null,
}

const iso = (d: Date): string => d.toISOString().replace(/\.\d+Z$/, 'Z')
const MEDIA_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/
const FILE_PROPS = ['blobId', 'size', 'mediaType', 'executable']
const DIR_PROPS = ['isSubscribed', 'myRights', 'shareWith', 'role']
const COMMON_PROPS = ['@type', 'id', 'parentId', 'name', 'created', 'modified', 'accessed', 'changed']
const VENDOR = 'harakamail.com:trashedFrom'

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

function glob(pattern: string, text: string): boolean {
  const re = [...pattern]
    .map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&')))
    .join('')
  return new RegExp(`^${re}$`, 'isu').test(text)
}

export class FileTree {
  readonly nodes = new Map<string, FakeNode>()
  readonly host: FileHost
  readonly #options: FilesOptions
  /** Rights below the owner's, by Directory id (a folder shared read-only, say). */
  readonly #rights = new Map<string, Partial<Rights>>()

  constructor(host: FileHost, options: FilesOptions = {}) {
    this.host = host
    this.#options = options
    const t = this.#make({ type: 'Directory', parentId: null, name: 'Trash' })
    t.role = 'trash'
    this.nodes.set(t.id, t)
  }

  get limit(): number | null {
    const l = this.#options.limit
    return l === undefined ? 2 ** 30 : typeof l === 'function' ? l() : l
  }

  get used(): number {
    let n = 0
    for (const x of this.nodes.values()) n += x.size ?? 0
    return n
  }

  get trash(): FakeNode {
    for (const n of this.nodes.values()) if (n.role === 'trash') return n
    throw new Error('no Trash')
  }

  #now(): string {
    return iso((this.#options.now ?? (() => new Date()))())
  }

  #make(init: Pick<FakeNode, 'type' | 'parentId' | 'name'> & Partial<FakeNode>): FakeNode {
    const at = this.#now()
    return {
      id: this.host.newId('F'),
      created: at,
      modified: at,
      accessed: at,
      changed: at,
      role: null,
      isSubscribed: true,
      shareWith: null,
      trashedFrom: null,
      ...(init.type === 'File' ? { mediaType: 'application/octet-stream', executable: false } : {}),
      ...init,
    }
  }

  /** Limits the owner's own rights on a Directory, as a share to somebody else would. */
  restrict(id: string, rights: Partial<Rights>): void {
    this.#rights.set(id, rights)
  }

  rightsOf(n: FakeNode): Rights {
    if (n.type === 'Directory') return { ...ALL, ...this.#rights.get(n.id) }
    const parent = n.parentId === null ? undefined : this.nodes.get(n.parentId)
    return parent === undefined ? ALL : this.rightsOf(parent)
  }

  commit(created: string[], updated: string[], destroyed: string[]): void {
    if (created.length + updated.length + destroyed.length === 0) return
    const state = ++this.host.state.FileNode
    const log = this.host.changes.FileNode
    for (const [ids, kind] of [
      [created, 'created'],
      [updated, 'updated'],
      [destroyed, 'destroyed'],
    ] as const)
      for (const id of ids) log.push({ state, id, kind, countsOnly: false })
  }

  /** Adds a node outside a request (a change made elsewhere); returns it. */
  add(
    parentId: string | null,
    name: string,
    file?: { data: Uint8Array | string; type?: string; modified?: string },
  ): FakeNode {
    let init: Pick<FakeNode, 'type' | 'parentId' | 'name'> & Partial<FakeNode>
    if (file === undefined) init = { type: 'Directory', parentId, name }
    else {
      const data = typeof file.data === 'string' ? new TextEncoder().encode(file.data) : file.data
      const type = file.type ?? 'application/octet-stream'
      const blobId = `b${this.host.newId('')}${this.nodes.size}`
      this.host.blobs.set(blobId, { type, data })
      init = { type: 'File', parentId, name, blobId, size: data.length, mediaType: type }
    }
    const node = this.#make(init)
    if (file?.modified !== undefined) node.modified = file.modified
    this.nodes.set(node.id, node)
    this.commit([node.id], [], [])
    return node
  }

  /** The Directory at `path` below the top level, made as far as it is missing. */
  folder(path: string): FakeNode {
    let parent: FakeNode | undefined
    for (const name of path.split('/')) {
      const found = [...this.nodes.values()].find(
        (n) => n.parentId === (parent?.id ?? null) && n.type === 'Directory' && n.name === name,
      )
      parent = found ?? this.add(parent?.id ?? null, name)
    }
    return parent as FakeNode
  }

  /** Renames or moves without a request (a change made elsewhere). */
  patch(id: string, changes: Partial<Pick<FakeNode, 'name' | 'parentId'>>): void {
    const n = this.nodes.get(id) as FakeNode
    Object.assign(n, changes, { changed: this.#now() })
    this.commit([], [id], [])
  }

  discard(id: string): void {
    this.nodes.delete(id)
    this.commit([], [], [id])
  }

  // ---- views --------------------------------------------------------------------------------------------------

  #full(n: FakeNode): Obj {
    const pathOnly = n.type === 'Directory' && !this.rightsOf(n).mayRead
    const base: Obj = {
      id: n.id,
      '@type': n.type,
      parentId: n.parentId,
      name: n.name,
      created: pathOnly ? null : n.created,
      modified: pathOnly ? null : n.modified,
      accessed: pathOnly ? null : n.accessed,
      changed: pathOnly ? null : n.changed,
    }
    if (n.type === 'File')
      return { ...base, blobId: n.blobId, size: n.size, mediaType: n.mediaType, executable: n.executable ?? false }
    const myRights = this.rightsOf(n)
    return {
      ...base,
      isSubscribed: n.isSubscribed,
      myRights,
      // as the server answers: {} where the user may read it and nobody is shared with, null where it may not be read
      shareWith: pathOnly ? null : (n.shareWith ?? (myRights.mayShare && n.role === null ? {} : null)),
      role: pathOnly ? null : n.role,
      ...(n.role === null ? {} : {}),
    }
  }

  view(n: FakeNode, properties: unknown = null): Obj {
    const full = this.#full(n)
    if (n.trashedFrom !== null || properties !== null) full[VENDOR] = n.trashedFrom
    if (!Array.isArray(properties)) {
      delete full[VENDOR]
      return full
    }
    const out: Obj = { id: n.id, '@type': n.type }
    for (const p of properties as string[]) {
      if (p === VENDOR) out[p] = n.trashedFrom
      else if (p in full) out[p] = full[p]
    }
    return out
  }

  #ancestors(n: FakeNode): FakeNode[] {
    const out: FakeNode[] = []
    for (
      let p = n.parentId === null ? undefined : this.nodes.get(n.parentId);
      p !== undefined;
      p = p.parentId === null ? undefined : this.nodes.get(p.parentId)
    )
      out.push(p)
    return out
  }

  #isUnder(n: FakeNode, ancestorId: string): boolean {
    return this.#ancestors(n).some((a) => a.id === ancestorId)
  }

  #children(id: string | null, nodes = this.nodes): FakeNode[] {
    return [...nodes.values()].filter((n) => n.parentId === id)
  }

  #depth(n: FakeNode): number {
    return this.#ancestors(n).length
  }

  #height(n: FakeNode): number {
    return Math.max(-1, ...this.#children(n.id).map((c) => this.#height(c))) + 1
  }

  // ---- methods ------------------------------------------------------------------------------------------------

  method(name: string, args: Obj, created: Map<string, string>): Obj {
    switch (name) {
      case 'FileNode/get':
        return this.#get(args)
      case 'FileNode/changes': {
        const w = windowChanges(this.host.changes.FileNode, this.host.state.FileNode, args)
        return {
          accountId: this.host.id,
          oldState: w.oldState,
          newState: w.newState,
          hasMoreChanges: w.hasMoreChanges,
          created: w.created,
          updated: w.updated,
          destroyed: w.destroyed,
        }
      }
      case 'FileNode/set':
        return this.#set(args, created)
      case 'FileNode/copy':
        return this.#copy(args, created)
      case 'FileNode/query':
        return this.#query(args)
      case 'FileNode/queryChanges':
        return this.#queryChanges(args)
      default:
        throw new MethodError('unknownMethod', name)
    }
  }

  #get(args: Obj): Obj {
    const ids = args.ids as string[] | null
    if (ids === null || ids === undefined) throw new MethodError('requestTooLarge', 'ids must be given')
    if (ids.length > (this.#options.maxObjectsInGet ?? 500)) throw new MethodError('requestTooLarge')
    const properties = args.properties ?? null
    if (Array.isArray(properties))
      for (const p of properties as string[])
        if (![...COMMON_PROPS, ...FILE_PROPS, ...DIR_PROPS, VENDOR].includes(p))
          throw new MethodError('invalidArguments', `unknown property ${p}`)
    if (args.fetchParents !== undefined && typeof args.fetchParents !== 'boolean')
      throw new MethodError('invalidArguments', 'fetchParents')
    const list: Obj[] = []
    const seen = new Set<string>()
    const notFound: string[] = []
    for (const id of ids) {
      const n = this.nodes.get(id)
      if (n === undefined) notFound.push(id)
      else if (!seen.has(id)) {
        seen.add(id)
        list.push(this.view(n, properties))
      }
    }
    if (args.fetchParents === true)
      for (const id of seen)
        for (const a of this.#ancestors(this.nodes.get(id) as FakeNode))
          if (!seen.has(a.id)) {
            seen.add(a.id)
            list.push(this.view(a, properties))
          }
    return { accountId: this.host.id, state: String(this.host.state.FileNode), list, notFound }
  }

  // ---- set ----------------------------------------------------------------------------------------------------

  #set(args: Obj, createdIds: Map<string, string>): Obj {
    if (args.ifInState !== undefined && args.ifInState !== null && args.ifInState !== String(this.host.state.FileNode))
      throw new MethodError('stateMismatch')
    const onExists = args.onExists ?? null
    if (onExists !== null && onExists !== 'replace' && onExists !== 'rename')
      throw new MethodError('invalidArguments', 'onExists')
    const create = (args.create ?? {}) as Record<string, Obj>
    const update = (args.update ?? {}) as Record<string, Obj>
    const destroy = ((args.destroy ?? []) as string[]).filter((x, i, all) => all.indexOf(x) === i)
    if (
      Object.keys(create).length + Object.keys(update).length + destroy.length >
      (this.#options.maxObjectsInSet ?? 500)
    )
      throw new MethodError('requestTooLarge')
    const removeChildren = args.onDestroyRemoveChildren === true
    const res = new SetRun(this, args)
    const work = res.work
    const before = new Map([...this.nodes].map(([k, v]) => [k, { ...v }]))
    const order: string[] = []
    const destroying = new Set(destroy)
    let used = this.used

    for (const [id, patch] of Object.entries(update)) {
      const n = work.get(id)
      if (destroying.has(id)) {
        res.notUpdated[id] = { type: 'willDestroy' }
        continue
      }
      if (n === undefined) {
        res.notUpdated[id] = { type: 'notFound' }
        continue
      }
      const err = this.#update(n, patch, work, createdIds)
      if (err !== null) {
        Object.assign(n, before.get(id))
        res.notUpdated[id] = err
        continue
      }
      order.push(id)
      res.updated[id] = null
    }

    const pending = Object.entries(create)
    const cids = new Map<string, string>()
    let progress = true
    while (pending.length > 0 && progress) {
      progress = false
      for (let i = 0; i < pending.length; i++) {
        const [cid, obj] = pending[i] as [string, Obj]
        const parent = obj.parentId
        if (
          typeof parent === 'string' &&
          parent.startsWith('#') &&
          !cids.has(parent.slice(1)) &&
          !createdIds.has(parent.slice(1))
        ) {
          if (pending.some(([c]) => c === parent.slice(1))) continue
          res.notCreated[cid] = { type: 'invalidProperties', properties: ['parentId'] }
          pending.splice(i--, 1)
          progress = true
          continue
        }
        pending.splice(i--, 1)
        progress = true
        const out = this.#create(cid, obj, work, (c) => cids.get(c) ?? createdIds.get(c), used)
        if ('error' in out) res.notCreated[cid] = out.error
        else {
          cids.set(cid, out.node.id)
          createdIds.set(cid, out.node.id)
          used += out.node.size ?? 0
          work.set(out.node.id, out.node)
          res.created[cid] = out.node.id
          order.push(out.node.id)
        }
      }
    }
    for (const [cid] of pending) res.notCreated[cid] = { type: 'invalidProperties', properties: ['parentId'] }

    for (const id of destroy) {
      const n = work.get(id)
      if (n === undefined) res.notDestroyed[id] = { type: 'notFound' }
      else {
        const err = this.#destroy(n, work, removeChildren, destroying, res)
        if (err !== null) res.notDestroyed[id] = err
      }
    }

    this.#resolveNames(work, before, order, res, onExists, removeChildren)
    return res.finish(this, before)
  }

  #update(n: FakeNode, patch: Obj, work: Map<string, FakeNode>, createdIds: Map<string, string>): Obj | null {
    const bad = (...properties: string[]) => ({ type: 'invalidProperties', properties })
    const rights = this.rightsOf(n)
    const nameBefore = n.name
    const parentBefore = n.parentId
    let sharedChange = false
    for (const [key, value] of Object.entries(patch)) {
      const head = key.split('/')[0] as string
      switch (head) {
        case 'id':
          if (value !== n.id) return bad('id')
          break
        case '@type':
          if (value !== n.type) return bad('@type')
          break
        case 'name': {
          if (typeof value !== 'string') return bad('name')
          if (value === n.name) break
          if (n.role !== null) return { type: 'forbidden' }
          if (!rights.mayRename) return { type: 'forbidden' }
          const problem = validateName(value, { topLevel: n.parentId === null })
          if (problem !== null) return { ...bad('name'), description: problem }
          n.name = value
          sharedChange = true
          break
        }
        case 'parentId': {
          const target =
            typeof value === 'string'
              ? value.startsWith('#')
                ? (createdIds.get(value.slice(1)) ?? value)
                : value
              : null
          if (target === n.parentId) break
          if (n.role !== null) return { type: 'forbidden' }
          if (!rights.mayRename) return { type: 'forbidden' }
          const parent = target === null ? undefined : work.get(target)
          if (target !== null && (parent === undefined || parent.type !== 'Directory')) return bad('parentId')
          if (parent !== undefined) {
            if (parent.id === n.id || this.#isUnder(parent, n.id)) return bad('parentId')
            if (!this.rightsOf(parent).mayAddChildren) return { type: 'forbidden' }
            if (this.#depth(parent) + 1 + this.#height(n) > 31) return bad('parentId')
          }
          n.parentId = target
          sharedChange = true
          break
        }
        case 'isSubscribed':
          if (typeof value !== 'boolean') return bad('isSubscribed')
          if (n.type !== 'Directory') break
          n.isSubscribed = value
          break
        case 'shareWith': {
          if (n.type !== 'Directory') break
          if (!rights.mayShare || n.role !== null) return { type: 'forbidden' }
          const map: Obj = { ...(n.shareWith ?? {}) }
          const [, principal] = key.split('/')
          if (principal === undefined) n.shareWith = value === null ? null : (value as Obj)
          else {
            if (value === null) delete map[principal]
            else map[principal] = value
            n.shareWith = Object.keys(map).length === 0 ? null : map
          }
          sharedChange = true
          break
        }
        case 'created':
        case 'modified':
        case 'accessed':
          if (!rights.mayModifyContent) return { type: 'forbidden' }
          if (value !== null && (typeof value !== 'string' || Number.isNaN(Date.parse(value)))) return bad(head)
          n[head] = value === null ? this.#now() : (value as string)
          sharedChange = true
          break
        case 'mediaType':
          if (n.type !== 'File') break
          if (value !== null && (typeof value !== 'string' || !MEDIA_TYPE.test(value))) return bad('mediaType')
          n.mediaType = value === null ? 'application/octet-stream' : (value as string)
          sharedChange = true
          break
        case 'executable':
          if (n.type === 'File') n.executable = value === true
          sharedChange = true
          break
        case 'blobId': {
          if (n.type !== 'File') break
          if (!rights.mayModifyContent) return { type: 'forbidden' }
          const blob = typeof value === 'string' ? this.host.blobs.get(value) : undefined
          if (blob === undefined) return { type: 'blobNotFound', notFound: [String(value)] }
          n.blobId = value as string
          n.size = blob.data.length
          sharedChange = true
          break
        }
        case 'role':
          if (value !== n.role) return { type: 'forbidden' }
          break
        case 'size':
        case 'changed':
        case 'myRights':
          if (!same(value, (this.#full(n) as Obj)[head])) return bad(head)
          break
        default:
          return bad(key)
      }
    }
    if (n.parentId !== parentBefore) {
      const trash = this.trash.id
      if (n.parentId === trash) n.trashedFrom = { parentId: parentBefore, name: nameBefore, at: this.#now() }
      else if (parentBefore === trash) n.trashedFrom = null
    }
    if (sharedChange) n.changed = this.#now()
    return null
  }

  #create(
    cid: string,
    obj: Obj,
    work: Map<string, FakeNode>,
    resolve: (cid: string) => string | undefined,
    used: number,
  ): { node: FakeNode } | { error: Obj } {
    const bad = (description: string | undefined, ...properties: string[]) => ({
      error: { type: 'invalidProperties', properties, ...(description === undefined ? {} : { description }) },
    })
    const type = obj['@type']
    if (type !== 'File' && type !== 'Directory') return bad(undefined, '@type')
    for (const key of Object.keys(obj))
      if (![...COMMON_PROPS, ...(type === 'File' ? FILE_PROPS : DIR_PROPS)].includes(key)) return bad(undefined, key)
    if (!('parentId' in obj)) return bad(undefined, 'parentId')
    let parentId: string | null = null
    if (obj.parentId !== null) {
      const raw = String(obj.parentId)
      parentId = raw.startsWith('#') ? (resolve(raw.slice(1)) ?? raw) : raw
      const parent = work.get(parentId)
      if (parent === undefined || parent.type !== 'Directory') return bad(undefined, 'parentId')
      if (!this.rightsOf(parent).mayAddChildren) return { error: { type: 'forbidden' } }
      if (this.#depth(parent) + 1 > 31) return bad(undefined, 'parentId')
    }
    if (typeof obj.name !== 'string') return bad(undefined, 'name')
    const problem = validateName(obj.name, { topLevel: parentId === null })
    if (problem !== null) return bad(problem, 'name')
    const init: Pick<FakeNode, 'type' | 'parentId' | 'name'> & Partial<FakeNode> = { type, parentId, name: obj.name }
    if (type === 'File') {
      const blobId = obj.blobId
      const blob = typeof blobId === 'string' ? this.host.blobs.get(blobId) : undefined
      if (typeof blobId !== 'string') return bad(undefined, 'blobId')
      if (blob === undefined) return { error: { type: 'blobNotFound', notFound: [blobId] } }
      if (obj.size !== undefined && obj.size !== blob.data.length) return bad(undefined, 'size')
      const mediaType = obj.mediaType ?? 'application/octet-stream'
      if (typeof mediaType !== 'string' || !MEDIA_TYPE.test(mediaType)) return bad(undefined, 'mediaType')
      if (this.limit !== null && used + blob.data.length > this.limit) return { error: { type: 'overQuota' } }
      init.blobId = blobId
      init.size = blob.data.length
      init.mediaType = mediaType
      init.executable = obj.executable === true
    } else if (obj.role !== undefined && obj.role !== null) return { error: { type: 'forbidden' } }
    const node = this.#make(init)
    for (const key of ['created', 'modified', 'accessed'] as const) {
      const v = obj[key]
      if (v === undefined || v === null) continue
      if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) return bad(undefined, key)
      node[key] = v
    }
    void cid
    return { node }
  }

  #destroy(
    n: FakeNode,
    work: Map<string, FakeNode>,
    removeChildren: boolean,
    destroying: ReadonlySet<string>,
    res: SetRun,
  ): Obj | null {
    if (n.role !== null) return { type: 'forbidden' }
    if (!this.rightsOf(n).mayDelete) return { type: 'forbidden' }
    const kids = this.#children(n.id, work).filter((c) => !destroying.has(c.id))
    if (kids.length > 0 && !removeChildren) return { type: 'nodeHasChildren' }
    const doomed: FakeNode[] = []
    const walk = (x: FakeNode): void => {
      for (const c of this.#children(x.id, work)) {
        if (c.role !== null) throw new MethodError('forbidden')
        doomed.push(c)
        walk(c)
      }
    }
    try {
      walk(n)
    } catch {
      return { type: 'forbidden' }
    }
    for (const d of doomed) if (!this.rightsOf(d).mayDelete) return { type: 'forbidden' }
    res.destroy(n.id)
    for (const d of doomed) res.destroy(d.id)
    work.delete(n.id)
    for (const d of doomed) work.delete(d.id)
    return null
  }

  /** The end-state name rule of draft §3.4: an untouched node keeps its name, else the first in processing order. */
  #resolveNames(
    work: Map<string, FakeNode>,
    before: Map<string, FakeNode>,
    order: string[],
    res: SetRun,
    onExists: unknown,
    removeChildren: boolean,
  ): void {
    for (;;) {
      const groups = new Map<string, FakeNode[]>()
      for (const n of work.values()) {
        const key = `${n.parentId}\u0000${foldName(n.name)}`
        groups.set(key, [...(groups.get(key) ?? []), n])
      }
      const clash = [...groups.values()].find((g) => g.length > 1)
      if (clash === undefined) return
      const touched = clash.filter((n) => order.includes(n.id))
      const untouched = clash.filter((n) => !order.includes(n.id))
      const winner = untouched[0] ?? touched.toSorted((a, b) => order.indexOf(a.id) - order.indexOf(b.id))[0]
      const loser = touched.find((n) => n !== winner) as FakeNode
      if (onExists === 'rename') {
        let i = 2
        const taken = (name: string): boolean =>
          [...work.values()].some((x) => x.parentId === loser.parentId && foldName(x.name) === foldName(name))
        let name = numberedName(loser.name, i, { directory: loser.type === 'Directory' })
        while (taken(name)) name = numberedName(loser.name, ++i, { directory: loser.type === 'Directory' })
        loser.name = name
        res.renamed(loser.id)
      } else if (onExists === 'replace' && untouched[0] !== undefined) {
        const err = this.#destroy(untouched[0], work, removeChildren, new Set(), res)
        if (err === null) continue
        res.reject(loser, before, err)
      } else res.reject(loser, before, { type: 'alreadyExists', existingId: (winner as FakeNode).id })
      order.splice(order.indexOf(loser.id), 1)
    }
  }

  // ---- copy ---------------------------------------------------------------------------------------------------

  #copy(args: Obj, createdIds: Map<string, string>): Obj {
    if (args.fromAccountId !== this.host.id) throw new MethodError('fromAccountNotFound')
    if (args.onSuccessDestroyOriginal === true) throw new MethodError('invalidArguments', 'onSuccessDestroyOriginal')
    const onExists = args.onExists ?? null
    const res = new SetRun(this, args)
    const work = res.work
    const before = new Map([...this.nodes].map(([k, v]) => [k, { ...v }]))
    const order: string[] = []
    let used = this.used
    for (const [cid, spec] of Object.entries((args.create ?? {}) as Record<string, Obj>)) {
      const source = work.get(String(spec.id))
      if (source === undefined) {
        res.notCreated[cid] = { type: 'notFound' }
        continue
      }
      if (!this.rightsOf(source).mayRead) {
        res.notCreated[cid] = { type: 'forbidden' }
        continue
      }
      const parentId = spec.parentId === null ? null : String(spec.parentId)
      const parent = parentId === null ? undefined : work.get(parentId)
      if (parentId !== null && (parent === undefined || parent.type !== 'Directory')) {
        res.notCreated[cid] = { type: 'invalidProperties', properties: ['parentId'] }
        continue
      }
      if (parent !== undefined && (parent.id === source.id || this.#isUnder(parent, source.id))) {
        res.notCreated[cid] = { type: 'invalidProperties', properties: ['parentId'] }
        continue
      }
      if (parent !== undefined && !this.rightsOf(parent).mayAddChildren) {
        res.notCreated[cid] = { type: 'forbidden' }
        continue
      }
      const name = typeof spec.name === 'string' ? spec.name : source.name
      const problem = validateName(name, { topLevel: parentId === null })
      if (problem !== null) {
        res.notCreated[cid] = { type: 'invalidProperties', properties: ['name'], description: problem }
        continue
      }
      const copyOf = (n: FakeNode, into: string | null, nm: string): FakeNode[] => {
        const c = this.#make({
          ...n,
          id: this.host.newId('F'),
          parentId: into,
          name: nm,
          role: null,
          shareWith: null,
          trashedFrom: null,
          isSubscribed: true,
        })
        const out = [c]
        for (const k of this.#children(n.id, work)) out.push(...copyOf(k, c.id, k.name))
        return out
      }
      const made = copyOf(source, parentId, name)
      const extra = made.reduce((n, x) => n + (x.size ?? 0), 0)
      if (this.limit !== null && used + extra > this.limit) {
        res.notCreated[cid] = { type: 'overQuota' }
        continue
      }
      used += extra
      for (const m of made) work.set(m.id, m)
      const top = made[0] as FakeNode
      for (const key of ['created', 'modified', 'accessed'] as const)
        if (typeof spec[key] === 'string') top[key] = spec[key] as string
      createdIds.set(cid, top.id)
      res.created[cid] = top.id
      for (const m of made) order.push(m.id)
    }
    const top = new Set(Object.values(res.created))
    this.#resolveNames(
      work,
      before,
      order.filter((id) => top.has(id)),
      res,
      onExists,
      args.onDestroyRemoveChildren === true,
    )
    return {
      ...res.finish(this, before),
      fromAccountId: this.host.id,
      destroyed: res.destroyedIds.length ? res.destroyedIds : null,
    }
  }

  // ---- query --------------------------------------------------------------------------------------------------

  #matches(n: FakeNode, f: Obj): boolean {
    if (typeof f.operator === 'string') {
      const cs = (f.conditions as Obj[]).map((c) => this.#matches(n, c))
      if (f.operator === 'AND') return cs.every(Boolean)
      if (f.operator === 'OR') return cs.some(Boolean)
      if (f.operator === 'NOT') return !cs.some(Boolean)
      throw new MethodError('unsupportedFilter', String(f.operator))
    }
    for (const [k, v] of Object.entries(f)) {
      switch (k) {
        case 'isTopLevel':
          if ((n.parentId === null) !== v) return false
          break
        case 'parentId':
          if (n.parentId !== v) return false
          break
        case 'ancestorId':
          if (!this.#isUnder(n, String(v))) return false
          break
        case 'nodeType':
          if (n.type !== v) return false
          break
        case 'role':
          if (n.role !== v) return false
          break
        case 'hasAnyRole':
          if (n.type !== 'Directory' || (n.role !== null) !== v) return false
          break
        case 'blobId':
          if (n.blobId !== v) return false
          break
        case 'minSize':
          if (n.size === undefined || n.size < Number(v)) return false
          break
        case 'maxSize':
          if (n.size === undefined || n.size >= Number(v)) return false
          break
        case 'name':
          if (n.name !== v) return false
          break
        case 'nameMatch':
          if (!glob(String(v), n.name)) return false
          break
        case 'mediaType':
          if (n.mediaType !== v) return false
          break
        case 'mediaTypeMatch':
          if (n.mediaType === undefined || !glob(String(v), n.mediaType)) return false
          break
        case 'createdBefore':
          if (!(n.created < String(v))) return false
          break
        case 'createdAfter':
          if (!(n.created >= String(v))) return false
          break
        case 'modifiedBefore':
          if (!(n.modified < String(v))) return false
          break
        case 'modifiedAfter':
          if (!(n.modified >= String(v))) return false
          break
        case 'text':
          if (!`${n.name} ${n.mediaType ?? ''}`.toLowerCase().includes(String(v).toLowerCase())) return false
          break
        default:
          throw new MethodError('unsupportedFilter', k)
      }
    }
    return true
  }

  #sort(list: FakeNode[], sort: Obj[]): FakeNode[] {
    const key = (n: FakeNode, p: string): string | number | null => {
      switch (p) {
        case 'id':
          return n.id
        case 'name':
          return n.name
        case 'nodeType':
          return n.type === 'Directory' ? 0 : 2
        case 'size':
          return n.size ?? null
        case 'mediaType':
          return n.mediaType ?? null
        case 'created':
          return n.created
        case 'modified':
          return n.modified
        default:
          throw new MethodError('unsupportedSort', p)
      }
    }
    const fold = (s: string, collation: unknown): string =>
      collation === 'i;unicode-casemap' ? foldName(s) : s.replace(/[A-Z]/g, (c) => c.toLowerCase())
    return list.toSorted((a, b) => {
      for (const c of sort) {
        const p = String(c.property)
        if (c.collation !== undefined && c.collation !== 'i;ascii-casemap' && c.collation !== 'i;unicode-casemap')
          throw new MethodError('unsupportedSort', String(c.collation))
        let x = key(a, p)
        let y = key(b, p)
        if (p === 'name') {
          x = fold(String(x), c.collation)
          y = fold(String(y), c.collation)
        }
        const dir = c.isAscending === false ? -1 : 1
        if (x === null && y === null) continue
        if (x === null) return -dir
        if (y === null) return dir
        if (x !== y) return (x < y ? -1 : 1) * dir
      }
      return a.id < b.id ? -1 : 1
    })
  }

  #results(args: Obj): { ids: string[]; calculable: boolean } {
    const filter = (args.filter ?? null) as Obj | null
    const sort = (args.sort as Obj[] | null | undefined) ?? [{ property: 'name' }]
    const text = JSON.stringify([filter, sort, args.depth ?? null])
    const calculable = !/"(ancestorId|descendantId)"|"tree"/.test(text) && (args.depth ?? null) === null
    const hits = [...this.nodes.values()].filter((n) => filter === null || this.#matches(n, filter))
    return { ids: this.#sort(hits, sort).map((n) => n.id), calculable }
  }

  #query(args: Obj): Obj {
    const { ids: all, calculable } = this.#results(args)
    const cap = this.#options.maxObjectsInGet ?? 500
    let position = typeof args.position === 'number' ? args.position : 0
    if (position < 0) position = Math.max(0, all.length + position)
    if (typeof args.anchor === 'string') {
      const at = all.indexOf(args.anchor)
      if (at === -1) throw new MethodError('anchorNotFound')
      position = Math.max(0, at + Number(args.anchorOffset ?? 0))
    }
    const wanted = typeof args.limit === 'number' ? args.limit : cap
    const limit = Math.min(wanted, cap)
    return {
      accountId: this.host.id,
      queryState: String(this.host.state.FileNode),
      canCalculateChanges: calculable,
      position,
      ids: all.slice(position, position + limit),
      ...(args.calculateTotal === true ? { total: all.length } : {}),
      ...(wanted > cap ? { limit: cap } : {}),
    }
  }

  #queryChanges(args: Obj): Obj {
    const { ids, calculable } = this.#results(args)
    if (!calculable) throw new MethodError('cannotCalculateChanges')
    const w = windowChanges(this.host.changes.FileNode, this.host.state.FileNode, { sinceState: args.sinceQueryState })
    if (
      typeof args.maxChanges === 'number' &&
      w.created.length + w.updated.length + w.destroyed.length > args.maxChanges
    )
      throw new MethodError('tooManyChanges')
    const index = new Map(ids.map((id, i) => [id, i]))
    const added = [...w.created, ...w.updated]
      .filter((id) => index.has(id))
      .map((id) => ({ id, index: index.get(id) as number }))
    added.sort((a, b) => a.index - b.index)
    return {
      accountId: this.host.id,
      oldQueryState: String(args.sinceQueryState),
      newQueryState: String(this.host.state.FileNode),
      removed: [...w.updated, ...w.destroyed],
      added,
      ...(args.calculateTotal === true ? { total: ids.length } : {}),
    }
  }
}

/** The bookkeeping of one /set or /copy: a working copy of the tree and what happened to each id. */
class SetRun {
  readonly work: Map<string, FakeNode>
  readonly created: Record<string, string> = {}
  readonly updated: Record<string, Obj | null> = {}
  readonly notCreated: Record<string, Obj> = {}
  readonly notUpdated: Record<string, Obj> = {}
  readonly notDestroyed: Record<string, Obj> = {}
  readonly destroyedIds: string[] = []
  readonly #renamed = new Set<string>()
  readonly #args: Obj

  constructor(tree: FileTree, args: Obj) {
    this.#args = args
    this.work = new Map([...tree.nodes].map(([k, v]) => [k, { ...v }]))
  }

  destroy(id: string): void {
    this.destroyedIds.push(id)
  }

  renamed(id: string): void {
    this.#renamed.add(id)
  }

  /** Undoes a node's change after losing a name: a failed create vanishes, a failed update returns to how it was. */
  reject(node: FakeNode, before: Map<string, FakeNode>, error: Obj): void {
    const cid = Object.entries(this.created).find(([, id]) => id === node.id)?.[0]
    if (cid !== undefined) {
      delete this.created[cid]
      this.notCreated[cid] = error
      this.work.delete(node.id)
      return
    }
    delete this.updated[node.id]
    this.notUpdated[node.id] = error
    const old = before.get(node.id)
    if (old !== undefined) this.work.set(node.id, { ...old })
  }

  finish(tree: FileTree, before: Map<string, FakeNode>): Obj {
    const nodes = tree.nodes
    const createdIds: string[] = []
    const updatedIds: string[] = []
    const destroyedIds = [...new Set(this.destroyedIds)].filter((id) => nodes.has(id))
    for (const [id, n] of this.work) {
      if (!nodes.has(id)) createdIds.push(id)
      else if (!same(before.get(id), n)) updatedIds.push(id)
    }
    nodes.clear()
    for (const [id, n] of this.work) nodes.set(id, n)
    const oldState = String(tree.host.state.FileNode)
    tree.commit(createdIds, updatedIds, destroyedIds)
    const created: Record<string, Obj> = {}
    for (const [cid, id] of Object.entries(this.created)) {
      const n = this.work.get(id) as FakeNode
      const v = tree.view(n)
      const sent = ((this.#args.create ?? {}) as Record<string, Obj>)[cid] ?? {}
      for (const k of Object.keys(sent)) if (same(sent[k], v[k])) delete v[k]
      created[cid] = { ...v, id, ...(this.#renamed.has(id) ? { name: n.name } : {}) }
    }
    const updated: Record<string, Obj | null> = {}
    for (const id of Object.keys(this.updated)) {
      const n = this.work.get(id)
      const server = {
        ...(n !== undefined && n.changed !== before.get(id)?.changed ? { changed: n.changed } : {}),
        ...(n !== undefined && this.#renamed.has(id) ? { name: n.name } : {}),
      }
      updated[id] = Object.keys(server).length ? server : null
    }
    return {
      accountId: tree.host.id,
      oldState,
      newState: String(tree.host.state.FileNode),
      created: Object.keys(created).length ? created : null,
      updated: Object.keys(updated).length ? updated : null,
      destroyed: destroyedIds.length ? destroyedIds : null,
      notCreated: Object.keys(this.notCreated).length ? this.notCreated : null,
      notUpdated: Object.keys(this.notUpdated).length ? this.notUpdated : null,
      notDestroyed: Object.keys(this.notDestroyed).length ? this.notDestroyed : null,
    }
  }
}
