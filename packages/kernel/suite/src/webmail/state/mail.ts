import { AUTH_RESULTS } from '../cal/invite.ts'
import { LIST_UNSUBSCRIBE } from '../compose.ts'
import { RECEIVED } from '../security.ts'
import { DescribedError, type JmapClient, JmapError } from '../jmap/client.ts'
import {
  CAPABILITY,
  type ChangesResponse,
  type Email,
  type Filter,
  type GetResponse,
  type Id,
  type Identity,
  type Mailbox,
  type MailboxRights,
  type QueryChangesResponse,
  type QueryResponse,
  type SetResponse,
  type StateChange,
  type Quota,
  type Thread,
} from '../jmap/types.ts'
import type { ContactCard } from '../contacts.ts'
import { type Labels, slugFor } from '../labels.ts'
import { parseSearch, searchFilter } from '../search.ts'
import { type SelectHow, select } from '../selection.ts'
import { folderLabel } from '../folders.ts'
import { holdUntil } from '../schedule.ts'
import { maxSnooze, untilText } from '../snooze.ts'
import { snooze as snoozeText } from '../snooze.i18n.ts'
import { mailModel } from './mail-model.i18n.ts'
import { byRole, findMailbox, type MailboxNode, mailboxTree } from './mailboxes.ts'
import { Store } from './store.ts'
import { WrittenError } from '../written.ts'

/** The store's default names (store.ini `[defaults] mailboxes`). */
const ROLE_NAMES = { drafts: 'Drafts', sent: 'Sent' } as const

export const LIST_PROPERTIES = [
  'id',
  'blobId',
  'threadId',
  'mailboxIds',
  'keywords',
  'size',
  'receivedAt',
  'from',
  'to',
  'cc',
  'subject',
  'sentAt',
  'hasAttachment',
  'preview',
] as const

export const READ_PROPERTIES = [
  ...LIST_PROPERTIES,
  'messageId',
  'inReplyTo',
  'references',
  'replyTo',
  'bcc',
  'textBody',
  'htmlBody',
  'attachments',
  'bodyValues',
  LIST_UNSUBSCRIBE,
  AUTH_RESULTS,
  RECEIVED,
] as const

export const PAGE = 50

const ALL_RIGHTS: MailboxRights = {
  mayReadItems: true,
  mayAddItems: true,
  mayRemoveItems: true,
  maySetSeen: true,
  maySetKeywords: true,
  mayCreateChild: true,
  mayRename: true,
  mayDelete: true,
  maySubmit: true,
}

export interface View {
  /** The folder shown; a search without `in:` ignores it. */
  readonly mailboxId: Id | null
  readonly search: string
}

/** The list tabs above the conversations: all, unread, flagged, or from the user's VIP contacts. */
export type Tab = 'all' | 'unread' | 'flagged' | 'vip'

export type Sort = 'newest' | 'oldest' | 'sender' | 'subject' | 'largest'

export interface ListOptions {
  readonly tab: Tab
  readonly sort: Sort
  /** Conversations (collapseThreads), or one row per message. */
  readonly threads: boolean
  /** The addresses of the VIP contacts, for the VIPs tab. */
  readonly vips: readonly string[]
}

const SORTS: Readonly<Record<Sort, readonly { property: string; isAscending: boolean }[]>> = {
  newest: [{ property: 'receivedAt', isAscending: false }],
  oldest: [{ property: 'receivedAt', isAscending: true }],
  sender: [
    { property: 'from', isAscending: true },
    { property: 'receivedAt', isAscending: false },
  ],
  subject: [
    { property: 'subject', isAscending: true },
    { property: 'receivedAt', isAscending: false },
  ],
  largest: [
    { property: 'size', isAscending: false },
    { property: 'receivedAt', isAscending: false },
  ],
}

function tabFilter(options: ListOptions): Filter | null {
  if (options.tab === 'unread') return { notKeyword: '$seen' }
  if (options.tab === 'flagged') return { hasKeyword: '$flagged' }
  if (options.tab === 'vip') return { operator: 'OR', conditions: options.vips.map((from) => ({ from })) }
  return null
}

export interface ListState {
  /** Identifies the query; responses for an older key are dropped. */
  readonly key: number
  readonly filter: Filter | null
  readonly total: number
  /** Thread representatives in order; `undefined` where a page is not loaded yet. */
  readonly ids: readonly (Id | undefined)[]
  readonly queryState: string | null
  readonly loaded: boolean
  readonly errors: readonly string[]
}

export interface Row {
  readonly email: Email
  readonly count: number
  readonly unread: boolean
  readonly flagged: boolean
  /** Search matches (RFC 8621 SearchSnippet), HTML-escaped with `<mark>`; only in a search. */
  readonly snippet?: Snippet
}

export interface Snippet {
  readonly subject: string | null
  readonly preview: string | null
}

export interface OpenThread {
  readonly threadId: Id
  readonly emailIds: readonly Id[]
  /** Unread when the thread loaded: reading marks them seen at once. */
  readonly unread: readonly Id[]
  readonly loading: boolean
}

export interface Toast {
  readonly id: number
  readonly message: string
  readonly undo?: () => Promise<void>
  readonly error?: boolean
}

export interface Scheduled {
  readonly id: Id
  readonly emailId: Id
  readonly sendAt: string
  readonly subject: string
  readonly to: readonly { readonly name: string | null; readonly email: string }[]
}

export interface MailState {
  readonly status: 'loading' | 'ready' | 'error'
  readonly mailboxes: readonly Mailbox[]
  readonly tree: readonly MailboxNode[]
  readonly identities: readonly Identity[]
  readonly view: View
  readonly list: ListState
  /** Bumped when cached emails change, so rows re-render. */
  readonly version: number
  readonly selected: ReadonlySet<Id>
  readonly anchor: Id | null
  /** The selection when the anchor was set (`Selection.base`). */
  readonly rangeBase: ReadonlySet<Id>
  readonly cursor: Id | null
  readonly open: OpenThread | null
  readonly toast: Toast | null
  /** Storage use (RFC 9425 `octets`), when the server offers quotas and one limits this account. */
  readonly quota: { readonly used: number; readonly limit: number } | null
  readonly options: ListOptions
  /** The last change can be undone (`z`). */
  readonly canUndo: boolean
}

type Patch = Record<string, unknown>

/** What the server applied of a batch of patches: their inverses for undo, and what it refused (null for none). */
interface Applied {
  readonly inverse: Map<Id, Patch>
  readonly failed: ReadonlySet<Id>
  readonly refused: string | null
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

/**
 * The mail view model: folders, the thread list of the current view (paged on demand for a virtual list),
 * selection and cursor, the open thread, and every mutation, applied optimistically with an undo.
 * Push (`StateChange`) is applied with /changes and /queryChanges, falling back to a reload (RFC 8620 §5.2, §5.6).
 */
export class MailModel {
  readonly store: Store<MailState>
  readonly client: JmapClient
  readonly emails = new Map<Id, Email>()
  readonly threads = new Map<Id, readonly Id[]>()
  readonly snippets = new Map<Id, Snippet>()
  /** Emails cached with their bodies (`bodyValues` and the part lists). */
  readonly #bodies = new Set<Id>()
  #emailState: string | null = null
  #key = 0
  #toastSeq = 0
  readonly #pages = new Set<number>()
  #lastUndo: (() => Promise<void>) | undefined
  /** Messages of the open thread that were unread when it opened or arrived since, and that nothing has marked read. */
  #pendingRead = new Set<Id>()
  readonly now: () => Date
  readonly #visible: () => boolean
  /** The user's label definitions, for `label:` in a search; the app points it at the settings. */
  labelDefs: () => Labels = () => ({})

