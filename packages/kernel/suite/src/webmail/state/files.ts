import { currentLocale } from 'haraka/i18n'
import {
  ALL_RIGHTS,
  type FilesSort,
  fileErrorText,
  fileQuota,
  folderFilter,
  LIST_PROPERTIES,
  sortComparators,
  validateName,
} from '../files.ts'
import { filesText } from '../files.i18n.ts'
import { type JmapClient, JmapError } from '../jmap/client.ts'
import {
  CAPABILITY,
  type ChangesResponse,
  type CoreCapability,
  type FileNode,
  type FileNodeCapability,
  type FileNodeRights,
  type GetResponse,
  type Id,
  type Quota,
  type QueryChangesResponse,
  type QueryResponse,
  type SetError,
  type SetResponse,
  type StateChange,
} from '../jmap/types.ts'
import { type SelectHow, select } from '../selection.ts'
import { applyQueryChanges, errorText, type ListState } from './mail.ts'
import { Store } from './store.ts'

export const PAGE = 100

/** A screen of the Files app. `shared` is the overview of what others share (the sharing model supplies it). */
export type Place =
  | { readonly kind: 'folder'; readonly id: Id | null }
  | { readonly kind: 'trash' }
  | { readonly kind: 'shared' }

export interface Crumb {
  readonly id: Id | null
  readonly name: string
  readonly readable: boolean
}

export type { FilesSort }

/** What the server lets this account do and how big a request may be. */
export type FilesLimits = FileNodeCapability &
  Pick<CoreCapability, 'maxSizeUpload' | 'maxConcurrentUpload' | 'maxObjectsInSet' | 'collationAlgorithms'>

export type ConflictChoice = 'rename' | 'replace' | 'skip'

/** One name clash waiting for the user (draft-ietf-jmap-filenode §3.4 `alreadyExists`). */
export interface ConflictPrompt {
  readonly name: string
  readonly existing: FileNode | null
  readonly incoming: { readonly size: number | null; readonly modified: string | null } | null
  /** Clashes after this one. */
  readonly remaining: number
  readonly canReplace: boolean
  /** Replace sends the old item to the Trash (else it is deleted for good). */
  readonly toTrash: boolean
}

export interface FilesState {
  readonly status: 'idle' | 'loading' | 'ready' | 'error' | 'gone'
  readonly error: string | null
  readonly place: Place
  /** Root to the folder on screen. */
  readonly path: readonly Crumb[]
  /** Rights on the folder on screen; null at the top level. */
  readonly folder: FileNodeRights | null
  readonly trashId: Id | null
  readonly list: ListState
  readonly options: { readonly sort: FilesSort; readonly ascending: boolean; readonly filter: string }
  /** Bumped when cached nodes change, so rows re-render. */
  readonly version: number
  readonly selected: ReadonlySet<Id>
  readonly anchor: Id | null
  readonly rangeBase: ReadonlySet<Id>
  readonly cursor: Id | null
  readonly details: Id | null
  readonly renaming: Id | 'new-folder' | null
  readonly conflict: ConflictPrompt | null
  readonly quota: { readonly used: number; readonly limit: number; readonly shared: boolean } | null
  readonly online: boolean
  readonly canUndo: boolean
}

export interface FilesOptions {
  /** Toasts of the user's own model (one slot, so the model never toasts inside loops). */
  readonly notify?: (message: string, error?: boolean, undo?: () => Promise<void>) => void
  /** The first crumb of the top level: the owner's name in a shared account; "My files" in the language on screen by default. */
  readonly rootName?: string
}

const emptyList = (key: number): ListState => ({
  key,
  filter: null,
  total: 0,
  ids: [],
  queryState: null,
  loaded: false,
  errors: [],
})

const PATH_PROPERTIES = ['name', 'parentId', 'role', 'myRights']
const TRASHED_FROM = 'harakamail.com:trashedFrom'
const DEFAULT_LIMITS: FileNodeCapability = {
  maxFileNodeDepth: null,
  maxSizeFileNodeName: 255,
  forbiddenNameChars: null,
  supportedNodeTypes: ['File', 'Directory'],
  fileNodeQuerySortOptions: ['name'],
  mayCreateTopLevelFileNode: true,
  caseInsensitiveNames: true,
}

const DEFAULT_CORE: Pick<
  CoreCapability,
  'maxSizeUpload' | 'maxConcurrentUpload' | 'maxObjectsInSet' | 'collationAlgorithms'
> = {
  maxSizeUpload: 0,
  maxConcurrentUpload: 1,
  maxObjectsInSet: 500,
  collationAlgorithms: [],
}

type Patch = Record<string, unknown>

/** The account or folder is no longer open to the user (a share was withdrawn). */
const LOST = new Set(['accountNotFound', 'accountNotSupportedByMethod', 'forbidden'])
const isLost = (err: unknown): boolean => err instanceof JmapError && LOST.has(err.type)

/** A name clash and how to go on once the user has chosen. */
interface Clash {
  readonly name: string
  readonly existingId: Id
  readonly incoming: ConflictPrompt['incoming']
  apply(choice: ConflictChoice): Promise<SetError | null>
}

export type Outcome = { readonly ok: true; readonly id?: Id } | { readonly ok: false; readonly reason: string }

/** What `commitUploads` is asked to add, and how a name clash is to be settled. */
export interface CommitEntry {
  readonly parentId: Id | null
  readonly name: string
  readonly blobId: Id
  readonly mediaType: string
  readonly modified: string | null
  readonly mode: 'rename' | 'replace' | null
  /** The node `replace` moves aside. */
  readonly existingId?: Id
}

export type CommitResult = { readonly ok: true; readonly id: Id } | { readonly ok: false; readonly error: SetError }

/** The toast of a relocation, one whole sentence per case: agreement and word order differ between languages. */
interface Sentences {
  one(name: string): string
  many(count: number): string
  partial(p: { done: number; total: number; failed: number; reason: string }): string
}

/**
 * The Files view model over JMAP FileNode (draft-ietf-jmap-filenode): one folder at a time, paged for a virtual
 * list, selection, and every mutation applied at once with an undo. Own changes do not wait for push: each ends with
 * a list diff. A push or a reconnect brings the rest up to date (`resync`).
 */
export class FilesModel {
  readonly store: Store<FilesState>
  readonly client: JmapClient
  readonly nodes = new Map<Id, FileNode>()
  readonly #notify: NonNullable<FilesOptions['notify']>
  readonly #rootName: string | undefined
  #shownIn = currentLocale()
  #key = 0
  #nodeState: string | null = null
  readonly #pages = new Set<number>()
  #lastUndo: (() => Promise<void>) | undefined
  #quotaTimer: ReturnType<typeof setTimeout> | undefined
  #choice: ((c: ConflictChoice | 'cancel') => void) | undefined

