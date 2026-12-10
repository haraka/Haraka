import { type AddressBook, type Card, type CardForm, cardProps, senderForm, sortKey, VIP } from '../card.ts'
import { diff } from '../cal/event-form.ts'
import { type JmapClient, JmapError } from '../jmap/client.ts'
import {
  CAPABILITY,
  type GetResponse,
  type Id,
  type QueryResponse,
  type SetResponse,
  type StateChange,
} from '../jmap/types.ts'
import { Store } from './store.ts'

export interface ContactsState {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly books: readonly AddressBook[]
  /** The address book shown; null = every book. */
  readonly bookId: Id | null
  readonly search: string
  /** Only the VIPs (the `VIP` keyword; contact queries cannot filter on keywords, RFC 9610 §3.3). */
  readonly vip: boolean
  /** The cards of the list, sorted by name. */
  readonly cards: readonly Card[]
}

/** What the list shows of each card. */
export const LIST_PROPERTIES = ['addressBookIds', 'name', 'emails', 'organizations', 'media', 'kind', 'keywords']

function setError(res: SetResponse<unknown>): JmapError | null {
  const err = [
    ...Object.values(res.notCreated ?? {}),
    ...Object.values(res.notUpdated ?? {}),
    ...Object.values(res.notDestroyed ?? {}),
  ][0]
  if (err === undefined) return null
  const props = err.properties?.length ? ` (${err.properties.join(', ')})` : ''
  return new JmapError(err.type, `${err.description ?? err.type}${props}`)
}

/**
 * "All contacts": the user's own books. The read-only ones (the company directory) are browsed on their own;
 * where every book is read-only (another's account) all of them.
 */
function allBooks(books: readonly AddressBook[]): Record<string, unknown>[] {
  const own = books.filter((b) => b.myRights?.mayWrite !== false)
  if (own.length === 0 || own.length === books.length) return []
  return [{ operator: 'OR', conditions: own.map((b) => ({ inAddressBook: b.id })) }]
}

/**
 * The contacts view model over JMAP Contacts (RFC 9610): address books, the card list (ContactCard/query, so the
 * server searches), and card changes. One card is in one address book.
 */
export class ContactsModel {
  readonly store: Store<ContactsState>
  readonly client: JmapClient
  #seq = 0

  constructor(client: JmapClient) {
    this.client = client
    this.store = new Store<ContactsState>({
      status: 'idle',
      books: [],
      bookId: null,
      search: '',
      vip: false,
      cards: [],
    })
  }

  get state(): ContactsState {
    return this.store.get()
  }

  get available(): boolean {
    return this.client.hasCapability(CAPABILITY.contacts)
  }

  defaultBook(): AddressBook | undefined {
    return this.state.books.find((b) => b.isDefault) ?? this.state.books[0]
  }

  async start(): Promise<void> {
    if (this.state.status !== 'idle') return
    this.store.set({ status: 'loading' })
    try {
      await this.loadBooks()
      await this.load()
      this.store.set({ status: 'ready' })
    } catch (err) {
      this.store.set({ status: 'error' })
      throw err
    }
  }

  async loadBooks(): Promise<void> {
    const res = await this.client.call<GetResponse<AddressBook>>('AddressBook/get', { ids: null })
    this.store.set({
      books: res.list.toSorted(
        (a, b) =>
          Number(b.isDefault) - Number(a.isDefault) || a.sortOrder - b.sortOrder || a.name.localeCompare(b.name),
      ),
    })
  }

  /** Reloads the list for the current book and search; an older load finishing late is dropped. */
  async load(): Promise<void> {
    const seq = ++this.#seq
    const { bookId, search, books } = this.state
    const conditions = [
      ...(bookId === null ? allBooks(books) : [{ inAddressBook: bookId }]),
      ...(search.trim() ? [{ text: search.trim() }] : []),
    ]
    const filter = conditions.length > 1 ? { operator: 'AND', conditions } : (conditions[0] ?? null)
    const b = this.client.batch()
    const q = b.call<QueryResponse>('ContactCard/query', { filter })
    const g = b.call<GetResponse<Card>>('ContactCard/get', { '#ids': q.ref('/ids'), properties: LIST_PROPERTIES })
    await b.send()
    const cards = (await g.result).list
      .filter((c) => !this.state.vip || c.keywords?.[VIP] === true)
      .toSorted((x, y) => sortKey(x).localeCompare(sortKey(y)))
    if (seq === this.#seq) this.store.set({ cards })
  }

  async show(view: { bookId?: Id | null; search?: string; vip?: boolean }): Promise<void> {
    this.store.set(view)
    await this.load()
  }

  async card(id: Id): Promise<Card> {
    const res = await this.client.call<GetResponse<Card>>('ContactCard/get', { ids: [id] })
    const c = res.list[0]
    if (c === undefined) throw new JmapError('notFound', 'The contact no longer exists')
    return c
  }

  async #set(args: Record<string, unknown>): Promise<SetResponse<{ id: Id }>> {
    try {
      const res = await this.client.call<SetResponse<{ id: Id }>>('ContactCard/set', args)
      const err = setError(res)
      if (err !== null) throw err
      return res
    } finally {
      await this.load().catch(() => {})
    }
  }