  /** `visible`: whether the user can see the page; a hidden page reads nothing. */
  constructor(client: JmapClient, opts: { now?: () => Date; visible?: () => boolean } = {}) {
    this.client = client
    this.now = opts.now ?? (() => new Date())
    this.#visible = opts.visible ?? (() => true)
    this.store = new Store<MailState>({
      status: 'loading',
      mailboxes: [],
      tree: [],
      identities: [],
      view: { mailboxId: null, search: '' },
      list: emptyList(0),
      version: 0,
      selected: new Set(),
      anchor: null,
      rangeBase: new Set(),
      cursor: null,
      open: null,
      toast: null,
      quota: null,
      options: { tab: 'all', sort: 'newest', threads: true, vips: [] },
      canUndo: false,
    })
  }

  get state(): MailState {
    return this.store.get()
  }

  mailbox(role: string): Mailbox | undefined {
    return byRole(this.state.mailboxes, role)
  }

  /**
   * The mailbox with `role`, made again when an IMAP client deleted it. A top-level folder of the standard name and
   * no role takes the role, since the server refuses a second folder of that name.
   */
  async roleMailbox(role: 'drafts' | 'sent'): Promise<Mailbox> {
    const found = this.mailbox(role)
    if (found !== undefined) return found
    const name = ROLE_NAMES[role]
    const named = this.state.mailboxes.find(
      (m) => m.parentId === null && m.role === null && m.name.toLowerCase() === name.toLowerCase(),
    )
    const res = await this.client.call<SetResponse<Mailbox>>(
      'Mailbox/set',
      named === undefined ? { create: { box: { name, role } } } : { update: { [named.id]: { role } } },
    )
    const err = named === undefined ? res.notCreated?.box : res.notUpdated?.[named.id]
    if (err !== undefined) {
      const reason = errorText(new JmapError(err.type, err.description ?? err.type))
      throw new Written(err.type, mailModel.t('error.makeFolder', { name: folderLabel({ name, role }), reason }))
    }
    await this.loadMailboxes()
    return this.mailbox(role) as Mailbox
  }

  /**
   * What the user may do in the folder shown (RFC 8621 §2 myRights); everything when the server does not say. A
   * search spans folders, so it allows what the server will check per email.
   */
  get rights(): MailboxRights {
    const m = this.state.mailboxes.find((x) => x.id === this.state.view.mailboxId)
    return (this.state.view.search === '' ? m?.myRights : undefined) ?? ALL_RIGHTS
  }

  async start(): Promise<void> {
    this.store.set({ status: 'loading' })
    try {
      await this.client.connect()
      const identities = this.#identities().catch(() => [])
      await this.loadMailboxes()
      this.store.set({ identities: await identities })
      await this.loadQuota().catch(() => {})
      const inbox = this.mailbox('inbox') ?? this.state.mailboxes[0]
      await this.setView({ mailboxId: inbox?.id ?? null, search: '' })
      this.store.set({ status: 'ready' })
    } catch (err) {
      this.store.set({ status: 'error' })
      this.notify(errorText(err), true)
    }
  }

  async loadMailboxes(): Promise<void> {
    const res = await this.client.call<GetResponse<Mailbox>>('Mailbox/get', { ids: null })
    this.store.set({ mailboxes: res.list, tree: mailboxTree(res.list) })
  }

  async loadQuota(): Promise<void> {
    if (!this.client.hasCapability(CAPABILITY.quota)) return
    const res = await this.client.call<GetResponse<Quota>>('Quota/get', { ids: null })
    const octets = res.list.filter((q) => q.resourceType === 'octets' && q.types.includes('Email'))
    const q = octets.reduce<Quota | undefined>(
      (a, b) => (a === undefined || b.hardLimit - b.used < a.hardLimit - a.used ? b : a),
      undefined,
    )
    this.store.set({ quota: q === undefined ? null : { used: q.used, limit: q.hardLimit } })
  }

  /** Submissions the server is holding (send later), soonest first. */
  async scheduled(): Promise<Scheduled[]> {
    const b = this.client.batch()
    // RFC 8621 §7.3 offers no sort by sendAt, so the list is sorted here.
    const q = b.call<QueryResponse>('EmailSubmission/query', { filter: { undoStatus: 'pending' } })
    const subs = b.call<GetResponse<{ id: Id; emailId: Id; sendAt: string }>>('EmailSubmission/get', {
      '#ids': q.ref('/ids'),
      properties: ['emailId', 'sendAt'],
    })
    const emails = b.call<GetResponse<Email>>('Email/get', {
      '#ids': subs.ref('/list/*/emailId'),
      properties: ['subject', 'to'],
    })
    await b.send()
    const byId = new Map((await emails.result).list.map((e) => [e.id, e]))
    return (await subs.result).list
      .map((s) => ({
        id: s.id,
        emailId: s.emailId,
        sendAt: s.sendAt,
        subject: byId.get(s.emailId)?.subject ?? '',
        to: byId.get(s.emailId)?.to ?? [],
      }))
      .sort((x, y) => x.sendAt.localeCompare(y.sendAt))
  }

  /** Cancels a held submission (`undoStatus: canceled`) and puts its message back in Drafts. */
  async cancelScheduled(s: Scheduled): Promise<boolean> {
    const drafts = this.mailbox('drafts')?.id
    try {
      const res = await this.client.call<SetResponse<unknown>>('EmailSubmission/set', {
        update: { [s.id]: { undoStatus: 'canceled' } },
      })
      const err = res.notUpdated?.[s.id]
      if (err !== undefined) throw new JmapError(err.type, err.description ?? err.type)
      const back: Record<string, unknown> = { 'keywords/$draft': true }
      if (drafts !== undefined) back.mailboxIds = { [drafts]: true }
      await this.client.call('Email/set', { update: { [s.emailId]: back } })
      this.notify(mailModel.t('toast.scheduledCanceled'))
      return true
    } catch (err) {
      this.notify(errorText(err), true)
      return false
    }
  }

  /** Every contact card (JMAP Contacts, RFC 9610), for address suggestions; empty without the capability. */
  async contactCards(): Promise<readonly ContactCard[]> {
    if (!this.client.hasCapability(CAPABILITY.contacts)) return []
    const res = await this.client.call<GetResponse<ContactCard & { id: Id }>>('ContactCard/get', {
      ids: null,
      properties: ['name', 'emails'],
    })
    return res.list
  }