  constructor(client: JmapClient, opts: FilesOptions = {}) {
    this.client = client
    this.#notify = opts.notify ?? (() => {})
    this.#rootName = opts.rootName
    this.store = new Store<FilesState>({
      status: 'idle',
      error: null,
      place: { kind: 'folder', id: null },
      path: [],
      folder: null,
      trashId: null,
      list: emptyList(0),
      options: { sort: 'name', ascending: true, filter: '' },
      version: 0,
      selected: new Set(),
      anchor: null,
      rangeBase: new Set(),
      cursor: null,
      details: null,
      renaming: null,
      conflict: null,
      quota: null,
      online: true,
      canUndo: false,
    })
  }

  get state(): FilesState {
    return this.store.get()
  }

  /** The top-level and Trash crumbs hold text of the language they were made in. */
  get languageChanged(): boolean {
    return this.#shownIn !== currentLocale()
  }

  get rootName(): string {
    return this.#rootName ?? filesText.t('place.mine')
  }

  get available(): boolean {
    return this.client.hasCapability(CAPABILITY.filenode)
  }

  /** The limits of the account; the defaults until the session has loaded. */
  get limits(): FilesLimits {
    if (!this.client.hasCapability(CAPABILITY.core)) return { ...DEFAULT_LIMITS, ...DEFAULT_CORE }
    const cap = this.client.session.accounts[this.client.accountId]?.accountCapabilities[CAPABILITY.filenode] as
      | FileNodeCapability
      | undefined
    return { ...DEFAULT_LIMITS, ...cap, ...this.client.core }
  }

  notify(message: string, error = false, undo?: () => Promise<void>): void {
    this.#notify(message, error, undo)
  }

  /** The Trash can take deleted items: it is visible here and its owner lets the user add to it. */
  get canTrash(): boolean {
    const t = this.state.trashId === null ? undefined : this.nodes.get(this.state.trashId)
    return t !== undefined && t.myRights?.mayAddChildren === true
  }

  // ---- loading ------------------------------------------------------------------------------------------------

  /** Loads the Trash id and the quota, then shows `place`. No-op once started. */
  async start(place: Place = { kind: 'folder', id: null }, details: Id | null = null): Promise<void> {
    if (this.state.status !== 'idle') return
    this.store.set({ status: 'loading' })
    try {
      await this.client.connect()
      await this.#findTrash(true)
      await this.show(place, details)
    } catch (err) {
      this.store.set(isLost(err) ? { status: 'gone' } : { status: 'error', error: errorText(err) })
    }
  }

