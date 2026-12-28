import { collator, currentLocale } from 'haraka/i18n'
import type { AddressBook } from '../card.ts'
import type { Calendar } from '../cal/types.ts'
import { type JmapClient, JmapError, setResponseError } from '../jmap/client.ts'
import { shareRoots } from '../files.ts'
import {
  CAPABILITY,
  type FileNode,
  type GetResponse,
  type Id,
  type Mailbox,
  type QueryResponse,
  type SetResponse,
  type StateChange,
} from '../jmap/types.ts'
import type { JmapRightsObject, Principal, SendRight, ShareKind, ShareNotification } from '../sharing.ts'
import { sharingText } from '../sharing.i18n.ts'
import { Store } from './store.ts'

/** Another person's or a shared account the user can see something in (RFC 9670 §1.4). */
export interface SharedAccount {
  readonly accountId: Id
  /** The owner's address (the session's account name). */
  readonly name: string
  readonly owner: Principal | null
  /** Listed in the session: at least one object is subscribed. */
  readonly inSession: boolean
  readonly mailboxes: readonly Mailbox[]
  readonly calendars: readonly Calendar[]
  readonly addressBooks: readonly AddressBook[]
  /** The folders of their files that were shared with the user (the roots of what the user can see). */
  readonly files: readonly FileNode[]
}

/** One account share of the user's own account (`Delegation/get`): rights per kind as RFC 4314 letters. */
export interface Delegation {
  readonly id: Id
  readonly principalId: Id
  readonly rights: { readonly [K in ShareKind]?: string }
  readonly send: SendRight | null
}

/** The Share dialog searches from this many typed letters: the server answers with every person of the tenant, not only those the user may see. */
export const MIN_SEARCH_LETTERS = 2

export const searchable = (text: string): boolean => text.trim().length >= MIN_SEARCH_LETTERS

/** A delegation with no rights and no send right grants nothing, and the server holds none. */
export const emptyGrant = (rights: Delegation['rights'], send: SendRight | null): boolean =>
  Object.values(rights).every((r) => !r) && send === null

export interface SharingState {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly accounts: readonly SharedAccount[]
  readonly notifications: readonly ShareNotification[]
}

const TYPE: Readonly<Record<ShareKind, string>> = {
  mailbox: 'Mailbox',
  calendar: 'Calendar',
  addressbook: 'AddressBook',
  files: 'FileNode',
}

const MAILBOX_PROPERTIES = [
  'name',
  'parentId',
  'role',
  'sortOrder',
  'totalEmails',
  'unreadEmails',
  'totalThreads',
  'unreadThreads',
  'myRights',
  'isSubscribed',
]

/**
 * Sharing in the webmail (RFC 9670, jmap-mail-sharing, Haraka's Delegation): the accounts shared with the user and
 * their mailboxes, calendars and address books (subscribed or not), subscribing, share notifications, the Share
 * dialog's principals and `shareWith`, and the user's own delegations.
 */
export class SharingModel {
  readonly store: Store<SharingState>
  readonly client: JmapClient
  #seq = 0

  constructor(client: JmapClient) {
    this.client = client
    this.store = new Store<SharingState>({ status: 'idle', accounts: [], notifications: [] })
  }

  get state(): SharingState {
    return this.store.get()
  }

  /** The server offers RFC 9670 principals (and so sharing). */
  get available(): boolean {
    return this.client.hasCapability(CAPABILITY.principals)
  }

  get mayDelegate(): boolean {
    return this.client.hasCapability(CAPABILITY.delegation)
  }

  account(accountId: Id): SharedAccount | undefined {
    return this.state.accounts.find((a) => a.accountId === accountId)
  }