  async loadIdentities(): Promise<void> {
    this.store.set({ identities: await this.#identities() })
  }

  /**
   * The addresses the user may send from: its own identities, then those of each other account in the session that
   * grants a send right (the server lists them only then), marked with that account.
   */
  async #identities(): Promise<Identity[]> {
    const inAccount = (accountId: Id) =>
      this.client
        .call<GetResponse<Identity>>('Identity/get', { accountId })
        .then((r) => r.list.map((i) => ({ ...i, id: `${accountId}/${i.id}`, accountId })))
    // a shared account's model offers that account's addresses, named as the user's own model names them
    if (this.client.accountId !== this.client.ownAccountId) return inAccount(this.client.accountId)
    const own = await this.client.call<GetResponse<Identity>>('Identity/get', {})
    // new mail starts from the first identity; the server lists them in no useful order, so the login address leads
    const login = this.client.session.username.toLowerCase()
    const isLogin = (i: Identity) => Number(i.email.toLowerCase() === login)
    const mine = own.list.toSorted((a, b) => isLogin(b) - isLogin(a))
    const others = Object.entries(this.client.session.accounts).filter(
      ([id, a]) => id !== this.client.ownAccountId && CAPABILITY.submission in a.accountCapabilities,
    )
    const shared = await Promise.all(others.map(([accountId]) => inAccount(accountId).catch(() => [])))
    return [...mine, ...shared.flat()]
  }

  /** The filter for a view: the folder, or the parsed search (excluding Trash and Junk unless `in:` says). */
  filterFor(view: View): { filter: Filter | null; errors: readonly string[] } {
    const { filter, errors } = this.#viewFilter(view)
    const tab = tabFilter(this.state.options)
    if (tab === null) return { filter, errors }
    return { filter: filter === null ? tab : { operator: 'AND', conditions: [filter, tab] }, errors }
  }

  #viewFilter(view: View): { filter: Filter | null; errors: readonly string[] } {
    if (view.search.trim() === '')
      return { filter: view.mailboxId === null ? null : { inMailbox: view.mailboxId }, errors: [] }
    const parsed = parseSearch(view.search, {
      mailbox: (n) => findMailbox(this.state.tree, n),
      label: (n) => slugFor(this.labelDefs(), n),
      now: this.now(),
    })
    const exclude = ['trash', 'junk'].flatMap((r) => this.mailbox(r)?.id ?? [])
    return { filter: searchFilter(parsed, exclude), errors: parsed.errors }
  }

  /** Changes the tab, sort or grouping and reloads the list. */
  async setOptions(patch: Partial<ListOptions>): Promise<void> {
    this.store.set((s) => ({ options: { ...s.options, ...patch } }))
    await this.setView(this.state.view)
  }

  /** The sort and grouping of every list query (RFC 8621 §4.4). */
  #order(): { sort: readonly { property: string; isAscending: boolean }[]; collapseThreads: boolean } {
    const o = this.state.options
    return { sort: SORTS[o.sort], collapseThreads: o.threads }
  }

  async setView(view: View): Promise<void> {
    this.#key += 1
    this.#pages.clear()
    this.snippets.clear()
    this.#keepBodies([])
    const { filter, errors } = this.filterFor(view)
    this.store.set({
      view,
      list: { ...emptyList(this.#key), filter, errors, loaded: errors.length > 0 },
      selected: new Set(),
      anchor: null,
      rangeBase: new Set(),
      cursor: null,
      open: null,
    })
    // A search the parser could not fully read shows its errors and no results, not a broader result set.
    if (errors.length === 0) await this.ensureRange(0, PAGE)
  }

  /** Loads the pages covering `[start, end)` that are not loaded or loading. */
  async ensureRange(start: number, end: number): Promise<void> {
    const list = this.state.list
    if (list.errors.length > 0) return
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
    const list = this.state.list
    const b = this.client.batch()
    const q = b.call<QueryResponse>('Email/query', {
      filter: list.filter,
      ...this.#order(),
      position: page * PAGE,
      limit: PAGE,
      calculateTotal: true,
    })
    const reps = b.call<GetResponse<Email>>('Email/get', { '#ids': q.ref('/ids'), properties: ['threadId'] })
    const threads = b.call<GetResponse<Thread>>('Thread/get', { '#ids': reps.ref('/list/*/threadId') })
    const emails = b.call<GetResponse<Email>>('Email/get', {
      '#ids': threads.ref('/list/*/emailIds'),
      properties: this.#listProperties(),
    })
    try {
      await b.send()
      const [qr, tr, er] = await Promise.all([q.result, threads.result, emails.result])
      if (key !== this.state.list.key) return
      this.#cache(er, tr.list)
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
      if (this.state.view.search !== '' && qr.ids.length) this.#loadSnippets(qr.ids, key).catch(() => {})
    } catch (err) {
      this.#pages.delete(page)
      if (key !== this.state.list.key) return
      this.store.set((s) => ({ list: { ...s.list, loaded: true } }))
      this.notify(errorText(err), true)
    }
  }

  async #loadSnippets(ids: readonly Id[], key: number): Promise<void> {
    const res = await this.client.call<{ list: readonly (Snippet & { emailId: Id })[] }>('SearchSnippet/get', {
      filter: this.state.list.filter,
      emailIds: ids,
    })
    if (key !== this.state.list.key) return
    for (const s of res.list) this.snippets.set(s.emailId, { subject: s.subject, preview: s.preview })
    this.store.set((s) => ({ version: s.version + 1 }))
  }

  #cache(emails: GetResponse<Email>, threads?: readonly Thread[]): void {
    if (this.#emailState === null) this.#emailState = emails.state
    for (const e of emails.list) {
      this.emails.set(e.id, { ...this.emails.get(e.id), ...e })
      if (e.bodyValues !== undefined) this.#bodies.add(e.id)
    }
    for (const t of threads ?? []) this.threads.set(t.id, t.emailIds)
  }

  /**
   * Drops the bodies of every cached email but `keep`'s. A body part may be up to `maxBodyValueBytes`, and a session
   * reads many threads; opening one fetches its bodies again.
   */
  #keepBodies(keep: readonly Id[]): void {
    const kept = new Set(keep)
    for (const id of this.#bodies) {
      if (kept.has(id)) continue
      const e = this.emails.get(id)
      if (e !== undefined) {
        const { textBody: _t, htmlBody: _h, attachments: _a, bodyValues: _b, ...rest } = e
        this.emails.set(id, rest)
      }
      this.#bodies.delete(id)
    }
  }

  /** The row for a list position, or `undefined` while its page loads. */
  row(index: number): Row | undefined {
    const id = this.state.list.ids[index]
    const email = id === undefined ? undefined : this.emails.get(id)
    if (email === undefined) return undefined
    const ids = this.state.options.threads ? (this.threads.get(email.threadId) ?? [email.id]) : [email.id]
    const members = ids.flatMap((m) => this.emails.get(m) ?? [])
    const snippet = this.snippets.get(email.id)
    return {
      email,
      count: members.length,
      unread: members.some((m) => !m.keywords.$seen),
      flagged: members.some((m) => m.keywords.$flagged === true),
      ...(snippet === undefined ? {} : { snippet }),
    }
  }

  indexOf(id: Id): number {
    return this.state.list.ids.indexOf(id)
  }

  // Selection and cursor

  setCursor(id: Id | null): void {
    this.store.set({ cursor: id })
  }