  /** The Trash id; with `withQuota`, the meter too, in the same request (a screen starting asks little at once). */
  async #findTrash(withQuota = false): Promise<void> {
    const b = this.client.batch()
    const q = b.call<QueryResponse>('FileNode/query', { filter: { role: 'trash' }, limit: 1 })
    const g = b.call<GetResponse<FileNode>>('FileNode/get', { '#ids': q.ref('/ids'), properties: PATH_PROPERTIES })
    const quota =
      withQuota && this.client.hasCapability(CAPABILITY.quota)
        ? b.call<GetResponse<Quota>>('Quota/get', { ids: null })
        : undefined
    await b.send()
    // a meter that cannot be read is no reason not to show the files
    if (quota !== undefined) this.store.set({ quota: fileQuota((await quota.result.catch(() => ({ list: [] }))).list) })
    // the query's own error (an account that is gone) is the one to report, not the reference it breaks in `g`
    await q.result
    const trash = (await g.result).list[0]
    if (trash === undefined) {
      this.store.set({ trashId: null })
      return
    }
    this.nodes.set(trash.id, { ...this.nodes.get(trash.id), ...trash })
    this.store.set({ trashId: trash.id })
  }

  /** Shows `place`; `details` opens that node in the details pane. A folder the user cannot see is `gone`. */
  async show(place: Place, details: Id | null = null): Promise<void> {
    const key = ++this.#key
    this.#shownIn = currentLocale()
    this.#pages.clear()
    this.#pages.add(0)
    this.store.set((s) => ({
      status: 'loading',
      error: null,
      place,
      list: emptyList(key),
      options: { ...s.options, filter: '' },
      selected: new Set(),
      anchor: null,
      rangeBase: new Set(),
      cursor: null,
      renaming: null,
      details,
      conflict: null,
    }))
    if (place.kind === 'shared') {
      this.store.set({ status: 'ready', path: [], folder: null, list: { ...emptyList(key), loaded: true } })
      return
    }
    try {
      if (!(await this.#loadPath(place, key))) return
      this.#prune(details)
      this.store.set((s) => ({ list: { ...s.list, filter: this.#filter() } }))
      await this.#loadPage(0, key, true)
      if (key !== this.#key) return
      if (details !== null && !this.nodes.has(details)) await this.#fetch([details])
      if (this.state.status === 'loading') this.store.set({ status: 'ready' })
    } catch (err) {
      if (key === this.#key)
        this.store.set(isLost(err) ? { status: 'gone' } : { status: 'error', error: errorText(err) })
    }
  }

  /** The path and the folder's rights; false (and `gone`) when the folder is not visible to the user. */
  async #loadPath(place: Place, key: number): Promise<boolean> {
    const root: Crumb = { id: null, name: this.rootName, readable: true }
    if (place.kind === 'trash' || (place.kind === 'folder' && place.id !== null)) {
      const id = place.kind === 'trash' ? this.state.trashId : place.id
      if (id === null) {
        if (place.kind === 'trash') {
          this.store.set({ path: [{ id: null, name: filesText.t('place.trash'), readable: true }], folder: null })
          return true
        }
        return true
      }
      const res = await this.client.call<GetResponse<FileNode>>('FileNode/get', {
        ids: [id],
        properties: PATH_PROPERTIES,
        fetchParents: true,
      })
      if (key !== this.#key) return false
      this.#cache(res)
      const node = res.list.find((n) => n.id === id)
      if (node === undefined) {
        this.store.set({ status: 'gone', path: [root], folder: null })
        return false
      }
      const byId = new Map(res.list.map((n) => [n.id, n]))
      const chain: FileNode[] = []
      for (
        let n: FileNode | undefined = node;
        n !== undefined;
        n = n.parentId === null ? undefined : byId.get(n.parentId)
      )
        chain.unshift(n)
      const crumbs = chain.map((n) => ({
        id: n.id,
        name: n.role === 'trash' ? filesText.t('place.trash') : n.name,
        readable: n.myRights?.mayRead !== false,
      }))
      this.store.set({
        path: place.kind === 'trash' ? crumbs.slice(-1) : [root, ...crumbs],
        folder: node.myRights ?? null,
      })
      return true
    }
    this.store.set({ path: [root], folder: null })
    return true
  }

  #filter(): ListState['filter'] {
    const s = this.state
    if (s.place.kind === 'shared') return null
    return folderFilter(s.place, s.trashId, s.options.filter) as ListState['filter']
  }

  #order(): { sort: unknown } {
    const { sort, ascending } = this.state.options
    return { sort: sortComparators(sort, ascending, this.limits.collationAlgorithms.includes('i;unicode-casemap')) }
  }

  /** Loads the pages covering `[start, end)` that are not loaded or loading. */
  async ensureRange(start: number, end: number): Promise<void> {
    const list = this.state.list
    const first = Math.floor(Math.max(0, start) / PAGE)
    const last = list.queryState !== null ? Math.floor((Math.min(end, list.total) - 1) / PAGE) : first
    const loads: Promise<void>[] = []
    for (let p = first; p <= last; p++) {
      if (this.#pages.has(p)) continue
      this.#pages.add(p)
      loads.push(this.#loadPage(p, list.key))
    }
    await Promise.all(loads)
  }

  async #loadPage(page: number, key: number, fresh = false): Promise<void> {
    const filter = this.state.list.filter
    if (filter === null) {
      this.store.set((s) => ({ list: { ...s.list, loaded: true, queryState: s.list.queryState ?? '' } }))
      return
    }
    const b = this.client.batch()
    const q = b.call<QueryResponse>('FileNode/query', {
      filter,
      ...this.#order(),
      position: page * PAGE,
      limit: PAGE,
      calculateTotal: true,
    })
    const g = b.call<GetResponse<FileNode>>('FileNode/get', { '#ids': q.ref('/ids'), properties: LIST_PROPERTIES })
    try {
      await b.send()
      const [qr, gr] = await Promise.all([q.result, g.result])
      if (key !== this.state.list.key) return
      this.#cache(gr)
      this.store.set((s) => {
        const total = qr.total ?? s.list.total
        const ids = Array.from({ length: Math.max(total, qr.position + qr.ids.length) }, (_, i) =>
          fresh ? undefined : s.list.ids[i],
        )
        qr.ids.forEach((id, i) => {
          ids[qr.position + i] = id
        })
        return {
          list: { ...s.list, ids, total: ids.length, queryState: qr.queryState, loaded: true },
          version: s.version + 1,
        }
      })
    } catch (err) {
      this.#pages.delete(page)
      if (key !== this.state.list.key) return
      if (page === 0 && fresh) throw err
      this.store.set((s) => ({ list: { ...s.list, loaded: true } }))
      this.notify(errorText(err), true)
    }
  }

  #cache(res: GetResponse<FileNode>): void {
    if (this.#nodeState === null) this.#nodeState = res.state
    for (const n of res.list) this.nodes.set(n.id, Object.assign({}, this.nodes.get(n.id), n))
  }

  /** Keeps the Trash, the path, the page on screen and the details node; drops the rest. */
  #prune(details: Id | null): void {
    const keep = new Set<Id>([
      ...this.state.path.flatMap((c) => c.id ?? []),
      ...(this.state.trashId ? [this.state.trashId] : []),
    ])
    if (details !== null) keep.add(details)
    for (const id of this.nodes.keys()) if (!keep.has(id)) this.nodes.delete(id)
  }

  async #fetch(ids: readonly Id[]): Promise<void> {
    if (ids.length === 0) return
    const res = await this.client.call<GetResponse<FileNode>>('FileNode/get', { ids, properties: LIST_PROPERTIES })
    this.#cache(res)
    this.store.set((s) => ({ version: s.version + 1 }))
  }

  /** The row for a list position, or `undefined` while its page loads. */
  row(index: number): FileNode | undefined {
    const id = this.state.list.ids[index]
    return id === undefined ? undefined : this.nodes.get(id)
  }

  indexOf(id: Id): number {
    return this.state.list.ids.indexOf(id)
  }

  /** The folder id new items go into: the folder on screen (null at the top level; the Trash takes none). */
  get folderId(): Id | null {
    const p = this.state.place
    return p.kind === 'folder' ? p.id : null
  }

  // ---- options ------------------------------------------------------------------------------------------------

  async setOptions(patch: Partial<Pick<FilesState['options'], 'sort' | 'ascending'>>): Promise<void> {
    this.store.set((s) => ({ options: { ...s.options, ...patch } }))
    await this.#restart()
  }

  async setFilter(filter: string): Promise<void> {
    this.store.set((s) => ({ options: { ...s.options, filter } }))
    await this.#restart()
  }

  async #restart(): Promise<void> {
    const key = ++this.#key
    this.#pages.clear()
    this.#pages.add(0)
    this.store.set((s) => ({
      list: { ...emptyList(key), filter: this.#filter() },
      selected: new Set(),
      anchor: null,
      rangeBase: new Set(),
      cursor: null,
      version: s.version + 1,
    }))
    try {
      await this.#loadPage(0, key, true)
    } catch (err) {
      this.notify(errorText(err), true)
    }
  }

  /** `#reload` after a change whose own answer has been given: a failure here is the next push's to correct. */
  async #reloadQuietly(): Promise<void> {
    try {
      await this.#reload()
    } catch {
      // the list stays as it was
    }
  }

  /** Reloads the list from the top; the old rows stay until the first page arrives. */
  async #reload(): Promise<void> {
    this.#pages.clear()
    this.#pages.add(0)
    await this.#loadPage(0, this.state.list.key, true)
  }

  // ---- selection ----------------------------------------------------------------------------------------------

  setCursor(id: Id | null): void {
    this.store.set({ cursor: id })
  }

  /** A click picks the row alone (a mail click opens it instead); Shift ranges from it. */
  select(how: SelectHow, id: Id): void {
    if (how === 'click') {
      this.store.set({ selected: new Set([id]), anchor: id, rangeBase: new Set(), cursor: id })
      return
    }
    this.store.set((s) => {
      const next = select({ selected: s.selected, anchor: s.anchor, base: s.rangeBase }, how, id, s.list.ids)
      return { selected: next.selected, anchor: next.anchor, rangeBase: next.base, cursor: id }
    })
  }

  async moveCursor(delta: number): Promise<void> {
    const s = this.state
    const at = s.cursor === null ? -1 : this.indexOf(s.cursor)
    const next = Math.min(Math.max(at + delta, 0), s.list.total - 1)
    if (next < 0) return
    await this.ensureRange(next, next + 1)
    const id = this.state.list.ids[next]
    if (id === undefined) return
    this.store.set((st) => ({ cursor: id, anchor: id, rangeBase: st.selected }))
  }

  async extendSelection(delta: number): Promise<void> {
    const s = this.state
    const at = s.cursor === null ? -1 : this.indexOf(s.cursor)
    const next = Math.min(Math.max(at + delta, 0), s.list.total - 1)
    if (next < 0) return
    await this.ensureRange(next, next + 1)
    const id = this.state.list.ids[next]
    if (id === undefined) return
    if (s.cursor !== null && (this.state.anchor === null || this.indexOf(this.state.anchor) === -1))
      this.store.set((st) => ({ anchor: s.cursor, rangeBase: st.selected }))
    this.select('range', id)
  }

  selectAll(): void {
    this.store.set((s) => {
      const selected = new Set(s.list.ids.filter((x): x is Id => x !== undefined))
      return { selected, rangeBase: selected }
    })
  }

  clearSelection(): void {
    this.store.set({ selected: new Set(), rangeBase: new Set() })
  }

  /** What an action applies to: the selection, else the cursor row, else the node in the details pane. */
  targets(): Id[] {
    const s = this.state
    if (s.selected.size > 0) return [...s.selected]
    if (s.cursor !== null) return [s.cursor]
    return s.details === null ? [] : [s.details]
  }

  async openDetails(id: Id | null): Promise<void> {
    this.store.set({ details: id })
    if (id !== null && !this.nodes.has(id)) await this.#fetch([id])
  }

  setRenaming(renaming: FilesState['renaming']): void {
    this.store.set({ renaming })
  }

  setOnline(online: boolean): void {
    this.store.set({ online })
  }

  // ---- quota --------------------------------------------------------------------------------------------------

  async loadQuota(): Promise<void> {
    if (!this.client.hasCapability(CAPABILITY.quota)) return
    const res = await this.client.call<GetResponse<Quota>>('Quota/get', { ids: null })
    this.store.set({ quota: fileQuota(res.list) })
  }

  /** The meter after a change, once the burst of changes has settled. */
  #quotaSoon(): void {
    clearTimeout(this.#quotaTimer)
    this.#quotaTimer = setTimeout(() => this.loadQuota().catch(() => {}), 500)
  }

  // ---- changes ------------------------------------------------------------------------------------------------

  /** One call that sends `FileNode/set`, in chunks of `maxObjectsInSet`, and joins the responses. */
  async #set(args: {
    readonly create?: Record<string, Patch>
    readonly update?: Record<Id, Patch>
    readonly destroy?: readonly Id[]
    readonly onExists?: 'rename' | 'replace' | null
    readonly onDestroyRemoveChildren?: boolean
  }): Promise<SetResponse<FileNode>> {
    const max = this.limits.maxObjectsInSet
    const ops = [
      ...Object.entries(args.create ?? {}).map(([key, value]) => ({ kind: 'create' as const, key, value })),
      ...Object.entries(args.update ?? {}).map(([key, value]) => ({ kind: 'update' as const, key, value })),
      ...(args.destroy ?? []).map((key) => ({ kind: 'destroy' as const, key, value: {} })),
    ]
    const settings = {
      ...(args.onExists === undefined ? {} : { onExists: args.onExists }),
      ...(args.onDestroyRemoveChildren === undefined ? {} : { onDestroyRemoveChildren: args.onDestroyRemoveChildren }),
    }
    const responses: SetResponse<FileNode>[] = []
    for (let i = 0; i < ops.length; i += max) {
      const chunk = ops.slice(i, i + max)
      const part: Patch = { ...settings }
      for (const kind of ['create', 'update'] as const) {
        const items = chunk.filter((o) => o.kind === kind)
        if (items.length) part[kind] = Object.fromEntries(items.map((o) => [o.key, o.value]))
      }
      const gone = chunk.filter((o) => o.kind === 'destroy').map((o) => o.key)
      if (gone.length) part.destroy = gone
      responses.push(await this.client.call<SetResponse<FileNode>>('FileNode/set', part))
    }
    const join = <T>(pick: (r: SetResponse<FileNode>) => Readonly<Record<string, T>> | null | undefined) => {
      const entries = responses.flatMap((r) => Object.entries(pick(r) ?? {}))
      return entries.length ? Object.fromEntries(entries) : null
    }
    return {
      accountId: this.client.accountId,
      oldState: responses[0]?.oldState ?? null,
      newState: responses.at(-1)?.newState ?? '',
      created: join((r) => r.created),
      updated: join((r) => r.updated),
      destroyed: responses.flatMap((r) => r.destroyed ?? []),
      notCreated: join((r) => r.notCreated),
      notUpdated: join((r) => r.notUpdated),
      notDestroyed: join((r) => r.notDestroyed),
    }
  }

  /** After an own change: the list diff now, the meter soon. Push brings the same news later and finds nothing to do. */
  async #refresh(): Promise<void> {
    await this.#listChanges().catch(() => this.#reloadQuietly())
    this.#quotaSoon()
  }

  async #listChanges(): Promise<void> {
    const list = this.state.list
    if (list.queryState === null || list.filter === null) return this.#reload()
    let res: QueryChangesResponse
    try {
      res = await this.client.call<QueryChangesResponse>('FileNode/queryChanges', {
        filter: list.filter,
        ...this.#order(),
        sinceQueryState: list.queryState,
        calculateTotal: true,
      })
    } catch (err) {
      if (err instanceof JmapError && (err.type === 'cannotCalculateChanges' || err.type === 'unknownMethod'))
        return this.#reload()
      throw err
    }
    if (list.key !== this.state.list.key) return
    const next = applyQueryChanges(list.ids, res)
    if (next === undefined) return this.#reload()
    const missing = res.added.map((a) => a.id).filter((id) => !this.nodes.has(id))
    const stale = res.removed.filter((id) => this.nodes.has(id) && res.added.some((a) => a.id === id))
    await this.#fetch([...missing, ...stale])
    this.store.set((s) => ({
      list: { ...s.list, ids: next, total: next.length, queryState: res.newQueryState },
      version: s.version + 1,
    }))
  }

  // ---- push and reconnect -------------------------------------------------------------------------------------

  async applyChange(change: StateChange): Promise<void> {
    const types = change.changed[this.client.accountId]
    if (types === undefined) return
    const tasks: Promise<void>[] = []
    if ('FileNode' in types) tasks.push(this.resync())
    if ('Quota' in types) tasks.push(this.loadQuota())
    try {
      await Promise.all(tasks)
    } catch (err) {
      this.notify(errorText(err), true)
    }
  }

  /**
   * Brings everything on screen up to date after a push or a reconnect: cached nodes, the path (an ancestor may have
   * been renamed), the list, the Trash id, the node in the details pane and the quota.
   */
  async resync(): Promise<void> {
    const status = this.state.status
    if (status !== 'ready' && status !== 'gone') return
    const place = this.state.place
    if (place.kind === 'shared') return
    const key = this.#key
    try {
      await this.#resync(place, key)
    } catch (err) {
      if (!isLost(err)) throw err
      // an answer for a screen the user has left says nothing about the one on show
      if (key === this.#key) this.store.set({ status: 'gone' })
    }
  }

  async #resync(place: Exclude<Place, { kind: 'shared' }>, key: number): Promise<void> {
    if (this.#nodeState !== null && !(await this.#nodeChanges())) return
    if (key !== this.#key) return
    if (this.state.trashId === null) await this.#findTrash()
    if (!(await this.#loadPath(place, key))) return
    if (this.state.status === 'gone') this.store.set({ status: 'ready' })
    await this.#listChanges()
    const details = this.state.details
    if (details !== null) await this.#fetch([details])
    await this.loadQuota()
  }

  /** `FileNode/changes` since the last state: false when it had to reload the whole screen. */
  async #nodeChanges(): Promise<boolean> {
    let since = this.#nodeState as string
    const changed = new Set<Id>()
    for (;;) {
      let res: ChangesResponse
      try {
        res = await this.client.call<ChangesResponse>('FileNode/changes', { sinceState: since, maxChanges: 500 })
      } catch (err) {
        if (err instanceof JmapError && err.type === 'cannotCalculateChanges') {
          this.nodes.clear()
          this.#nodeState = null
          await this.show(this.state.place, this.state.details)
          return false
        }
        throw err
      }
      for (const id of res.destroyed) this.nodes.delete(id)
      for (const id of [...res.created, ...res.updated]) changed.add(id)
      since = res.newState
      if (!res.hasMoreChanges) break
    }
    this.#nodeState = since
    await this.#fetch([...changed].filter((id) => this.nodes.has(id)))
    return true
  }

  // ---- creating and renaming ----------------------------------------------------------------------------------

  /** The folders in `parentId` (null: the top level, without the Trash) and the path to it, for the move picker. */
  async listFolders(parentId: Id | null): Promise<{
    readonly path: readonly Crumb[]
    readonly folders: readonly FileNode[]
    /** The rights on `parentId`; null at the top level. */
    readonly rights: FileNodeRights | null
  }> {
    const where = parentId === null ? { isTopLevel: true } : { parentId }
    const b = this.client.batch()
    const q = b.call<QueryResponse>('FileNode/query', {
      filter: {
        operator: 'AND',
        conditions: [{ nodeType: 'Directory' }, where, { operator: 'NOT', conditions: [{ role: 'trash' }] }],
      },
      sort: [{ property: 'name', isAscending: true }],
      limit: 500,
    })
    const g = b.call<GetResponse<FileNode>>('FileNode/get', {
      '#ids': q.ref('/ids'),
      properties: ['name', 'parentId', 'myRights', 'role'],
    })
    const p =
      parentId === null
        ? null
        : b.call<GetResponse<FileNode>>('FileNode/get', {
            ids: [parentId],
            properties: PATH_PROPERTIES,
            fetchParents: true,
          })
    await b.send()
    const folders = (await g.result).list
    const root: Crumb = { id: null, name: this.rootName, readable: true }
    if (p === null) return { path: [root], folders, rights: null }
    const got = (await p.result).list
    const byId = new Map(got.map((n) => [n.id, n]))
    const chain: Crumb[] = []
    for (let n = byId.get(parentId as Id); n !== undefined; n = n.parentId === null ? undefined : byId.get(n.parentId))
      chain.unshift({ id: n.id, name: n.name, readable: n.myRights?.mayRead !== false })
    return { path: [root, ...chain], folders, rights: byId.get(parentId as Id)?.myRights ?? null }
  }

  /** A new folder in `parentId`, for the move picker; no selection, no toast. */
  async createFolderIn(parentId: Id | null, raw: string): Promise<Outcome> {
    const name = validateName(raw, this.limits)
    if (!name.ok) return { ok: false, reason: name.reason }
    try {
      const res = await this.#set({ create: { d: { '@type': 'Directory', parentId, name: name.name } } })
      const err = res.notCreated?.d
      if (err !== undefined) return { ok: false, reason: fileErrorText(err, { name: name.name }) }
      await this.#refresh()
      return { ok: true, id: String(res.created?.d?.id) }
    } catch (err) {
      return { ok: false, reason: errorText(err) }
    }
  }

  /** A new folder in the folder on screen. A refusal comes back as text for the field, not as a toast. */
  async createFolder(raw: string): Promise<Outcome> {
    const name = validateName(raw, this.limits)
    if (!name.ok) return { ok: false, reason: name.reason }
    try {
      const res = await this.#set({ create: { d: { '@type': 'Directory', parentId: this.folderId, name: name.name } } })
      const err = res.notCreated?.d
      if (err !== undefined) return { ok: false, reason: fileErrorText(err, { name: name.name }) }
      const id = String(res.created?.d?.id)
      await this.#refresh()
      this.select('click', id)
      return { ok: true, id }
    } catch (err) {
      return { ok: false, reason: errorText(err) }
    }
  }

  async rename(id: Id, raw: string): Promise<Outcome> {
    const node = this.nodes.get(id)
    const name = validateName(raw, this.limits)
    if (!name.ok) return { ok: false, reason: name.reason }
    if (node === undefined || node.name === name.name) return { ok: true, id }
    this.#patchNodes(new Map([[id, { name: name.name }]]))
    try {
      const res = await this.#set({ update: { [id]: { name: name.name } } })
      const err = res.notUpdated?.[id]
      if (err !== undefined) {
        this.#patchNodes(new Map([[id, { name: node.name }]]))
        return { ok: false, reason: fileErrorText(err, { name: name.name }) }
      }
      this.#undoable(async () => {
        await this.rename(id, node.name)
      })
      await this.#refresh()
      return { ok: true, id }
    } catch (err) {
      this.#patchNodes(new Map([[id, { name: node.name }]]))
      return { ok: false, reason: errorText(err) }
    }
  }

  #patchNodes(patches: ReadonlyMap<Id, Patch>): void {
    for (const [id, p] of patches) {
      const n = this.nodes.get(id)
      if (n !== undefined) this.nodes.set(id, { ...n, ...p } as FileNode)
    }
    this.store.set((s) => ({ version: s.version + 1 }))
  }

  #undoable(undo: () => Promise<void>): void {
    this.#lastUndo = undo
    this.store.set({ canUndo: true })
  }

  async undo(): Promise<void> {
    const run = this.#lastUndo
    this.#lastUndo = undefined
    this.store.set({ canUndo: false })
    if (run !== undefined) await run()
  }

  // ---- move, copy, delete -------------------------------------------------------------------------------------

  /** Moves nodes into `parentId` (null: the top level). `targetName` is for the toast. */
  async move(ids: readonly Id[], parentId: Id | null, targetName: string): Promise<void> {
    await this.#relocate(ids, () => ({ parentId }), {
      say: () => ({
        one: (name) => filesText.t('toast.move.one', { name, target: targetName }),
        many: (count) => filesText.t('toast.move.many', { count, target: targetName }),
        partial: (p) => filesText.t('toast.move.partial', { ...p, target: targetName }),
      }),
      onExists: null,
      conflicts: 'move',
    })
  }

  /** Delete = move into the Trash, renaming on a clash. False when there is no Trash to move into: the caller confirms and calls `destroy`. */
  async trash(ids: readonly Id[]): Promise<boolean> {
    const trashId = this.state.trashId
    if (!this.canTrash || trashId === null) return false
    await this.#relocate(ids, () => ({ parentId: trashId }), {
      say: () => ({
        one: (name) => filesText.t('toast.trash.one', { name }),
        many: (count) => filesText.t('toast.trash.many', { count }),
        partial: (p) => filesText.t('toast.trash.partial', p),
      }),
      onExists: 'rename',
      conflicts: null,
    })
    return true
  }

  /**
   * The core of move, delete and restore: patches the cached nodes and the list at once, sends the updates, and
   * reverts the ones the server refused. Name clashes go to the user unless `onExists` settles them.
   */
  async #relocate(
    ids: readonly Id[],
    patchFor: (id: Id) => Patch,
    o: { say: () => Sentences; onExists: 'rename' | null; conflicts: 'move' | null },
  ): Promise<void> {
    const movable = ids.filter((id) => this.nodes.has(id))
    if (movable.length === 0) return
    const before = new Map(movable.map((id) => [id, this.nodes.get(id) as FileNode]))
    const patches = new Map(movable.map((id) => [id, patchFor(id)]))
    const here = this.#leaving(patches)
    const prev = this.state.list
    const cursor = this.#nextCursor(here)
    this.#patchNodes(patches)
    if (here.size)
      this.store.set((s) => ({ list: withoutRows(s.list, here), selected: without(s.selected, here), cursor }))
    let res: SetResponse<FileNode>
    try {
      res = await this.#set({ update: Object.fromEntries(patches), onExists: o.onExists })
    } catch (err) {
      this.#revert(before, prev)
      this.notify(errorText(err), true)
      return
    }
    const refused = new Map<Id, SetError>(Object.entries(res.notUpdated ?? {}))
    const clashes = [...refused].filter(([, e]) => e.type === 'alreadyExists' && o.conflicts !== null)
    for (const id of refused.keys()) this.#revert(new Map([[id, before.get(id) as FileNode]]), undefined)
    if (refused.size) await this.#reloadQuietly()
    const failed = [...refused].filter(([id]) => !clashes.some(([c]) => c === id))
    const done = movable.filter((id) => !refused.has(id))
    if (done.length) {
      const back = new Map(done.map((id) => [id, inversePatch(before.get(id) as FileNode, patches.get(id) as Patch)]))
      this.#undoable(async () => {
        await this.#relocate(done, (id) => back.get(id) as Patch, {
          say: () => ({
            one: (name) => filesText.t('toast.back.one', { name }),
            many: (count) => filesText.t('toast.back.many', { count }),
            partial: (p) => filesText.t('toast.back.partial', p),
          }),
          onExists: 'rename',
          conflicts: null,
        })
      })
    }
    await this.#refresh()
    const first = failed[0]
    const say = o.say()
    const nameOf = (id: Id): string => String(patches.get(id)?.name ?? before.get(id)?.name)
    let summary: string
    if (first !== undefined)
      summary = say.partial({
        done: done.length,
        total: movable.length,
        failed: failed.length,
        reason: fileErrorText(first[1], { name: before.get(first[0])?.name }),
      })
    else summary = done.length === 1 ? say.one(nameOf(done[0] as Id)) : say.many(done.length)
    if (done.length || first !== undefined)
      this.notify(summary, done.length === 0, done.length ? () => this.undo() : undefined)
    if (clashes.length)
      await this.#settle(
        clashes.map(([id, e]) => {
          const node = before.get(id) as FileNode
          return {
            name: node.name,
            existingId: e.existingId as Id,
            incoming: { size: node.size ?? null, modified: node.modified ?? null },
            apply: (choice) => this.#applyChoice(id, patches.get(id) as Patch, e.existingId as Id, choice),
          }
        }),
      )
  }

  /** The ids among `patches` that leave the folder on screen. */
  #leaving(patches: ReadonlyMap<Id, Patch>): Set<Id> {
    const here = this.folderId
    const out = new Set<Id>()
    for (const [id, p] of patches)
      if ('parentId' in p && p.parentId !== here && this.state.list.ids.includes(id)) out.add(id)
    return out
  }

  #nextCursor(leaving: ReadonlySet<Id>): Id | null {
    const { ids, cursor } = this.state.list.ids.length
      ? { ids: this.state.list.ids, cursor: this.state.cursor }
      : { ids: [], cursor: null }
    if (cursor === null || !leaving.has(cursor)) return cursor
    const at = ids.indexOf(cursor)
    const after = ids.slice(at + 1).find((id) => id !== undefined && !leaving.has(id))
    return after ?? ids.slice(0, at).findLast((id) => id !== undefined && !leaving.has(id)) ?? null
  }

  #revert(before: ReadonlyMap<Id, FileNode>, list: ListState | undefined): void {
    for (const [id, n] of before) this.nodes.set(id, n)
    this.store.set((s) => ({ ...(list === undefined ? {} : { list }), version: s.version + 1 }))
  }

  /** Settles a clash after the user chose: keep both renames, replace sends the old node to the Trash first. */
  async #applyChoice(id: Id, patch: Patch, existingId: Id, choice: ConflictChoice): Promise<SetError | null> {
    if (choice === 'skip') return null
    const res =
      choice === 'rename'
        ? await this.#set({ update: { [id]: patch }, onExists: 'rename' })
        : await this.#replace(existingId, { update: { [id]: patch } })
    return res.notUpdated?.[existingId] ?? res.notUpdated?.[id] ?? res.notCreated?.[id] ?? null
  }

  /** Puts the node that holds the name into the Trash (or deletes it when there is none) and then runs `args`. */
  async #replace(
    existingId: Id,
    args: { update?: Record<Id, Patch>; create?: Record<string, Patch> },
  ): Promise<SetResponse<FileNode>> {
    const trashId = this.state.trashId
    if (this.canTrash && trashId !== null)
      return this.#set({ ...args, update: { ...args.update, [existingId]: { parentId: trashId } }, onExists: 'rename' })
    return this.#set({ ...args, onExists: 'replace', onDestroyRemoveChildren: true })
  }

  /** Copies nodes into `parentId`; with `parentId === this folder` and `duplicate`, a clash renames. */
  async copy(
    ids: readonly Id[],
    parentId: Id | null,
    targetName: string,
    opts: { duplicate?: boolean } = {},
  ): Promise<void> {
    const sources = ids.filter((id) => this.nodes.has(id))
    if (sources.length === 0) return
    const firstName = String(this.nodes.get(sources[0] as Id)?.name)
    const create = Object.fromEntries(sources.map((id, i) => [`c${i}`, { id, parentId }]))
    const accountId = this.client.accountId
    const copy = (args: Patch) =>
      this.client.call<{ created?: Record<string, FileNode> | null; notCreated?: Record<string, SetError> | null }>(
        'FileNode/copy',
        { fromAccountId: accountId, accountId, ...args },
      )
    let res: Awaited<ReturnType<typeof copy>>
    try {
      res = await copy({ create, onExists: opts.duplicate ? 'rename' : null })
    } catch (err) {
      this.notify(errorText(err), true)
      return
    }
    const refused = Object.entries(res.notCreated ?? {})
    const clashes = refused.filter(([, e]) => e.type === 'alreadyExists')
    const failed = refused.filter(([, e]) => e.type !== 'alreadyExists')
    const done = sources.length - refused.length
    await this.#refresh()
    const name = (cid: string) => this.nodes.get(sources[Number(cid.slice(1))] as Id)?.name
    const first = failed[0]
    if (done > 0 || first !== undefined) {
      let summary: string
      if (first !== undefined)
        summary = filesText.t('toast.copy.partial', {
          done,
          total: sources.length,
          failed: failed.length,
          reason: fileErrorText(first[1], { name: name(first[0]) }),
        })
      else if (opts.duplicate) summary = filesText.t('toast.copy.duplicate', { name: firstName })
      else if (sources.length === 1) summary = filesText.t('toast.copy.one', { name: firstName, target: targetName })
      else summary = filesText.t('toast.copy.many', { count: done, target: targetName })
      this.notify(summary, done === 0)
    }
    if (clashes.length)
      await this.#settle(
        clashes.map(([cid, e]) => {
          const node = this.nodes.get(sources[Number(cid.slice(1))] as Id) as FileNode
          const spec = { id: node.id, parentId }
          return {
            name: node.name,
            existingId: e.existingId as Id,
            incoming: { size: node.size ?? null, modified: node.modified ?? null },
            apply: async (choice) => {
              if (choice === 'skip') return null
              const r =
                choice === 'rename'
                  ? await copy({ create: { x: spec }, onExists: 'rename' })
                  : await this.#copyReplace(copy, e.existingId as Id, spec)
              return r.notCreated?.x ?? null
            },
          }
        }),
      )
  }

  async #copyReplace(
    copy: (args: Patch) => Promise<{ notCreated?: Record<string, SetError> | null }>,
    existingId: Id,
    spec: Patch,
  ): Promise<{ notCreated?: Record<string, SetError> | null }> {
    const trashId = this.state.trashId
    if (this.canTrash && trashId !== null) {
      const moved = await this.#set({ update: { [existingId]: { parentId: trashId } }, onExists: 'rename' })
      const err = moved.notUpdated?.[existingId]
      if (err !== undefined) return { notCreated: { x: err } }
      return copy({ create: { x: spec } })
    }
    return copy({ create: { x: spec }, onExists: 'replace', onDestroyRemoveChildren: true })
  }

  /** `copy` into the same folder, each under a new name. */
  duplicate(ids: readonly Id[]): Promise<void> {
    return this.copy(ids, this.folderId, '', { duplicate: true })
  }

  /** Deletes for good: Delete forever in the Trash, or a delete with no Trash to use. Nothing undoes it. */
  async destroy(ids: readonly Id[]): Promise<void> {
    const targets = ids.filter((id) => this.nodes.has(id))
    if (targets.length === 0) return
    const gone = new Set(targets)
    const prev = this.state.list
    const cursor = this.#nextCursor(gone)
    this.store.set((s) => ({ list: withoutRows(s.list, gone), selected: without(s.selected, gone), cursor }))
    const names = new Map(targets.map((id) => [id, this.nodes.get(id)?.name]))
    try {
      const res = await this.#set({ destroy: targets, onDestroyRemoveChildren: true })
      const failed = Object.entries(res.notDestroyed ?? {})
      for (const id of res.destroyed ?? []) this.nodes.delete(id)
      if (failed.length) await this.#reloadQuietly()
      const first = failed[0]
      let summary: string
      if (first !== undefined)
        summary = filesText.t('toast.destroy.partial', {
          done: targets.length - failed.length,
          total: targets.length,
          failed: failed.length,
          reason: fileErrorText(first[1], { name: names.get(first[0]) }),
        })
      else if (targets.length === 1)
        summary = filesText.t('toast.destroy.one', { name: String(names.get(targets[0] as Id)) })
      else summary = filesText.t('toast.destroy.many', { count: targets.length })
      this.notify(summary, first !== undefined && failed.length === targets.length)
    } catch (err) {
      this.#revert(new Map(), prev)
      this.notify(errorText(err), true)
    }
    this.#lastUndo = undefined
    this.store.set({ canUndo: false })
    await this.#refresh()
  }

  /** Moves nodes out of the Trash, to where they were when that folder still exists, else to the top level. */
  async restore(ids: readonly Id[]): Promise<void> {
    const targets = ids.filter((id) => this.nodes.has(id))
    if (targets.length === 0) return
    const got = await this.client.call<GetResponse<FileNode>>('FileNode/get', {
      ids: targets,
      properties: ['name', 'parentId', TRASHED_FROM],
    })
    const origin = new Map(got.list.map((n) => [n.id, n[TRASHED_FROM] ?? null]))
    const parents = [...new Set([...origin.values()].flatMap((o) => (o?.parentId ? [o.parentId] : [])))]
    const found =
      parents.length === 0
        ? new Set<Id>()
        : new Set(
            (
              await this.client.call<GetResponse<FileNode>>('FileNode/get', {
                ids: parents,
                properties: ['name', 'parentId', 'role'],
              })
            ).list
              .filter((p) => p.parentId !== this.state.trashId && p.id !== this.state.trashId)
              .map((p) => p.id),
          )
    let topLevel = 0
    await this.#relocate(
      targets,
      (id) => {
        const o = origin.get(id) ?? null
        const parent = o?.parentId && found.has(o.parentId) ? o.parentId : null
        if (parent === null) topLevel++
        return { parentId: parent, ...(o === null ? {} : { name: o.name }) }
      },
      {
        say: () => {
          const root = topLevel > 0 ? this.rootName : null
          return {
            one: (name) =>
              root === null
                ? filesText.t('toast.restore.one', { name })
                : filesText.t('toast.restore.one.root', { name, root }),
            many: (count) =>
              root === null
                ? filesText.t('toast.restore.many', { count })
                : filesText.t('toast.restore.many.root', { count, root }),
            partial: (p) =>
              root === null
                ? filesText.t('toast.restore.partial', p)
                : filesText.t('toast.restore.partial.root', { ...p, root }),
          }
        },
        onExists: 'rename',
        conflicts: null,
      },
    )
  }

  /** Deletes everything in the Trash for good, in chunks; says how far it is. */
  async emptyTrash(): Promise<void> {
    const trashId = this.state.trashId
    if (trashId === null) return
    const max = this.limits.maxObjectsInSet
    let deleted = 0
    let total = 0
    const refused: string[] = []
    try {
      for (;;) {
        const q = await this.client.call<QueryResponse>('FileNode/query', {
          filter: { parentId: trashId },
          limit: max,
          position: refused.length,
          calculateTotal: true,
        })
        total = Math.max(total, deleted + refused.length + (q.total ?? q.ids.length) - refused.length)
        if (q.ids.length === 0) break
        const res = await this.#set({ destroy: q.ids, onDestroyRemoveChildren: true })
        deleted += res.destroyed?.length ?? 0
        for (const e of Object.values(res.notDestroyed ?? {})) refused.push(e.type)
        if (q.ids.length < max) break
        this.notify(filesText.t('toast.empty.progress', { done: deleted, total }))
      }
      this.notify(
        refused.length
          ? filesText.t('toast.empty.partial', { count: refused.length })
          : filesText.t('toast.empty.done'),
      )
    } catch (err) {
      this.notify(errorText(err), true)
    }
    this.#lastUndo = undefined
    this.store.set({ canUndo: false })
    await this.#reloadQuietly()
    this.#quotaSoon()
  }

  // ---- name clashes -------------------------------------------------------------------------------------------

  /** Asks about each clash in turn; "for all" applies one choice to the rest. Returns when the last is settled. */
  async #settle(clashes: readonly Clash[]): Promise<void> {
    let all: ConflictChoice | null = null
    const failures: SetError[] = []
    for (const [i, clash] of clashes.entries()) {
      let choice: ConflictChoice | 'cancel' | null = all
      if (choice === null) {
        const existing = await this.#existing(clash.existingId)
        const rights = existing === null ? ALL_RIGHTS : (existing.myRights ?? this.state.folder ?? ALL_RIGHTS)
        this.store.set({
          conflict: {
            name: clash.name,
            existing,
            incoming: clash.incoming,
            remaining: clashes.length - i - 1,
            canReplace: rights.mayDelete,
            toTrash: this.canTrash,
          },
        })
        choice = await new Promise<ConflictChoice | 'cancel'>((resolve) => {
          this.#choice = resolve
        })
        this.store.set({ conflict: null })
        if (choice === 'cancel') return
        if (this.#all) all = choice
      }
      this.#all = false
      const err = await clash.apply(choice).catch((e: unknown) => ({ type: 'network', description: errorText(e) }))
      if (err !== null) failures.push(err)
    }
    await this.#refresh()
    if (failures[0] !== undefined) this.notify(fileErrorText(failures[0], {}), true)
  }

  #all = false

  /** The node that holds a name, for the prompt; without it the prompt still asks. */
  async #existing(id: Id): Promise<FileNode | null> {
    try {
      return (
        (await this.client.call<GetResponse<FileNode>>('FileNode/get', { ids: [id], properties: LIST_PROPERTIES }))
          .list[0] ?? null
      )
    } catch {
      return null
    }
  }

  /** The user's answer to the prompt on screen; `all` applies it to the clashes still to come. */
  resolveConflict(choice: ConflictChoice | 'cancel', all = false): void {
    this.#all = all
    const resolve = this.#choice
    this.#choice = undefined
    resolve?.(choice)
  }

  // ---- uploads ------------------------------------------------------------------------------------------------

  /** Creates the nodes of uploaded blobs; one `/set` per way of settling a name clash. */
  async commitUploads(entries: readonly CommitEntry[]): Promise<CommitResult[]> {
    const results: CommitResult[] = new Array(entries.length)
    const groups = Map.groupBy(entries.entries(), ([, e]) => e.mode ?? 'none')
    for (const [mode, group] of groups) {
      const create = Object.fromEntries(
        group.map(([i, e]) => [
          `u${i}`,
          {
            '@type': 'File',
            parentId: e.parentId,
            name: e.name,
            blobId: e.blobId,
            mediaType: e.mediaType,
            ...(e.modified === null ? {} : { modified: e.modified }),
          },
        ]),
      )
      let res: SetResponse<FileNode>
      if (mode === 'replace') {
        const old = group.flatMap(([, e]) => (e.existingId === undefined ? [] : [e.existingId]))
        const trashed = this.canTrash && this.state.trashId !== null
        res = trashed
          ? await this.#set({
              create,
              update: Object.fromEntries(old.map((id) => [id, { parentId: this.state.trashId }])),
              onExists: 'rename',
            })
          : await this.#set({ create, onExists: 'replace', onDestroyRemoveChildren: true })
      } else res = await this.#set({ create, onExists: mode === 'rename' ? 'rename' : null })
      for (const [i, entry] of group) {
        const err = res.notCreated?.[`u${i}`]
        const id = res.created?.[`u${i}`]?.id
        // the old file could not be set aside, so the new one was kept under another name
        const aside = mode === 'replace' ? res.notUpdated?.[entry.existingId ?? ''] : undefined
        results[i] =
          err === undefined && aside === undefined && id !== undefined
            ? { ok: true, id }
            : { ok: false, error: aside ?? err ?? { type: 'serverFail' } }
      }
    }
    await this.#refresh()
    return results
  }

  /** The URL a plain link downloads the file from; the server answers with `Content-Disposition: attachment`. */
  downloadUrl(node: FileNode): string | null {
    if (node.blobId === undefined || node.blobId === null) return null
    return this.client.downloadUrl(node.blobId, node.name, 'application/octet-stream')
  }
}

const without = (set: ReadonlySet<Id>, ids: ReadonlySet<Id>): Set<Id> => new Set([...set].filter((x) => !ids.has(x)))

function withoutRows(list: ListState, removed: ReadonlySet<Id>): ListState {
  let gone = 0
  const ids = list.ids.filter((x) => {
    const keep = x === undefined || !removed.has(x)
    if (!keep) gone++
    return keep
  })
  return { ...list, ids, total: list.total - gone }
}

/** The patch that undoes `patch` on `node`. */
function inversePatch(node: FileNode, patch: Patch): Patch {
  const inv: Patch = {}
  for (const key of Object.keys(patch)) if (key === 'parentId' || key === 'name') inv[key] = node[key]
  return inv
}