  /** Reloads the session (it changes with access), the accessible accounts and the notifications. */
  async load(): Promise<void> {
    const session = await this.client.connect()
    if (!this.available) return
    const seq = ++this.#seq
    if (this.state.status === 'idle') this.store.set({ status: 'loading' })
    try {
      const own = this.client.ownAccountId
      const [principals, notifications] = await Promise.all([
        this.client.call<GetResponse<Principal>>('Principal/get', { accountId: own, ids: null }),
        this.loadNotifications(),
      ])
      const owners = new Map<Id, Principal>()
      for (const p of principals.list) for (const id of Object.keys(p.accounts ?? {})) if (id !== own) owners.set(id, p)
      const ids = new Set([...Object.keys(session.accounts).filter((id) => id !== own), ...owners.keys()])
      const accounts = await Promise.all(
        [...ids].map((id) =>
          this.#loadAccount(
            id,
            session.accounts[id]?.name ?? owners.get(id)?.email ?? id,
            owners.get(id) ?? null,
            id in session.accounts,
          ),
        ),
      )
      if (seq !== this.#seq) return
      this.store.set({
        status: 'ready',
        accounts: accounts.sort((a, b) => collator(currentLocale()).compare(ownerLabel(a), ownerLabel(b))),
        notifications,
      })
    } catch (err) {
      if (seq === this.#seq) this.store.set({ status: 'error' })
      throw err
    }
  }

  /** `files`: the folders already known, when no change to files is the reason for loading again. */
  async #loadAccount(
    accountId: Id,
    name: string,
    owner: Principal | null,
    inSession: boolean,
    files?: readonly FileNode[],
  ): Promise<SharedAccount> {
    // an account answers for the kinds it shares; the others are accountNotSupportedByMethod (RFC 8620 §3.6.2)
    const list = <T>(method: string, args: Record<string, unknown> = {}) =>
      this.client
        .call<GetResponse<T>>(method, { accountId, ids: null, ...args })
        .then((r) => r.list)
        .catch(() => [] as T[])
    const [mailboxes, calendars, addressBooks] = await Promise.all([
      list<Mailbox>('Mailbox/get', { properties: MAILBOX_PROPERTIES }),
      this.client.hasCapability(CAPABILITY.calendars) ? list<Calendar>('Calendar/get') : [],
      this.client.hasCapability(CAPABILITY.contacts) ? list<AddressBook>('AddressBook/get') : [],
    ])
    // after the lists, not beside them: a request of its own more would count against the user's concurrent requests
    const folders = files ?? (this.#mayHaveFiles(accountId) ? await this.#folders(accountId) : [])
    const names = collator(currentLocale())
    const byName = <T extends { name: string }>(xs: readonly T[]) =>
      xs.toSorted((a, b) => names.compare(a.name, b.name))
    return {
      accountId,
      name,
      owner,
      inSession,
      mailboxes: mailboxes.toSorted((a, b) => a.sortOrder - b.sortOrder || names.compare(a.name, b.name)),
      calendars: byName(calendars),
      addressBooks: byName(addressBooks),
      files: files ?? shareRoots(folders),
    }
  }

  /** The server has files and, when it lists the account in the session, the account has them too. */
  #mayHaveFiles(accountId: Id): boolean {
    if (!this.client.hasCapability(CAPABILITY.filenode)) return false
    const caps = this.client.session.accounts[accountId]?.accountCapabilities
    return caps === undefined || CAPABILITY.filenode in caps
  }

