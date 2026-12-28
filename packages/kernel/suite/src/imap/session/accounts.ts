import type { AccountId, Cancellable } from 'haraka/core'
import { type AccessibleAccount, type Actor, type MailView, type SharingService, StoreError } from '#store'
import { placeOf, type SharedNamespaces } from '../namespace.ts'
import { DELIMITER } from './list.ts'

/** A mailbox name in the account that holds it: `path` is its name there, `prefix` what the wire name adds. */
export interface Place {
  readonly view: MailView
  readonly path: string
  readonly prefix: string
}

/** INBOX is case-insensitive (RFC 9051 §5.1). */
export function normalName(name: string): string {
  return /^inbox(\/|$)/i.test(name) ? `INBOX${name.slice(5)}` : name
}

const hidden = (err: unknown) => err instanceof StoreError && err.code === 'STORE_NO_MAILBOX'

/**
 * The accounts one session sees (docs/reference/sharing.md §5.1): its own at the root, other users' under
 * `<other>/<owner login>/` and shared accounts' under `<shared>/<account name>/`. Every account, the own one too, is
 * a `MailView`, so the store decides every right; the account list only places names and may be stale (a grant
 * fires `watchAccess`, a miss re-reads it once).
 */
export class SessionAccounts {
  readonly own: MailView
  readonly #sharing: SharingService
  readonly #actor: Actor
  readonly #ns: SharedNamespaces
  readonly #signal: Cancellable
  readonly #views = new Map<AccountId, MailView>()
  /** `#changes` when each open view was last checked against the account's read/unread mode. */
  readonly #checked = new Map<AccountId, number>()
  /** Views a mode change replaced: the selected mailbox or a NOTIFY watch may still hold one. */
  readonly #replaced: MailView[] = []
  #list: readonly AccessibleAccount[] | null = null
  /** Grant changes seen; a list read across one is not kept. */
  #changes = 0
  #unwatch: (() => void) | null = null
  #onAccess: (() => void) | null = null

  constructor(sharing: SharingService, actor: Actor, own: MailView, ns: SharedNamespaces, signal: Cancellable) {
    this.#sharing = sharing
    this.#actor = actor
    this.own = own
    this.#ns = ns
    this.#signal = signal
  }

  /**
   * Grants are watched from the first account list or `onAccess` on: a session that only uses its own account (most
   * of them) holds no listener (about 1 KB per idle session).
   */
  #watch(): void {
    this.#unwatch ??= this.#sharing.watchAccess(
      this.#actor,
      () => {
        this.#changes++
        this.#list = null
        this.#onAccess?.()
      },
      this.#signal,
    )
  }

  /** Called when grants to the actor, its groups or `anyone` change (NOTIFY follows new accounts). */
  get onAccess(): (() => void) | null {
    return this.#onAccess
  }

  set onAccess(fn: (() => void) | null) {
    this.#onAccess = fn
    if (fn) this.#watch()
  }

  get actor(): Actor {
    return this.#actor
  }

  /** Other users' and shared accounts with mail, by owner name; `fresh` re-reads the share index. */
  async others(fresh = false): Promise<readonly AccessibleAccount[]> {
    this.#watch()
    if (!fresh && this.#list !== null) return this.#list
    const changes = this.#changes
    const list = (await this.#sharing.accounts(this.#actor, this.#signal)).filter(
      (a) => a.namespace !== 'personal' && (a.kinds.includes('mailbox') || a.mayCreate.mailbox),
    )
    if (changes === this.#changes) this.#list = list
    return list
  }

  prefixOf(a: AccessibleAccount): string {
    return `${this.#ns[a.namespace as 'other' | 'shared']}${DELIMITER}${a.owner.name}${DELIMITER}`
  }

  /**
   * The account's view, opened once per session; null when the actor knows nothing there (rule 2). A view keeps the
   * account's read/unread mode it opened with, so after a grant change one that differs replaces it.
   */
  async view(account: AccountId): Promise<MailView | null> {
    const open = this.#views.get(account)
    if (open && this.#checked.get(account) === this.#changes) return open
    const changes = this.#changes
    try {
      const view = await this.#sharing.openMail(this.#actor, account, this.#signal)
      const current = this.#views.get(account)
      if (current && view.settings.seen === current.settings.seen) {
        await view.close()
        this.#checked.set(account, changes)
        return current
      }
      if (current) this.#replaced.push(current)
      this.#views.set(account, view)
      this.#checked.set(account, changes)
      return view
    } catch (err) {
      if (hidden(err)) return open ?? null
      throw err
    }
  }

  /**
   * Where a wire name points: a place, `root` for a namespace prefix or an owner's root (`\Noselect` placeholders),
   * or `unknown` for an owner the actor sees nothing of.
   */
  async resolve(name: string): Promise<Place | 'root' | 'unknown'> {
    const place = placeOf(name, DELIMITER, this.#ns)
    if (place.namespace === 'personal') return { view: this.own, path: normalName(name), prefix: '' }
    if (place.owner === null || place.owner === '' || place.path === '') return 'root'
    const owner = place.owner.toLowerCase()
    const match = (list: readonly AccessibleAccount[]) =>
      list.find((a) => a.namespace === place.namespace && a.owner.name.toLowerCase() === owner)
    const account = match(await this.others()) ?? match(await this.others(true))
    const view = account && (await this.view(account.account))
    if (!account || !view) return 'unknown'
    return { view, path: normalName(place.path), prefix: this.prefixOf(account) }
  }

  /** The own account, then every other one the actor can open, with their wire prefixes. */
  async all(): Promise<
    { readonly view: MailView; readonly prefix: string; readonly account: AccessibleAccount | null }[]
  > {
    const out: { view: MailView; prefix: string; account: AccessibleAccount | null }[] = [
      { view: this.own, prefix: '', account: null },
    ]
    for (const a of await this.others()) {
      const view = await this.view(a.account)
      if (view) out.push({ view, prefix: this.prefixOf(a), account: a })
    }
    return out
  }

  async close(): Promise<void> {
    this.#unwatch?.()
    const views = [...this.#views.values(), ...this.#replaced.splice(0)]
    this.#views.clear()
    await Promise.all([this.own.close(), ...views.map((v) => v.close())])
  }
}
