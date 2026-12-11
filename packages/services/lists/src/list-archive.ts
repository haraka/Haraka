import type { Cancellable, Logger, MailboxId, PrincipalId, Rights } from 'haraka/core'
import { PRESETS } from 'haraka/core'
import type { DirectoryBackend, Principal } from '@haraka/auth'
import type { AccountStore, MailView, SharingService, StoreService } from 'haraka-suite/store'
import { invalid, type ListSettings } from './settings.ts'
import type { ListStore } from './store.ts'

/** A list's archive: the INBOX of the list principal's own store account. */
export interface ListArchive {
  /**
   * Creates the list's account on first use and, unless `archiveAccess` is `off`, shares its INBOX read-only with the
   * list's directory members and its active local subscribers; else takes every share away. Throws `LIST_INVALID`
   * when the directory gives the list no account.
   */
  setup(list: Principal, settings: ListSettings, signal?: Cancellable): Promise<void>
  /** Shares the archive with a local subscriber while it is active, else takes the share away (`ListStore`). */
  subscriber(list: PrincipalId, address: string, signal?: Cancellable): Promise<void>
  append(list: Principal, bytes: Uint8Array, signal?: Cancellable): Promise<void>
  /** Posts in the archive; 0 before the first. */
  posts(list: Principal, signal?: Cancellable): Promise<number>
}

export interface ListArchiveOptions {
  readonly mail: StoreService
  readonly sharing: SharingService
  /** `admin` gives an account to a list principal saved before list principals had one. */
  readonly directory: Pick<DirectoryBackend, 'admin' | 'principal' | 'resolveAddress'>
  readonly store: ListStore
  /** Subscribers past `store.ini [sharing] max_grants` and other refused shares. */
  readonly log: Logger
  readonly now?: () => number
}

const READ = PRESETS.mailbox.read
const shared = (s: ListSettings | null) => s?.archive === true && s.archiveAccess !== 'off'

const inboxOf = async (store: AccountStore, signal?: Cancellable): Promise<MailboxId> => {
  const inbox = (await store.mailboxes(signal)).find((m) => m.name.toUpperCase() === 'INBOX')
  if (!inbox) throw new Error(`account ${store.account} has no INBOX`)
  return inbox.id
}

export function listArchive(o: ListArchiveOptions): ListArchive {
  const now = o.now ?? Date.now
  /** The local individual an address delivers to; null for a remote address, an alias or a group. */
  const local = async (address: string, signal?: Cancellable) => {
    const r = await o.directory.resolveAddress(address, signal)
    return r.type === 'principal' && r.principal.kind === 'individual' ? r.principal : null
  }
  /** The list's INBOX as its owner; the owner's first open creates the account. */
  const owned = async (
    list: Principal,
    account: NonNullable<Principal['account']>,
    signal: Cancellable | undefined,
    fn: (view: MailView, inbox: MailboxId) => Promise<void>,
  ) => {
    const view = await o.sharing.openMail(await o.sharing.actor(list.id, signal), account, signal)
    try {
      await fn(view, await inboxOf(view, signal))
    } finally {
      await view.close()
    }
  }
  /** A subscriber's share that sharing refuses (`max_grants`, a disabled principal) is logged; a removal never is. */
  const share = async (
    list: Principal,
    view: MailView,
    inbox: MailboxId,
    id: PrincipalId,
    address: string | null,
    rights: Rights | null,
    signal?: Cancellable,
  ) => {
    try {
      await view.setAcl(inbox, { identifier: id, rights }, signal)
    } catch (err) {
      if (address === null || rights === null) throw err
      o.log.warn(`${list.emails[0] ?? list.name}: ${address}: archive not shared: ${(err as Error).message}`)
    }
  }
  const accountOf = (list: Principal) => {
    if (list.account === null) throw new Error(`list ${list.name} has no store account`)
    return list.account
  }
  return {
    async setup(list, settings, signal) {
      const account = list.account ?? (await o.directory.admin?.upsertPrincipal(list, signal))?.account ?? null
      if (account === null) throw invalid('archive: the directory gives this list no store account')
      await owned(list, account, signal, async (view, inbox) => {
        // the entry naming the list reaches its directory members; subscribers are named one by one
        const wanted = new Map<PrincipalId, string | null>()
        if (shared(settings)) {
          wanted.set(list.id, null)
          for (const s of await o.store.subscribers(list.id, signal)) {
            const p = s.status === 'active' ? await local(s.address, signal) : null
            if (p) wanted.set(p.id, s.address)
          }
        }
        for (const e of await view.getAcl(inbox, signal))
          if (!wanted.has(e.identifier as PrincipalId))
            await view.setAcl(inbox, { identifier: e.identifier, rights: null }, signal)
        for (const [id, address] of wanted) await share(list, view, inbox, id, address, READ, signal)
      })
    },

    async subscriber(listId, address, signal) {
      // while the archive is not shared, `setup` took every share away and gives them back when it is again
      if (!shared(await o.store.settings(listId, signal))) return
      const list = await o.directory.principal(listId, signal)
      const p = await local(address, signal)
      if (!list?.account || !p) return
      const row = (await o.store.subscribers(listId, signal)).find((s) => s.address === address)
      const rights = row?.status === 'active' ? READ : null
      await owned(list, list.account, signal, (view, inbox) => share(list, view, inbox, p.id, address, rights, signal))
    },

    async append(list, bytes, signal) {
      const store = await o.mail.open(accountOf(list), signal)
      try {
        const writer = store.blobWriter(signal)
        await writer.write(bytes)
        const blob = await writer.commit()
        await store.append(
          await inboxOf(store, signal),
          [{ blob, flags: [], internalDate: now() }],
          { protocol: 'deliver', session: null },
          signal,
        )
      } finally {
        await store.close()
      }
    },

    async posts(list, signal) {
      if (list.account === null) return 0
      const store = await o.mail.open(list.account, signal)
      try {
        return (await store.status(await inboxOf(store, signal), signal)).messages
      } finally {
        await store.close()
      }
    },
  }
}