  /** Every Directory the user can discover in the account (an account without files answers with an error). */
  async #folders(accountId: Id): Promise<FileNode[]> {
    const b = this.client.batch()
    const q = b.call<QueryResponse>('FileNode/query', { accountId, filter: { nodeType: 'Directory' }, limit: 200 })
    const g = b.call<GetResponse<FileNode>>('FileNode/get', {
      accountId,
      '#ids': q.ref('/ids'),
      properties: ['name', 'parentId', 'role', 'myRights', 'isSubscribed'],
    })
    try {
      await b.send()
      return [...(await g.result).list]
    } catch {
      return []
    }
  }

  /** Shows or hides a shared folder, calendar or address book (each user's own subscription, RFC 8621 §2). */
  async setSubscribed(kind: ShareKind, accountId: Id, id: Id, on: boolean): Promise<void> {
    const res = await this.client.call<SetResponse<unknown>>(`${TYPE[kind]}/set`, {
      accountId,
      update: { [id]: { isSubscribed: on } },
    })
    const err = setResponseError(res)
    if (err) throw err
    await this.load()
  }

  async loadNotifications(): Promise<ShareNotification[]> {
    const accountId = this.client.ownAccountId
    const q = await this.client.call<QueryResponse>('ShareNotification/query', {
      accountId,
      sort: [{ property: 'created', isAscending: false }],
    })
    if (q.ids.length === 0) return []
    const got = await this.client.call<GetResponse<ShareNotification>>('ShareNotification/get', {
      accountId,
      ids: q.ids,
    })
    const byId = new Map(got.list.map((n) => [n.id, n]))
    return q.ids.flatMap((id) => byId.get(id) ?? [])
  }

  async dismiss(ids: readonly Id[]): Promise<void> {
    await this.client.call('ShareNotification/set', { accountId: this.client.ownAccountId, destroy: ids })
    this.store.set((s) => ({ notifications: s.notifications.filter((n) => !ids.includes(n.id)) }))
  }

  /** People and groups to share with, matching `text` (RFC 9670 §2.4 Principal/query); never the user itself. */
  async findPrincipals(text: string, limit = 20): Promise<Principal[]> {
    const accountId = this.client.ownAccountId
    const b = this.client.batch()
    const q = b.call<QueryResponse>('Principal/query', {
      accountId,
      filter: text.trim() === '' ? null : { text: text.trim() },
      sort: [{ property: 'name' }],
      limit,
    })
    const got = b.call<GetResponse<Principal & { capabilities?: Record<string, { mayShareWith?: boolean }> }>>(
      'Principal/get',
      { accountId, '#ids': q.ref('/ids'), properties: ['type', 'name', 'email', 'capabilities'] },
    )
    await b.send()
    const me = this.currentUserPrincipalId
    // `mayShareWith` false: not a target for this user (everyone, unless store.ini allows it)
    return (await got.result).list
      .filter(
        (p) =>
          p.id !== me &&
          (p.type === 'individual' || p.type === 'group') &&
          p.capabilities?.[CAPABILITY.mailShare]?.mayShareWith !== false,
      )
      .map(({ capabilities: _, ...p }) => p)
  }

  async principals(ids: readonly Id[]): Promise<readonly Principal[]> {
    if (ids.length === 0) return []
    const res = await this.client.call<GetResponse<Principal>>('Principal/get', {
      accountId: this.client.ownAccountId,
      ids,
      properties: ['type', 'name', 'email'],
    })
    return res.list
  }

  get currentUserPrincipalId(): Id | null {
    const own = this.client.session.accounts[this.client.ownAccountId]
    const cap = own?.accountCapabilities[CAPABILITY.principals] as { currentUserPrincipalId?: Id | null } | undefined
    return cap?.currentUserPrincipalId ?? null
  }

  /** A folder's, calendar's or address book's `shareWith`: null when the user may not see it, `{}` when nobody has access. */
  async shareWith(kind: ShareKind, accountId: Id, id: Id): Promise<Readonly<Record<Id, JmapRightsObject>> | null> {
    const res = await this.client.call<GetResponse<{ id: Id; shareWith: Record<Id, JmapRightsObject> | null }>>(
      `${TYPE[kind]}/get`,
      { accountId, ids: [id], properties: ['shareWith'] },
    )
    const obj = res.list[0]
    if (obj === undefined) throw new JmapError('notFound', sharingText.t('error.gone'))
    return obj.shareWith
  }

  /** Gives `principalId` the rights (JMAP object), or removes its access (`null`). */
  async share(kind: ShareKind, accountId: Id, id: Id, principalId: Id, rights: JmapRightsObject | null): Promise<void> {
    const res = await this.client.call<SetResponse<unknown>>(`${TYPE[kind]}/set`, {
      accountId,
      update: { [id]: { [`shareWith/${principalId}`]: rights } },
    })
    const err = setResponseError(res)
    if (err) throw err
  }

  async delegations(): Promise<readonly Delegation[]> {
    const res = await this.client.call<GetResponse<Delegation>>('Delegation/get', {
      accountId: this.client.ownAccountId,
      ids: null,
    })
    return res.list
  }

  /** Creates or replaces the account share of `principalId`; no rights and no send right removes it. */
  async setDelegation(principalId: Id, rights: Delegation['rights'], send: SendRight | null): Promise<void> {
    const existing = (await this.delegations()).find((d) => d.principalId === principalId)
    const empty = emptyGrant(rights, send)
    const accountId = this.client.ownAccountId
    const args =
      existing === undefined
        ? empty
          ? null
          : { create: { d: { principalId, rights, send } } }
        : empty
          ? { destroy: [existing.id] }
          : { update: { [existing.id]: { rights, send } } }
    if (args === null) return
    const err = setResponseError(await this.client.call<SetResponse<unknown>>('Delegation/set', { accountId, ...args }))
    if (err) throw err
  }

  /** Push: a shared account's objects or the user's notifications changed. */
  async applyChange(change: StateChange): Promise<void> {
    const own = this.client.ownAccountId
    if (change.changed[own]?.ShareNotification !== undefined) return this.load()
    // new mail and flags in a shared account change only its lists: refetching the directory per push does not scale
    const changed = this.state.accounts.filter((a) => a.accountId !== own && a.accountId in change.changed)
    if (changed.length === 0) return
    const fresh = new Map(
      (
        await Promise.all(
          changed.map((a) =>
            this.#loadAccount(
              a.accountId,
              a.name,
              a.owner,
              a.inSession,
              'FileNode' in (change.changed[a.accountId] ?? {}) ? undefined : a.files,
            ),
          ),
        )
      ).map((a) => [a.accountId, a]),
    )
    this.store.set((s) => ({ accounts: s.accounts.map((a) => fresh.get(a.accountId) ?? a) }))
  }
}

/** How an account reads in the sidebar: the owner's name, else the account's address. */
export function ownerLabel(a: Pick<SharedAccount, 'owner' | 'name'>): string {
  return a.owner?.name || a.name
}
