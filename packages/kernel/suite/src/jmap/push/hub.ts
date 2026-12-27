import type { AccountId, Logger } from 'haraka/core'
import type { JmapAccount } from '../account.ts'
import { groupwareOf } from '../calendars/gw.ts'
import { filesState, quotaState } from '../files/state.ts'
import type { JmapPrincipal } from '../protocol.ts'

/** Type name → state string, for one account. */
export type TypeState = Record<string, string>

/** RFC 8620 §7.1 StateChange `changed`: account id → changed types and their new states. */
export type Changed = Record<string, TypeState>

const OBJECT_TYPES = [
  'Identity',
  'EmailSubmission',
  'VacationResponse',
  'PushSubscription',
  'WebmailSettings',
  'BookingPage',
] as const

/** States the server adds to an account's push states (ShareNotification in the user's own account). */
export type ExtraStates = (account: JmapAccount) => Promise<TypeState>

/** Calls `changed` when something outside the mail store, groupware and files moves one of the account's states. */
export type ExtraWatch = (account: JmapAccount, changed: () => void) => () => void

/** Every pushable type's current state for the account as its user sees it (RFC 8620 §7.1). */
export async function accountStates(account: JmapAccount, extra?: ExtraStates): Promise<TypeState> {
  const out: TypeState = {}
  if (account.hasMail) {
    const v = account.view
    Object.assign(out, {
      Mailbox: String(v.states.Mailbox),
      Email: String(v.states.Email),
      Thread: String(v.states.Thread),
      EmailDelivery: String(v.states.EmailDelivery),
      Quota: String(v.states.Email),
    })
    for (const t of OBJECT_TYPES) out[t] = await account.typeState(t)
  }
  const gw = groupwareOf(account)
  // a shared account without calendars or address books for this user has no groupware states
  if (gw) Object.assign(out, await gw.pushStates(account).catch(() => ({})))
  const files = await account.filesOrNull().catch(() => null)
  if (files) {
    const token = await files.token()
    // a file change moves the shared storage pool and the file count
    Object.assign(out, {
      FileNode: filesState(token),
      Quota: quotaState(account.hasMail ? account.view.states.Email : null, token),
    })
  }
  if (extra) Object.assign(out, await extra(account))
  return out
}

/** The key of one user's view of one account. */
export const viewKey = (user: JmapPrincipal, account: AccountId) => `${user.username}\u0000${account}`

/** Stops a subscription; `last` are the states its listener has seen, per account. */
export type Subscription = (() => void) & { readonly last: ReadonlyMap<AccountId, TypeState> }

interface Listener {
  readonly user: JmapPrincipal
  readonly accounts: ReadonlySet<AccountId>
  readonly types: ReadonlySet<string> | null
  readonly last: Map<AccountId, TypeState>
  readonly send: (changed: Changed) => void
}

/**
 * Fans store beacons out to push channels (EventSource, WebSocket, Web Push). One store watch per (user, account) with
 * listeners: a user watches another's account through its own view, which drops what it may not see. Each
 * beacon syncs the view and sends each listener the types whose state differs from what it last saw.
 */
export class PushHub {
  readonly #open: (user: JmapPrincipal, account: AccountId) => Promise<JmapAccount>
  readonly #log: Logger
  readonly #extra: ExtraStates | undefined
  readonly #extraWatch: ExtraWatch | undefined
  readonly #listeners = new Set<Listener>()
  readonly #watches = new Map<string, { stop: () => void; timer: NodeJS.Timeout | null }>()
  readonly #debounceMs: number

  constructor(
    open: (user: JmapPrincipal, account: AccountId) => Promise<JmapAccount>,
    log: Logger,
    debounceMs = 20,
    extra?: ExtraStates,
    extraWatch?: ExtraWatch,
  ) {
    this.#open = open
    this.#log = log
    this.#debounceMs = debounceMs
    this.#extra = extra
    this.#extraWatch = extraWatch
  }

