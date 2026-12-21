import { randomBytes } from 'node:crypto'
import type { AccountId, Cancellable, MessageId, SessionId } from 'haraka/core'
import type { BlobWriter } from 'haraka/core/blob'
import type { GroupwareStore } from '#groupware'
import { FilesError } from '#files'
import type { AccessibleAccount, AccountStore, Actor, ChangeOrigin, FilesView } from '#store'
import { MethodError } from './errors.ts'
import type { JmapPrincipal } from './protocol.ts'
import { AccountView } from './view.ts'

/** RFC 5464 server annotations hold the JMAP objects that have no IMAP form; entry names are lower-cased. */
export const METADATA_ROOT = '/private/vendor/haraka/jmap'

/** Destroyed objects stay as tombstones this long so /changes can report them. */
const TOMBSTONE_MS = 30 * 86_400_000

/** Ids for metadata-backed objects: lower case, since metadata names are case-insensitive. */
export const newObjectId = (prefix: string) => `${prefix}${randomBytes(10).toString('hex')}`

/**
 * A JMAP object kept in account metadata. `createdAt`/`updatedAt` are stamps: one more than the account modseq read
 * before the write, so never above the commit's own modseq. Writes in one process are serialised per account, so
 * stamps grow strictly; the type's state is the highest stamp.
 */
export interface StoredObject {
  readonly id: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly destroyed?: true
  /** Wall clock of the last write, for tombstone expiry. */
  readonly at: number
  readonly [property: string]: unknown
}

export interface ObjectChanges {
  readonly oldState: string
  readonly newState: string
  readonly hasMoreChanges: boolean
  readonly created: string[]
  readonly updated: string[]
  readonly destroyed: string[]
}

/** Who opened an account and how: the session user, its sharing actor and what it may reach there. */
export interface AccountAccess {
  /** The session user; the account's `owner` when it is the user's own account. */
  readonly principal: JmapPrincipal
  readonly actor: Actor
  /** The account as `SharingService.accounts` lists it for the actor. */
  readonly listed: AccessibleAccount
  /** The actor's `GroupwareView` of the account (rejects when the actor knows no calendar or address book there). */
  readonly groupware: (signal?: Cancellable) => Promise<GroupwareStore>
  /** The actor's `FilesView` of the account (rejects when the actor knows no files there); absent without a files service. */
  readonly files?: (signal?: Cancellable) => Promise<FilesView>
  /** The user subscribed to or unsubscribed from something here: its session's account list may change. */
  readonly subscriptionsChanged: () => void
}

/**
 * One JMAP account as one user sees it: the store account (a sharing `MailView` for the server's accounts), its view,
 * and the objects kept in its metadata. The server opens one per (user, account); another user's account is opened
 * through the same views as the user's own.
 */
export class JmapAccount {
  readonly id: AccountId
  #store: AccountStore | null
  #view: AccountView | null = null
  /** The account's owner. */
  readonly owner: JmapPrincipal
  readonly access: AccountAccess | null
  lastUsed: number
  /** hasAttachment per email, filled the first time a query filters on it; emails never change content. */
  readonly attachments = new Map<MessageId, boolean>()
  /** Uploaded blobs this account may reference (RFC 8620 §6.1); dropped after `UPLOAD_TTL_MS`. */
  readonly uploads = new Map<
    string,
    { readonly size: number; readonly type: string; readonly expires: number; used?: true }
  >()
  #files: Promise<FilesView> | null = null
  #writing: Promise<unknown> = Promise.resolve()
  /** Type states as of `view.metadataAt`, so a push beacon about mail does not re-read the metadata objects. */
  #states = new Map<string, string>()
  #statesAt: bigint = -1n
  /** The server's clock (injectable in tests). */
  readonly now: () => number

  /** `store` null: the user reaches no mail in this account (a calendar share, a send right). */
  constructor(
    store: AccountStore | null,
    owner: JmapPrincipal,
    now: () => number = Date.now,
    access: AccountAccess | null = null,
    id: AccountId = store?.account ?? owner.accountId,
  ) {
    this.id = id
    this.#store = store
    this.owner = owner
    this.access = access
    this.now = now
    this.lastUsed = now()
  }