  /** Moves the cursor by `delta` rows; opens that thread if one is open (j/k in the reading pane). */
  async moveCursor(delta: number): Promise<void> {
    const s = this.state
    const current = s.open !== null ? this.#openRep() : s.cursor
    const at = current === null ? -1 : this.indexOf(current)
    const next = Math.min(Math.max(at + delta, 0), s.list.total - 1)
    if (next < 0) return
    await this.ensureRange(next, next + 1)
    const id = this.state.list.ids[next]
    if (id === undefined) return
    this.store.set((s) => ({ cursor: id, anchor: id, rangeBase: s.selected }))
    // the state after the wait: a thread closed meanwhile (u right after j) stays closed
    if (this.state.open !== null) await this.openThread(id)
  }

  #openRep(): Id | null {
    const open = this.state.open
    if (open === null) return null
    return (
      this.state.list.ids.find((id) => id !== undefined && this.emails.get(id)?.threadId === open.threadId) ??
      this.state.cursor
    )
  }

  /** A pick of a row by click, toggle, long press or range (`select`); the cursor follows it. */
  select(how: SelectHow, id: Id): void {
    this.store.set((s) => {
      const next = select({ selected: s.selected, anchor: s.anchor, base: s.rangeBase }, how, id, s.list.ids)
      return { selected: next.selected, anchor: next.anchor, rangeBase: next.base, cursor: id }
    })
  }

  /** Shift+Down/Up: moves the cursor by `delta` rows and selects from the anchor (the cursor row if none) to it. */
  async extendSelection(delta: number): Promise<void> {
    const s = this.state
    const current = s.cursor ?? this.#openRep()
    const at = current === null ? -1 : this.indexOf(current)
    const next = Math.min(Math.max(at + delta, 0), s.list.total - 1)
    if (next < 0) return
    await this.ensureRange(next, next + 1)
    const id = this.state.list.ids[next]
    if (id === undefined) return
    if (current !== null && (this.state.anchor === null || this.indexOf(this.state.anchor) === -1))
      this.store.set((st) => ({ anchor: current, rangeBase: st.selected }))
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

  /**
   * What an action applies to: the selection, else the cursor row, else the open thread. The cursor moves first on a
   * click, before the thread it opens has loaded, so it is the user's latest choice.
   */
  targets(): Id[] {
    const s = this.state
    if (s.selected.size > 0) return [...s.selected]
    const rep = s.cursor ?? (s.open !== null ? this.#openRep() : null)
    return rep === null ? [] : [rep]
  }

  /**
   * Every email of the threads of `reps` (of the rows alone when the list shows messages, not conversations); with
   * `inView`, only those in the current folder.
   */
  threadEmails(reps: readonly Id[], inView = false): Id[] {
    const box = this.state.view.search === '' ? this.state.view.mailboxId : null
    const out: Id[] = []
    for (const rep of reps) {
      const email = this.emails.get(rep)
      if (email === undefined) continue
      for (const id of this.state.options.threads ? (this.threads.get(email.threadId) ?? [rep]) : [rep]) {
        const e = this.emails.get(id)
        if (e === undefined) continue
        if (inView && box !== null && !(box in e.mailboxIds)) continue
        out.push(id)
      }
    }
    return out
  }

  // Reading

  async openThread(rep: Id): Promise<void> {
    let threadId = this.emails.get(rep)?.threadId
    if (threadId === undefined) {
      const res = await this.client
        .call<GetResponse<Email>>('Email/get', { ids: [rep], properties: ['threadId'] })
        .catch(() => undefined)
      threadId = res?.list[0]?.threadId
      if (threadId === undefined) return this.notify(mailModel.t('toast.gone'), true)
    }
    this.#pendingRead.clear()
    this.store.set({
      open: { threadId, emailIds: this.threads.get(threadId) ?? [rep], unread: [], loading: true },
      cursor: rep,
    })
    const b = this.client.batch()
    const t = b.call<GetResponse<Thread>>('Thread/get', { ids: [threadId] })
    const e = b.call<GetResponse<Email>>('Email/get', {
      '#ids': t.ref('/list/*/emailIds'),
      properties: this.#readProperties(),
      fetchTextBodyValues: true,
      fetchHTMLBodyValues: true,
      maxBodyValueBytes: 1_000_000,
    })
    try {
      await b.send()
      const [tr, er] = await Promise.all([t.result, e.result])
      this.#cache(er, tr.list)
      if (this.state.open?.threadId !== threadId) return
      const ids = tr.list[0]?.emailIds ?? []
      this.#keepBodies(ids)
      const unread = ids.filter((id) => !this.emails.get(id)?.keywords.$seen)
      this.store.set((s) => ({ open: { threadId, emailIds: ids, unread, loading: false }, version: s.version + 1 }))
      this.#pendingRead = new Set(unread)
      await this.markOpenRead()
    } catch (err) {
      if (this.state.open?.threadId === threadId) this.store.set({ open: null })
      this.notify(errorText(err), true)
    }
  }

  /** The latest conversations with any of these addresses (from or to), newest first, for a contact's card. */
  async recentWith(addresses: readonly string[], limit = 5): Promise<readonly Email[]> {
    if (addresses.length === 0) return []
    const conditions = addresses.flatMap((a) => [{ from: a }, { to: a }, { cc: a }])
    const b = this.client.batch()
    const q = b.call<QueryResponse>('Email/query', {
      filter: { operator: 'OR', conditions },
      sort: [{ property: 'receivedAt', isAscending: false }],
      collapseThreads: true,
      limit,
    })
    const g = b.call<GetResponse<Email>>('Email/get', { '#ids': q.ref('/ids'), properties: this.#listProperties() })
    await b.send()
    return (await g.result).list
  }

  /**
   * The latest message of `rep`'s thread that is not a draft, with its bodies: a reply or forward from the list
   * without opening the thread.
   */
  async latestMessage(rep: Id): Promise<Email | undefined> {
    const threadId = this.emails.get(rep)?.threadId
    if (threadId === undefined) return undefined
    const b = this.client.batch()
    const t = b.call<GetResponse<Thread>>('Thread/get', { ids: [threadId] })
    const e = b.call<GetResponse<Email>>('Email/get', {
      '#ids': t.ref('/list/*/emailIds'),
      properties: this.#readProperties(),
      fetchTextBodyValues: true,
      fetchHTMLBodyValues: true,
      maxBodyValueBytes: 1_000_000,
    })
    await b.send()
    const [tr, er] = await Promise.all([t.result, e.result])
    this.#cache(er, tr.list)
    return (tr.list[0]?.emailIds ?? [])
      .map((id) => this.emails.get(id))
      .filter((m) => m !== undefined && m.keywords.$draft !== true)
      .at(-1)
  }

  /** The open thread once its bodies are loaded (a reply right after opening must wait for them). */
  threadReady(): Promise<OpenThread | null> {
    const ready = (): boolean => this.state.open === null || !this.state.open.loading
    if (ready()) return Promise.resolve(this.state.open)
    return new Promise((resolve) => {
      const off = this.store.subscribe(() => {
        if (!ready()) return
        off()
        resolve(this.state.open)
      })
    })
  }

  /**
   * Marks read what the open thread holds that was unread when it opened or has arrived since, while the page is
   * visible. A message the user marked unread afterwards is in no set, so it stays unread.
   */
  async markOpenRead(): Promise<void> {
    const open = this.state.open
    if (open === null || open.loading || this.#pendingRead.size === 0) return
    if (!this.#visible() || !this.rights.maySetSeen) return
    const ids = open.emailIds.filter((id) => this.#pendingRead.has(id) && !this.emails.get(id)?.keywords.$seen)
    this.#pendingRead.clear()
    // thread: false, since the default widens each id to its whole thread
    if (ids.length) await this.setKeyword(ids, '$seen', true, { undoable: false, thread: false })
  }

  closeThread(): void {
    this.#pendingRead.clear()
    this.#keepBodies([])
    this.store.set({ open: null })
  }

  // Mutations

  /**
   * Applies per-email patches locally, then sends them in batches of `maxObjectsInSet`; what fails or the server
   * refuses is reverted locally. `inverse` undoes the patch of an email that is not cached.
   */
  async #update(
    patches: ReadonlyMap<Id, Patch>,
    opts: { removeRows?: readonly Id[]; inverse?: Patch } = {},
  ): Promise<Applied> {
    const inverse = new Map<Id, Patch>()
    const before = new Map<Id, Email>()
    for (const [id, patch] of patches) {
      const e = this.emails.get(id)
      if (e === undefined) {
        if (opts.inverse !== undefined) inverse.set(id, opts.inverse)
        continue
      }
      before.set(id, e)
      inverse.set(id, inversePatch(e, patch))
      this.emails.set(id, applyPatch(e, patch))
    }
    const removed = new Set(opts.removeRows ?? [])
    const prevList = this.state.list
    this.store.set((s) => ({
      version: s.version + 1,
      ...(removed.size
        ? {
            list: withoutRows(s.list, removed),
            selected: new Set([...s.selected].filter((x) => !removed.has(x))),
            rangeBase: new Set([...s.rangeBase].filter((x) => !removed.has(x))),
          }
        : {}),
    }))
    if (removed.size) this.#repage()
    const all = [...patches]
    const batch = Math.max(1, this.client.core.maxObjectsInSet)
    const failed = new Set<Id>()
    for (let i = 0; i < all.length; i += batch) {
      const part = all.slice(i, i + batch)
      let res: SetResponse<Email>
      try {
        res = await this.client.call<SetResponse<Email>>('Email/set', { update: Object.fromEntries(part) })
      } catch (err) {
        if (i === 0) {
          for (const [id, e] of before) this.emails.set(id, e)
          this.store.set((s) => ({
            version: s.version + 1,
            ...(removed.size && s.list.key === prevList.key ? { list: prevList } : {}),
          }))
          throw err
        }
        // the earlier batches are on the server
        for (const [id] of all.slice(i)) failed.add(id)
        break
      }
      // RFC 8620 §5.3: each update stands alone, so the rest of a partly refused batch is on the server
      for (const id of Object.keys(res.notUpdated ?? {})) failed.add(id)
    }
    if (failed.size === 0) return { inverse, failed, refused: null }
    for (const id of failed) {
      inverse.delete(id)
      const e = before.get(id)
      if (e !== undefined) this.emails.set(id, e)
    }
    this.store.set((s) => ({ version: s.version + 1 }))
    if (removed.size) await this.#reload()
    return { inverse, failed, refused: mailModel.t('toast.notUpdated', { count: failed.size }) }
  }

  /** Rows were removed locally: page boundaries moved, so loaded-page bookkeeping restarts. */
  #repage(): void {
    this.#pages.clear()
    const ids = this.state.list.ids
    for (let p = 0; p * PAGE < ids.length; p++) {
      if (ids.slice(p * PAGE, (p + 1) * PAGE).every((x) => x !== undefined)) this.#pages.add(p)
    }
  }

  async #mutate(
    label: string,
    patches: Map<Id, Patch>,
    removeRows: readonly Id[],
    opts: { undoable?: boolean; inverse?: Patch } = {},
  ): Promise<Applied | null> {
    if (patches.size === 0) return null
    let done: Applied
    try {
      done = await this.#update(patches, { removeRows, ...(opts.inverse ? { inverse: opts.inverse } : {}) })
    } catch (err) {
      this.notify(errorText(err), true)
      return null
    }
    const { inverse, refused } = done
    const message = refused === null ? label : mailModel.t('toast.refused', { done: label, failed: refused })
    if (opts.undoable === false || (refused !== null && inverse.size === 0)) {
      if (refused !== null) this.notify(message, true)
      return done
    }
    const undo = async (): Promise<void> => {
      this.#lastUndo = undefined
      this.store.set({ canUndo: false })
      let undone: string | null
      try {
        undone = (await this.#update(inverse)).refused
      } catch (err) {
        this.notify(errorText(err), true)
        return
      }
      if (removeRows.length) await this.#reload()
      this.notify(undone ?? mailModel.t('toast.undone'), undone !== null)
    }
    this.#lastUndo = undo
    this.store.set({ canUndo: true })
    this.notify(message, refused !== null, undo)
    return done
  }

  async undo(): Promise<void> {
    await this.#lastUndo?.()
  }

  async setKeyword(
    reps: readonly Id[],
    keyword: string,
    on: boolean,
    opts: { undoable?: boolean; thread?: boolean; label?: string } = {},
  ): Promise<void> {
    const ids = opts.thread === false ? [...reps] : this.threadEmails(reps)
    const patches = new Map<Id, Patch>()
    for (const id of ids) {
      const e = this.emails.get(id)
      if (e !== undefined && (e.keywords[keyword] === true) !== on)
        patches.set(id, { [`keywords/${keyword}`]: on ? true : null })
    }
    const toast =
      opts.label !== undefined
        ? on
          ? 'toast.labelAdded'
          : 'toast.labelRemoved'
        : keyword === '$seen'
          ? on
            ? 'toast.read'
            : 'toast.unread'
          : keyword === '$flagged'
            ? on
              ? 'toast.flagged'
              : 'toast.unflagged'
            : 'toast.updated'
    await this.#mutate(mailModel.t(toast, { count: reps.length, name: opts.label ?? '' }), patches, [], opts)
  }

  /**
   * Marks every unread message of a folder read, the unloaded ones too. The folder's count drops at once; a refusal
   * reloads the counts, a failure restores them. A model not started yet (a shared account's, from the sidebar) loads
   * the folders first, for the folder's name.
   */
  async markAllRead(mailboxId: Id): Promise<void> {
    const find = () => this.state.mailboxes.find((m) => m.id === mailboxId)
    let box = find()
    let ids: Id[]
    try {
      if (box === undefined) {
        await this.loadMailboxes()
        box = find()
      }
      if (box !== undefined) this.#putMailbox({ ...box, unreadEmails: 0, unreadThreads: 0 })
      ids = await this.#unreadIn(mailboxId)
    } catch (err) {
      if (box !== undefined) this.#putMailbox(box)
      this.notify(errorText(err), true)
      return
    }
    const name = box === undefined ? undefined : folderLabel(box)
    if (ids.length === 0)
      return this.notify(
        name === undefined ? mailModel.t('toast.noUnread.unnamed') : mailModel.t('toast.noUnread', { name }),
      )
    const patches = new Map<Id, Patch>(ids.map((id) => [id, { 'keywords/$seen': true }]))
    const label =
      name === undefined
        ? mailModel.t('toast.markedFolder.unnamed', { count: ids.length })
        : mailModel.t('toast.markedFolder', { count: ids.length, name })
    const done = await this.#mutate(label, patches, [], { inverse: { 'keywords/$seen': null } })
    if (done === null && box !== undefined) this.#putMailbox(box)
    else if (done !== null && done.failed.size > 0) await this.loadMailboxes().catch(() => {})
  }

  /** The unread messages of a folder, paged by the server's `maxObjectsInGet`. */
  async #unreadIn(mailboxId: Id): Promise<Id[]> {
    const limit = Math.max(1, this.client.core.maxObjectsInGet)
    const ids = new Set<Id>()
    let position = 0
    for (;;) {
      const q = await this.client.call<QueryResponse>('Email/query', {
        filter: { inMailbox: mailboxId, notKeyword: '$seen' },
        position,
        limit,
        calculateTotal: true,
      })
      for (const id of q.ids) ids.add(id)
      position = q.position + q.ids.length
      if (q.ids.length === 0 || (q.total !== undefined && position >= q.total)) return [...ids]
    }
  }

  #putMailbox(m: Mailbox): void {
    this.store.set((s) => {
      const mailboxes = s.mailboxes.map((x) => (x.id === m.id ? m : x))
      return { mailboxes, tree: mailboxTree(mailboxes) }
    })
  }

  /** `s`: flags the threads unless every one is flagged, then unflags. */
  toggleFlag(reps = this.targets()): Promise<void> {
    const rows = this.#listedRows(reps)
    const allFlagged = rows.length > 0 && rows.every((r) => r?.flagged)
    if (allFlagged) return this.setKeyword(reps, '$flagged', false)
    // Fastmail flags the latest message of a conversation.
    const latest = reps.flatMap((rep) => {
      const ids = this.threadEmails([rep])
      return ids.length
        ? [
            ids.reduce((a, b) =>
              (this.emails.get(a)?.receivedAt ?? '') >= (this.emails.get(b)?.receivedAt ?? '') ? a : b,
            ),
          ]
        : []
    })
    return this.setKeyword(latest, '$flagged', true, { thread: false })
  }

  toggleRead(reps = this.targets()): Promise<void> {
    const unread = this.#listedRows(reps).some((r) => r?.unread)
    return this.setKeyword(reps, '$seen', unread)
  }

  /** The rows of those of `reps` in the list (`undefined` while uncached), in one pass over a large selection. */
  #listedRows(reps: readonly Id[]): (Row | undefined)[] {
    const at = new Map(this.state.list.ids.map((id, i) => [id, i]))
    return reps.flatMap((id) => {
      const i = at.get(id)
      return i === undefined ? [] : [this.row(i)]
    })
  }

  /** Moves the threads' emails in the current folder (every email, in a search) to `to`. */
  async move(reps: readonly Id[], to: Id, label?: string): Promise<void> {
    const view = this.state.view
    const from = view.search === '' ? view.mailboxId : null
    if (from === to) return
    const patches = new Map<Id, Patch>()
    for (const id of this.threadEmails(reps, true)) {
      const e = this.emails.get(id)
      if (e === undefined || (to in e.mailboxIds && Object.keys(e.mailboxIds).length === 1)) continue
      patches.set(
        id,
        from !== null && from in e.mailboxIds
          ? { [`mailboxIds/${from}`]: null, [`mailboxIds/${to}`]: true }
          : { mailboxIds: { [to]: true } },
      )
    }
    this.#advanceFrom(reps)
    await this.#mutate(label ?? this.#movedText(reps.length, to), patches, reps)
  }

  #movedText(count: number, to: Id): string {
    const target = this.state.mailboxes.find((m) => m.id === to)
    return target === undefined
      ? mailModel.t('toast.moved.unnamed', { count })
      : mailModel.t('toast.moved', { count, name: folderLabel(target) })
  }

  /** After a move out of the view, the reading pane shows the next thread (Fastmail's default). */
  #advanceFrom(reps: readonly Id[]): void {
    const s = this.state
    const open = s.open
    if (open === null && s.cursor === null) return
    const gone = new Set(reps)
    const at = s.list.ids.findLastIndex((x) => x !== undefined && gone.has(x))
    const next =
      s.list.ids.slice(at + 1).find((x) => x !== undefined && !gone.has(x)) ??
      s.list.ids
        .slice(0, at)
        .reverse()
        .find((x) => x !== undefined && !gone.has(x))
    if (next === undefined) {
      this.store.set({ open: null, cursor: null })
      return
    }
    this.store.set({ cursor: next })
    if (open !== null && reps.some((r) => this.emails.get(r)?.threadId === open.threadId))
      this.openThread(next).catch(() => {})
  }

  async archive(reps = this.targets()): Promise<void> {
    const archive = this.mailbox('archive')
    if (archive === undefined) return this.notify(mailModel.t('toast.noArchive'), true)
    await this.move(reps, archive.id, mailModel.t('toast.archived', { count: reps.length }))
  }

  /**
   * True where `remove` destroys `reps` for good: with no Trash to move to, in the Trash and Junk folders, and in a
   * search when every message found is in one of them (a search has no folder of its own).
   */
  removeDestroys(reps = this.targets()): boolean {
    if (this.mailbox('trash') === undefined) return true
    const final = (id: Id | null): boolean => {
      const role = this.state.mailboxes.find((m) => m.id === id)?.role
      return role === 'trash' || role === 'junk'
    }
    if (this.state.view.search === '') return final(this.state.view.mailboxId)
    const found = this.threadEmails(reps).flatMap((id) => this.emails.get(id) ?? [])
    return found.length > 0 && found.every((e) => Object.keys(e.mailboxIds).some(final))
  }

  /** Moves to Trash; where `removeDestroys`, destroys for good. */
  async remove(reps = this.targets()): Promise<void> {
    const trash = this.mailbox('trash')
    if (trash !== undefined && !this.removeDestroys(reps)) {
      await this.move(reps, trash.id, mailModel.t('toast.deleted', { count: reps.length }))
      return
    }
    await this.destroy(reps)
  }

  async destroy(reps: readonly Id[]): Promise<void> {
    const ids = this.threadEmails(reps, true)
    if (ids.length === 0) return
    this.#advanceFrom(reps)
    try {
      const res = await this.client.call<SetResponse<Email>>('Email/set', { destroy: ids })
      for (const id of res.destroyed ?? []) this.emails.delete(id)
    } catch (err) {
      this.notify(errorText(err), true)
      return
    }
    await this.#reload()
    this.notify(mailModel.t('toast.destroyed', { count: reps.length }))
  }

  /** What a list row and a reader ask of each email; `snoozed` only where the server has the capability. */
  #listProperties(): readonly string[] {
    return this.client.hasCapability(CAPABILITY.snooze) ? [...LIST_PROPERTIES, 'snoozed'] : LIST_PROPERTIES
  }

  #readProperties(): readonly string[] {
    return this.client.hasCapability(CAPABILITY.snooze) ? [...READ_PROPERTIES, 'snoozed'] : READ_PROPERTIES
  }

  /** The server's longest snooze in seconds; 0 when this account cannot snooze, and before the session is read. */
  get maxSnooze(): number {
    return this.client.hasCapability(CAPABILITY.snooze) ? maxSnooze(this.client) : 0
  }

  /** Whether the folder shown is the Snoozed folder. */
  get inSnoozed(): boolean {
    const v = this.state.view
    return v.search === '' && this.state.mailboxes.find((m) => m.id === v.mailboxId)?.role === 'snoozed'
  }

  /**
   * Snoozes the threads' emails in the current folder (every email, in a search) until `at`: they leave the list for
   * the Snoozed folder and return to where they were. In the Snoozed folder it changes the time.
   */
  async snooze(reps: readonly Id[], at: number): Promise<void> {
    const view = this.state.view
    const from = view.search === '' && !this.inSnoozed ? view.mailboxId : null
    const patches = new Map<Id, Patch>()
    for (const id of this.threadEmails(reps, true)) {
      if (this.emails.get(id) === undefined) continue
      patches.set(id, { snoozed: { until: holdUntil(at), ...(from === null ? {} : { moveToMailboxId: from }) } })
    }
    if (!this.inSnoozed) this.#advanceFrom(reps)
    const label = snoozeText.t('toast.snoozed', { count: reps.length, when: untilText(at, this.now()) })
    await this.#mutate(label, patches, this.inSnoozed ? [] : reps)
  }

  /** Moves the snoozed threads back to the folders they came from, now. */
  async unsnooze(reps = this.targets()): Promise<void> {
    const patches = new Map<Id, Patch>()
    for (const id of this.threadEmails(reps, true)) patches.set(id, { snoozed: null })
    this.#advanceFrom(reps)
    await this.#mutate(snoozeText.t('toast.unsnoozed', { count: reps.length }), patches, reps)
  }

  async markSpam(reps = this.targets()): Promise<void> {
    const junk = this.mailbox('junk')
    if (junk === undefined) return this.notify(mailModel.t('toast.noJunk'), true)
    await this.move(reps, junk.id, mailModel.t('toast.spam', { count: reps.length }))
  }

  // Folders

  async createMailbox(name: string, parentId: Id | null = null): Promise<Id | undefined> {
    try {
      const res = await this.client.call<SetResponse<Mailbox>>('Mailbox/set', { create: { new: { name, parentId } } })
      const err = res.notCreated?.new
      if (err !== undefined) throw new JmapError(err.type, err.description ?? err.type)
      await this.loadMailboxes()
      return res.created?.new?.id
    } catch (err) {
      this.notify(errorText(err), true)
      return undefined
    }
  }

  async updateMailbox(id: Id, patch: { name?: string; parentId?: Id | null }): Promise<boolean> {
    try {
      const res = await this.client.call<SetResponse<Mailbox>>('Mailbox/set', { update: { [id]: patch } })
      const err = res.notUpdated?.[id]
      if (err !== undefined) throw new JmapError(err.type, err.description ?? err.type)
      await this.loadMailboxes()
      return true
    } catch (err) {
      this.notify(errorText(err), true)
      return false
    }
  }

  async destroyMailbox(id: Id): Promise<boolean> {
    try {
      const res = await this.client.call<SetResponse<Mailbox>>('Mailbox/set', {
        destroy: [id],
        onDestroyRemoveEmails: false,
      })
      const err = res.notDestroyed?.[id]
      if (err !== undefined) throw new JmapError(err.type, err.description ?? err.type)
      await this.loadMailboxes()
      if (this.state.view.mailboxId === id)
        await this.setView({ mailboxId: this.mailbox('inbox')?.id ?? null, search: '' })
      return true
    } catch (err) {
      this.notify(errorText(err), true)
      return false
    }
  }

  // Push

  /** Applies a StateChange for this account: folders, cached emails, the list, the open thread. */
  async applyChange(change: StateChange): Promise<void> {
    const types = change.changed[this.client.accountId]
    if (types === undefined) return
    const tasks: Promise<void>[] = []
    if ('Email' in types || 'Thread' in types) tasks.push(this.resync())
    else if ('Mailbox' in types) tasks.push(this.loadMailboxes())
    if ('Identity' in types) tasks.push(this.loadIdentities())
    if ('Quota' in types) tasks.push(this.loadQuota())
    try {
      await Promise.all(tasks)
    } catch (err) {
      this.notify(errorText(err), true)
    }
  }

  /** Brings folders, cached emails and the list up to date (after a push, or a reconnect). */
  async resync(): Promise<void> {
    // Pushes missed while disconnected may be the only ones that moved the folder counts.
    await Promise.all([this.loadMailboxes(), this.#resyncMail()])
  }

  async #resyncMail(): Promise<void> {
    if (this.#emailState !== null) await this.#emailChanges()
    await this.#listChanges()
    const open = this.state.open
    if (open !== null) {
      const t = await this.client.call<GetResponse<Thread>>('Thread/get', { ids: [open.threadId] })
      const ids = t.list[0]?.emailIds
      if (ids === undefined) this.store.set({ open: null })
      else if (ids.join() !== open.emailIds.join()) {
        const missing = ids.filter((id) => this.emails.get(id)?.bodyValues === undefined)
        if (missing.length)
          this.#cache(
            await this.client.call<GetResponse<Email>>('Email/get', {
              ids: missing,
              properties: this.#readProperties(),
              fetchTextBodyValues: true,
              fetchHTMLBodyValues: true,
              maxBodyValueBytes: 1_000_000,
            }),
          )
        this.threads.set(open.threadId, ids)
        this.store.set((s) => ({ open: s.open === null ? null : { ...s.open, emailIds: ids }, version: s.version + 1 }))
        for (const id of ids)
          if (!open.emailIds.includes(id) && !this.emails.get(id)?.keywords.$seen) this.#pendingRead.add(id)
        await this.markOpenRead()
      }
    }
  }

  async #emailChanges(): Promise<void> {
    let since = this.#emailState as string
    const changedIds = new Set<Id>()
    for (;;) {
      let res: ChangesResponse
      try {
        res = await this.client.call<ChangesResponse>('Email/changes', { sinceState: since, maxChanges: 500 })
      } catch (err) {
        if (err instanceof JmapError && err.type === 'cannotCalculateChanges') {
          this.emails.clear()
          this.threads.clear()
          this.#emailState = null
          return this.#reload(true)
        }
        throw err
      }
      for (const id of res.destroyed) this.emails.delete(id)
      for (const id of [...res.updated, ...res.created]) changedIds.add(id)
      since = res.newState
      if (!res.hasMoreChanges) break
    }
    this.#emailState = since
    const cached = [...changedIds].filter((id) => this.emails.has(id))
    if (cached.length) {
      const b = this.client.batch()
      const e = b.call<GetResponse<Email>>('Email/get', { ids: cached, properties: this.#listProperties() })
      const t = b.call<GetResponse<Thread>>('Thread/get', { '#ids': e.ref('/list/*/threadId') })
      await b.send()
      this.#cache(await e.result, (await t.result).list)
    }
    this.store.set((s) => ({ version: s.version + 1 }))
  }

  async #listChanges(): Promise<void> {
    const list = this.state.list
    if (list.queryState === null) return this.#reload()
    let res: QueryChangesResponse
    try {
      res = await this.client.call<QueryChangesResponse>('Email/queryChanges', {
        filter: list.filter,
        ...this.#order(),
        sinceQueryState: list.queryState,
        calculateTotal: true,
      })
    } catch (err) {
      if (err instanceof JmapError && (err.type === 'cannotCalculateChanges' || err.type === 'unknownMethod'))
        return this.#reload(true)
      throw err
    }
    if (list.key !== this.state.list.key) return
    const next = applyQueryChanges(list.ids, res)
    if (next === undefined) return this.#reload(true)
    const missing = res.added.map((a) => a.id).filter((id) => !this.emails.has(id))
    if (missing.length) await this.#fetchRows(missing)
    const kept = new Set(next)
    this.store.set((s) => ({
      list: { ...s.list, ids: next, total: next.length, queryState: res.newQueryState },
      selected: new Set([...s.selected].filter((x) => kept.has(x))),
      rangeBase: new Set([...s.rangeBase].filter((x) => kept.has(x))),
      version: s.version + 1,
    }))
    this.#repage()
  }

  async #fetchRows(reps: readonly Id[]): Promise<void> {
    const b = this.client.batch()
    const r = b.call<GetResponse<Email>>('Email/get', { ids: reps, properties: ['threadId'] })
    const t = b.call<GetResponse<Thread>>('Thread/get', { '#ids': r.ref('/list/*/threadId') })
    const e = b.call<GetResponse<Email>>('Email/get', {
      '#ids': t.ref('/list/*/emailIds'),
      properties: this.#listProperties(),
    })
    await b.send()
    this.#cache(await e.result, (await t.result).list)
  }

  /**
   * Reloads the list from the top, keeping the cursor and the open thread. The old rows stay until the first page
   * arrives, so the list does not flash and keys pressed meanwhile still find their rows.
   */
  async #reload(pruneSelection = false): Promise<void> {
    this.#pages.clear()
    this.#pages.add(0)
    await this.#loadPage(0, this.state.list.key, true)
    if (!pruneSelection) return
    const kept = new Set(this.state.list.ids)
    this.store.set((s) => ({
      selected: new Set([...s.selected].filter((x) => kept.has(x))),
      rangeBase: new Set([...s.rangeBase].filter((x) => kept.has(x))),
    }))
  }

  // Toasts

  notify(message: string, error = false, undo?: () => Promise<void>): void {
    this.#toastSeq += 1
    this.store.set({ toast: { id: this.#toastSeq, message, ...(error ? { error } : {}), ...(undo ? { undo } : {}) } })
  }

  dismissToast(id: number): void {
    if (this.state.toast?.id === id) this.store.set({ toast: null })
  }
}

function withoutRows(list: ListState, removed: ReadonlySet<Id>): ListState {
  let gone = 0
  const ids = list.ids.filter((x) => {
    const keep = x === undefined || !removed.has(x)
    if (!keep) gone++
    return keep
  })
  return { ...list, ids, total: list.total - gone }
}

/** An error whose message the model wrote in the app language: `errorText` shows it as it is. */
class Written extends JmapError {}

/** The sentence for each JMAP error `type` the webmail shows. Any other type shows the server's English text. */
const ERROR_SENTENCES = {
  network: 'error.network',
  unauthenticated: 'error.unauthenticated',
  forbidden: 'error.forbidden',
  overQuota: 'error.overQuota',
  tooLarge: 'error.tooLarge',
  rateLimit: 'error.rateLimit',
  notFound: 'error.notFound',
  serverUnavailable: 'error.serverUnavailable',
  accountReadOnly: 'error.accountReadOnly',
  cannotUnsend: 'error.cannotUnsend',
  mailboxHasEmail: 'error.folderNotEmpty',
} as const

const sentenceFor = (type: string): (typeof ERROR_SENTENCES)[keyof typeof ERROR_SENTENCES] | undefined =>
  (ERROR_SENTENCES as Readonly<Record<string, (typeof ERROR_SENTENCES)[keyof typeof ERROR_SENTENCES]>>)[type]

/**
 * What a failure says to the person: the sentence of a JMAP error `type` in the app language. An error without one
 * shows its English text, in parentheses after a French sentence in French.
 */
export function errorText(err: unknown): string {
  if (err instanceof Written || err instanceof WrittenError) return err.message
  const sentence = err instanceof JmapError && !(err instanceof DescribedError) ? sentenceFor(err.type) : undefined
  if (sentence !== undefined) return mailModel.t(sentence)
  return mailModel.t('error.unmapped', { detail: err instanceof Error ? err.message : String(err) })
}

/** Applies a JMAP patch object (RFC 8620 §5.3) to the keyword and mailbox maps of a cached email. */
export function applyPatch(e: Email, patch: Patch): Email {
  let keywords = e.keywords
  let mailboxIds = e.mailboxIds
  let snoozed = e.snoozed
  for (const [path, value] of Object.entries(patch)) {
    if (path === 'snoozed') {
      const asked = value as { until: string; moveToMailboxId?: Id } | null
      snoozed = asked === null ? null : { until: asked.until, moveToMailboxId: asked.moveToMailboxId ?? null }
    } else if (path === 'keywords') keywords = value as Email['keywords']
    else if (path === 'mailboxIds') mailboxIds = value as Email['mailboxIds']
    else if (path.startsWith('keywords/')) keywords = setKey(keywords, path.slice(9), value)
    else if (path.startsWith('mailboxIds/')) mailboxIds = setKey(mailboxIds, path.slice(11), value)
  }
  return { ...e, keywords, mailboxIds, ...(snoozed === undefined ? {} : { snoozed }) }
}

function setKey(map: Readonly<Record<string, true>>, key: string, value: unknown): Readonly<Record<string, true>> {
  const { [key]: _, ...rest } = map
  return value === true ? { ...rest, [key]: true } : rest
}

/** The patch that undoes `patch` on `e`. */
export function inversePatch(e: Email, patch: Patch): Patch {
  const inv: Patch = {}
  for (const path of Object.keys(patch)) {
    if (path === 'mailboxIds' || path.startsWith('mailboxIds/')) inv.mailboxIds = e.mailboxIds
    else if (path === 'snoozed')
      inv.snoozed = e.snoozed ? { until: e.snoozed.until, moveToMailboxId: e.snoozed.moveToMailboxId } : null
    else if (path === 'keywords') inv.keywords = e.keywords
    else if (path.startsWith('keywords/')) inv[path] = e.keywords[path.slice(9)] === true ? true : null
  }
  return inv
}

/**
 * Applies /queryChanges to a partly loaded list (RFC 8620 §5.6). Returns `undefined` when the result cannot be
 * trusted (an unknown id was removed from an unloaded slot), so the caller reloads.
 */
export function applyQueryChanges(
  ids: readonly (Id | undefined)[],
  res: QueryChangesResponse,
): (Id | undefined)[] | undefined {
  const removed = new Set(res.removed)
  const next = ids.filter((id) => id === undefined || !removed.has(id))
  for (const a of [...res.added].sort((x, y) => x.index - y.index)) {
    if (a.index > next.length) return undefined
    next.splice(a.index, 0, a.id)
  }
  if (res.total !== undefined && next.length !== res.total) return undefined
  return next
}

/** The server's `maxDelayedSend` in seconds (RFC 8621 §7); 0 when it cannot hold mail. */
export function maxDelayedSend(model: MailModel): number {
  const client = model.client
  if (!client.hasCapability(CAPABILITY.submission)) return 0
  const caps = client.session.accounts[client.accountId]?.accountCapabilities[CAPABILITY.submission] as
    | { maxDelayedSend?: number }
    | undefined
  return caps?.maxDelayedSend ?? 0
}