  /** Creates a card; returns its id. */
  async create(form: CardForm): Promise<Id> {
    const props = Object.fromEntries(Object.entries(cardProps(form)).filter(([, v]) => v !== null))
    const res = await this.#set({ create: { c: { '@type': 'Card', version: '2.0', kind: 'individual', ...props } } })
    return String(res.created?.c?.id)
  }

  /** Saves the editor's changes to a card (only what changed). */
  async save(id: Id, form: CardForm): Promise<void> {
    const before = await this.card(id)
    const patch = diff(before, cardProps(form, before))
    if (Object.keys(patch).length) await this.#set({ update: { [id]: patch } })
  }

  async remove(id: Id): Promise<void> {
    this.store.set((s) => ({ cards: s.cards.filter((c) => c.id !== id) }))
    await this.#set({ destroy: [id] })
  }

  /** Uploads a photo (RFC 8620 §6.1); the card refers to the blob and the server adds the bytes for CardDAV. */
  async uploadPhoto(file: Blob): Promise<{ blobId: Id; type: string }> {
    if (!file.type.startsWith('image/')) throw new JmapError('invalidProperties', 'A photo must be an image')
    const up = await this.client.upload(file)
    return { blobId: up.blobId, type: up.type || file.type }
  }

  /** VIP is the JSContact keyword `VIP` (RFC 9553 §2.8.3; CATEGORIES:VIP for CardDAV clients). */
  async setVip(id: Id, on: boolean): Promise<void> {
    const before = await this.card(id)
    const keywords: Record<string, true> = { ...before.keywords }
    if (on) keywords[VIP] = true
    else delete keywords[VIP]
    await this.#set({ update: { [id]: { keywords: Object.keys(keywords).length ? keywords : null } } })
  }

  /** The addresses of the VIP contacts in every address book, lower case. */
  async vipAddresses(): Promise<string[]> {
    const res = await this.client.call<GetResponse<Card>>('ContactCard/get', {
      ids: null,
      properties: ['emails', 'keywords'],
    })
    return res.list
      .filter((c) => c.keywords?.[VIP] === true)
      .flatMap((c) => Object.values(c.emails ?? {}).map((e) => e.address.toLowerCase()))
  }

  /** The card with this address, if any. */
  async findEmail(email: string): Promise<Id | null> {
    const q = await this.client.call<QueryResponse>('ContactCard/query', { filter: { email }, limit: 1 })
    return q.ids[0] ?? null
  }

  /** "Add to contacts" for a message's sender: an existing card with the address, or a new one in the default book. */
  async addSender(sender: {
    readonly name: string | null
    readonly email: string
  }): Promise<{ id: Id; created: boolean }> {
    if (this.state.books.length === 0) await this.loadBooks()
    const existing = await this.findEmail(sender.email)
    if (existing !== null) return { id: existing, created: false }
    const id = await this.create(senderForm(this.defaultBook()?.id ?? '', sender))
    return { id, created: true }
  }

  // Address books

  async #setBooks(args: Record<string, unknown>): Promise<SetResponse<{ id: Id }>> {
    try {
      const res = await this.client.call<SetResponse<{ id: Id }>>('AddressBook/set', args)
      const err = setError(res)
      if (err !== null) throw err
      return res
    } finally {
      await this.loadBooks().catch(() => {})
    }
  }

  async createBook(name: string): Promise<Id> {
    const res = await this.#setBooks({ create: { b: { name } } })
    return String(res.created?.b?.id)
  }

  async renameBook(id: Id, name: string): Promise<void> {
    await this.#setBooks({ update: { [id]: { name } } })
  }

  /** Deletes an address book with its cards; the default book cannot go. */
  async destroyBook(id: Id): Promise<void> {
    await this.#setBooks({ destroy: [id], onDestroyRemoveContents: true })
    if (this.state.bookId === id) this.store.set({ bookId: null })
    await this.load()
  }

  // Push

  async applyChange(change: StateChange): Promise<void> {
    const types = change.changed[this.client.accountId] ?? {}
    if ('AddressBook' in types) await this.resync()
    else if ('ContactCard' in types && this.state.status === 'ready') await this.load()
  }

  /** Reloads the books and the list (after a push, or a reconnect). */
  async resync(): Promise<void> {
    if (this.state.status !== 'ready') return
    await this.loadBooks()
    await this.load()
  }
}