  /** The session user's own account (always, without sharing). */
  get isOwn(): boolean {
    return this.access === null || this.access.principal.accountId === this.id
  }

  get hasMail(): boolean {
    return this.#store !== null
  }

  /** The mail store; RFC 8620 §3.6.2 `accountNotSupportedByMethod` when the user reaches no mail here. */
  get store(): AccountStore {
    if (!this.#store) throw new MethodError('accountNotSupportedByMethod', `no mail in account ${this.id}`)
    return this.#store
  }

  /** The account's files as the user sees them; `accountNotSupportedByMethod` when the user reaches none here. */
  async files(signal?: Cancellable): Promise<FilesView> {
    const open = this.access?.files
    if (!open) throw new MethodError('accountNotSupportedByMethod', `no files in account ${this.id}`)
    const opened = this.#files ?? open(signal)
    this.#files = opened
    // a failed open is retried by the next request
    opened.catch(() => {
      if (this.#files === opened) this.#files = null
    })
    try {
      return await opened
    } catch (err) {
      if (err instanceof FilesError && err.code === 'FILES_NO_NODE')
        throw new MethodError('accountNotSupportedByMethod', `no files in account ${this.id}`)
      throw err
    }
  }

  /** Null when the user reaches no files in this account. */
  async filesOrNull(signal?: Cancellable): Promise<FilesView | null> {
    try {
      return await this.files(signal)
    } catch (err) {
      if (err instanceof MethodError && err.type === 'accountNotSupportedByMethod') return null
      throw err
    }
  }

  /** A writer for upload bytes: the mail store's, or the files view's in an account without mail. */
  async blobWriter(signal?: Cancellable): Promise<BlobWriter> {
    return this.hasMail ? this.store.blobWriter(signal) : (await this.files(signal)).blobWriter(signal)
  }

  /** Octets of unexpired uploads no node references yet (`max_pending_upload`). */
  pendingUploadBytes(): number {
    const now = this.now()
    let total = 0
    for (const [id, u] of this.uploads) {
      if (u.expires < now) this.uploads.delete(id)
      else if (!u.used) total += u.size
    }
    return total
  }

  /** Calls `changed` after each commit of the account's files; returns the unsubscribe function. */
  watchFiles(changed: () => void, onError: (err: Error) => void): () => void {
    let stop: (() => void) | null = null
    let stopped = false
    this.filesOrNull().then((view) => {
      if (view && !stopped) stop = view.watch(() => changed())
    }, onError)
    return () => {
      stopped = true
      stop?.()
    }
  }

  /** A mailbox of the account was shared with the user after it opened: the account has mail from now on. */
  attachMail(store: AccountStore): void {
    this.#store = store
    this.#view = null
  }

  get view(): AccountView {
    this.#view ??= new AccountView(this.store)
    return this.#view
  }

  origin(session: SessionId | null): ChangeOrigin {
    return { protocol: 'http', session }
  }

  typePrefix(type: string): string {
    return `${METADATA_ROOT}/${type.toLowerCase()}`
  }

  /** Every object of the type, tombstones included. */
  async objects(type: string, signal?: Cancellable): Promise<Map<string, StoredObject>> {
    const prefix = this.typePrefix(type)
    const out = new Map<string, StoredObject>()
    for (const e of await this.store.getMetadata(null, [prefix], { depth: 1 }, signal)) {
      if (e.name === prefix || e.value === null) continue
      const value = JSON.parse(Buffer.from(e.value).toString('utf8')) as StoredObject
      out.set(value.id, value)
    }
    return out
  }

  async live(type: string, signal?: Cancellable): Promise<Map<string, StoredObject>> {
    const all = await this.objects(type, signal)
    for (const [id, o] of all) if (o.destroyed) all.delete(id)
    return all
  }

  /** `JmapAccount.state` of the type, read again only after the view saw an account metadata change. */
  async typeState(type: string): Promise<string> {
    if (this.#statesAt !== this.view.metadataAt) {
      this.#states.clear()
      this.#statesAt = this.view.metadataAt
    }
    const known = this.#states.get(type)
    if (known !== undefined) return known
    const state = JmapAccount.state(await this.objects(type))
    if (this.#statesAt === this.view.metadataAt) this.#states.set(type, state)
    return state
  }

  static state(objects: ReadonlyMap<string, StoredObject>): string {
    return String(JmapAccount.stamp(objects))
  }

  static stamp(objects: ReadonlyMap<string, StoredObject>): number {
    let best = 0
    for (const o of objects.values()) best = Math.max(best, o.updatedAt)
    return best
  }

  /**
   * Read-modify-write of one type's objects, serialised per account. `change` gets the live objects and returns the
   * new value per id (`null` destroys). Returns the written objects.
   */
  updateObjects(
    type: string,
    change: (
      live: ReadonlyMap<string, StoredObject>,
    ) =>
      | Promise<ReadonlyMap<string, Record<string, unknown> | null>>
      | ReadonlyMap<string, Record<string, unknown> | null>,
    signal?: Cancellable,
  ): Promise<Map<string, StoredObject | null>> {
    const run = async () => {
      const all = await this.objects(type, signal)
      const live = new Map([...all].filter(([, o]) => !o.destroyed))
      const wanted = await change(live)
      const written = new Map<string, StoredObject | null>()
      if (!wanted.size) return written
      await this.view.sync(signal)
      const stamp = Number(this.view.modseq) + 1
      const at = this.now()
      const entries: { name: string; value: Uint8Array | null }[] = []
      const prefix = this.typePrefix(type)
      for (const [id, value] of wanted) {
        const before = all.get(id)
        const createdAt = before && !before.destroyed ? before.createdAt : stamp
        const obj: StoredObject =
          value === null
            ? { id, createdAt, updatedAt: stamp, destroyed: true, at }
            : { ...value, id, createdAt, updatedAt: stamp, at }
        written.set(id, value === null ? null : obj)
        entries.push({ name: `${prefix}/${id}`, value: new Uint8Array(Buffer.from(JSON.stringify(obj))) })
      }
      for (const [id, o] of all)
        if (o.destroyed && at - o.at > TOMBSTONE_MS && !wanted.has(id))
          entries.push({ name: `${prefix}/${id}`, value: null })
      await this.store.setMetadata(null, entries, signal)
      return written
    }
    const next = this.#writing.then(run, run)
    this.#writing = next.catch(() => {})
    return next
  }

  /** RFC 8620 §5.2 /changes over metadata-backed objects. */
  async objectChanges(type: string, since: number, max: number | null, signal?: Cancellable): Promise<ObjectChanges> {
    const all = await this.objects(type, signal)
    const changed = [...all.values()].filter((o) => o.updatedAt > since).toSorted((a, b) => a.updatedAt - b.updatedAt)
    let take = changed
    let hasMore = false
    if (max !== null && changed.length > max) {
      // whole stamps only
      const limit = (changed[max] as StoredObject).updatedAt
      take = changed.filter((o) => o.updatedAt < limit)
      if (!take.length) throw new MethodError('cannotCalculateChanges', 'one write changed more than maxChanges')
      hasMore = true
    }
    const out = { created: [] as string[], updated: [] as string[], destroyed: [] as string[] }
    for (const o of take) {
      const isNew = o.createdAt > since
      if (o.destroyed) {
        if (!isNew) out.destroyed.push(o.id)
      } else (isNew ? out.created : out.updated).push(o.id)
    }
    const newState = String(hasMore ? (take.at(-1) as StoredObject).updatedAt : Math.max(since, JmapAccount.stamp(all)))
    return { oldState: String(since), newState, hasMoreChanges: hasMore, ...out }
  }
}