  /**
   * Starts pushing `user`'s accounts; `initial` are the states the client already has (WebSocket pushState, or the
   * states before the user's accounts changed), else the states when the channel starts.
   */
  async subscribe(
    user: JmapPrincipal,
    accounts: readonly AccountId[],
    types: readonly string[] | null,
    send: (changed: Changed) => void,
    initial?: Readonly<Record<string, TypeState>>,
  ): Promise<Subscription> {
    const listener: Listener = {
      user,
      accounts: new Set(accounts),
      types: types === null || types.includes('*') ? null : new Set(types),
      last: new Map(),
      send,
    }
    for (const id of accounts) {
      const account = await this.#open(user, id)
      if (account.hasMail) await account.view.sync()
      listener.last.set(id, initial?.[id] ?? (await accountStates(account, this.#extra)))
      this.#watch(user, id, account)
    }
    this.#listeners.add(listener)
    // the states above were read before the watch and the listener were in place: send what changed since
    for (const id of accounts) await this.#notify(user, id)
    const stop = () => {
      this.#listeners.delete(listener)
      for (const id of accounts) {
        const key = viewKey(user, id)
        if (![...this.#listeners].some((l) => l.accounts.has(id) && viewKey(l.user, id) === key)) {
          this.#watches.get(key)?.stop()
          this.#watches.delete(key)
        }
      }
    }
    return Object.assign(stop, { last: listener.last })
  }

  #watch(user: JmapPrincipal, id: AccountId, account: JmapAccount) {
    const key = viewKey(user, id)
    if (this.#watches.has(key)) return
    const entry: { stop: () => void; timer: NodeJS.Timeout | null } = { stop: () => {}, timer: null }
    const changed = () => {
      if (entry.timer) return
      entry.timer = setTimeout(() => {
        entry.timer = null
        this.#notify(user, id).catch((err) => this.#log.warn(`push for ${id} failed`, err as Error))
      }, this.#debounceMs)
    }
    const unwatch = account.hasMail ? account.store.watch({ type: 'account' }, changed) : () => {}
    const unwatchGroupware = groupwareOf(account)?.watch(account, changed)
    const unwatchFiles = account.watchFiles(changed, (err) => this.#log.warn(`files watch for ${id} failed`, err))
    const unwatchExtra = this.#extraWatch?.(account, changed)
    entry.stop = () => {
      unwatch()
      unwatchExtra?.()
      unwatchGroupware?.()
      unwatchFiles()
      if (entry.timer) clearTimeout(entry.timer)
    }
    this.#watches.set(key, entry)
  }

  /** Sends what changed for one account to the user's listeners. */
  async #notify(user: JmapPrincipal, id: AccountId): Promise<void> {
    const key = viewKey(user, id)
    const listeners = [...this.#listeners].filter((l) => l.accounts.has(id) && viewKey(l.user, id) === key)
    if (!listeners.length) return
    const account = await this.#open(user, id)
    if (account.hasMail) await account.view.sync()
    const now = await accountStates(account, this.#extra)
    for (const l of listeners) {
      const last = l.last.get(id) ?? {}
      const changed: TypeState = {}
      for (const [type, state] of Object.entries(now))
        if (state !== last[type] && (l.types === null || l.types.has(type))) changed[type] = state
      l.last.set(id, now)
      if (Object.keys(changed).length) l.send({ [id]: changed })
    }
  }

  /** Moves the watch of an open channel to the account's new mail store. */
  rewatch(user: JmapPrincipal, id: AccountId, account: JmapAccount): void {
    const key = viewKey(user, id)
    this.#watches.get(key)?.stop()
    this.#watches.delete(key)
    this.#watch(user, id, account)
  }

  /** Whether any channel listens to the user's view of the account (`viewKey`). */
  watching(key: string): boolean {
    return this.#watches.has(key)
  }

  close(): void {
    for (const w of this.#watches.values()) w.stop()
    this.#watches.clear()
    this.#listeners.clear()
  }
}
