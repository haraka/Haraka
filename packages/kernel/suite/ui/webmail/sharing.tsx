import type { JSX } from 'preact'
import { useEffect, useMemo, useState } from 'preact/hooks'
import type { Id, Mailbox } from '../../src/webmail/jmap/types.ts'
import { formatRoute, type Route } from '../../src/webmail/routes.ts'
import {
  jmapRightsOf,
  levelOfLetters,
  notificationText,
  OBJECT_KIND,
  type Principal,
  principalLabel,
  SEND_LABELS,
  SHARE_LEVELS,
  type SendRight,
  type ShareEntry,
  shareEntries,
  type ShareKind,
  type ShareNotification,
} from '../../src/webmail/sharing.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { type Delegation, ownerLabel, type SharedAccount } from '../../src/webmail/state/sharing.ts'
import { Dialog } from './dialogs.tsx'
import { useApp, useStore } from './hooks.ts'
import { Icon, roleIcon } from './icons.tsx'
import { contextMenu, copyText, linkTo, type MenuEntry, openInNewTab } from './menu.tsx'
import { Store } from '../../src/webmail/state/store.ts'

const NOUN: Readonly<Record<ShareKind, string>> = {
  mailbox: 'folder',
  calendar: 'calendar',
  addressbook: 'address book',
  files: 'folder',
}

export interface ShareTarget {
  readonly kind: ShareKind
  readonly accountId: Id
  readonly id: Id
  readonly name: string
}

/** Share a folder, calendar or address book: who has access at which level, add people or groups, remove them. */
export function ShareDialog({ target, onClose }: { target: ShareTarget; onClose: () => void }): JSX.Element {
  const { sharing } = useApp()
  const [entries, setEntries] = useState<readonly ShareEntry[] | null>(null)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<readonly Principal[]>([])
  const [level, setLevel] = useState(SHARE_LEVELS[target.kind][target.kind === 'calendar' ? 1 : 0]?.id ?? 'read')
  const [busy, setBusy] = useState(false)
  const reload = async (): Promise<void> => {
    const shareWith = await sharing.shareWith(target.kind, target.accountId, target.id)
    const names = await sharing.principals(Object.keys(shareWith ?? {}))
    setEntries(shareEntries(target.kind, shareWith, new Map(names.map((p) => [p.id, p]))))
  }
  useEffect(() => {
    reload().catch((err) => setError(errorText(err)))
  }, [target.id])
  useEffect(() => {
    const t = setTimeout(() => {
      sharing.findPrincipals(query).then(setFound, () => setFound([]))
    }, 150)
    return () => clearTimeout(t)
  }, [query])
  const run = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      await work()
      await reload()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }
  const rightsOf = (id: string) => {
    const l = SHARE_LEVELS[target.kind].find((x) => x.id === id)
    return l === undefined ? null : jmapRightsOf(target.kind, l.rights)
  }
  const give = (p: Principal) =>
    run(async () => {
      await sharing.share(target.kind, target.accountId, target.id, p.id, rightsOf(level))
      setQuery('')
    })
  const shared = new Set(entries?.map((e) => e.principalId))
  // taking away one's own access to a folder (or the right to share it) cannot be undone from here (draft-ietf-jmap-filenode §3.1.2)
  const mayLoseAccess = (principalId: string): boolean =>
    target.kind !== 'files' ||
    principalId !== sharing.currentUserPrincipalId ||
    window.confirm('You are changing your own access to this folder. You may not be able to change it back. Continue?')
  return (
    <Dialog title={`Share ${NOUN[target.kind]} “${target.name}”`} onClose={onClose} wide>
      <section class="share-dialog">
        {target.kind === 'files' ? (
          <p class="muted">
            Everything inside this folder gets the same access. People need to sign in. Only people you share with can
            open it.
          </p>
        ) : null}
        <h3>People with access</h3>
        {entries === null ? (
          <p class="muted">Loading…</p>
        ) : entries.length === 0 ? (
          <p class="muted">Only you.</p>
        ) : (
          <ul class="share-list" aria-label="People with access">
            {entries.map((e) => (
              <li key={e.principalId} data-principal={e.principalId}>
                <span class="name">{e.label}</span>
                <select
                  aria-label={`Access for ${e.label}`}
                  disabled={busy}
                  onChange={(ev) => {
                    const rights = rightsOf(ev.currentTarget.value)
                    if (rights && mayLoseAccess(e.principalId))
                      void run(() => sharing.share(target.kind, target.accountId, target.id, e.principalId, rights))
                    else void reload()
                  }}
                >
                  {e.level.id === 'custom' ? (
                    <option value="custom" selected>
                      {e.level.label}
                    </option>
                  ) : null}
                  {SHARE_LEVELS[target.kind].map((l) => (
                    <option key={l.id} value={l.id} selected={l.id === e.level.id}>
                      {l.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  class="link"
                  aria-label={`Remove ${e.label}`}
                  disabled={busy}
                  onClick={() =>
                    mayLoseAccess(e.principalId)
                      ? run(() => sharing.share(target.kind, target.accountId, target.id, e.principalId, null))
                      : undefined
                  }
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        <h3>Add people or groups</h3>
        <div class="share-add">
          <input
            type="search"
            aria-label="Find people or groups"
            placeholder="Name or address"
            value={query}
            onInput={(e) => setQuery(e.currentTarget.value)}
          />
          <select aria-label="Access level" value={level} onChange={(e) => setLevel(e.currentTarget.value)}>
            {SHARE_LEVELS[target.kind].map((l) => (
              <option key={l.id} value={l.id}>
                {l.label}
              </option>
            ))}
          </select>
        </div>
        <ul class="share-found" aria-label="People and groups">
          {found
            .filter((p) => !shared.has(p.id))
            .map((p) => (
              <li key={p.id}>
                <button type="button" class="link" disabled={busy} onClick={() => give(p)}>
                  {p.type === 'group' ? 'Group: ' : ''}
                  {principalLabel(p, p.id)}
                </button>
              </li>
            ))}
        </ul>
        {error ? (
          <p class="error" role="alert">
            {error}
          </p>
        ) : null}
        <div class="form-foot">
          <button type="button" class="primary" onClick={onClose}>
            Done
          </button>
        </div>
      </section>
    </Dialog>
  )
}

const asked = new Store<{ target: ShareTarget | null }>({ target: null })

/** Opens the Share dialog for `target` (from a context menu, whose item is gone by the time it shows). */
export function openShare(target: ShareTarget): void {
  asked.set({ target })
}

export function ShareHost(): JSX.Element | null {
  const target = useStore(asked, (s) => s.target)
  return target === null ? null : (
    <ShareDialog key={target.id} target={target} onClose={() => asked.set({ target: null })} />
  )
}

/** A Share button for an object the user may share (`myRights.mayShare`). */
export function ShareButton({ target }: { target: ShareTarget }): JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" class="icon-btn folder-delete" title={`Share ${target.name}`} onClick={() => setOpen(true)}>
        <Icon name="share" label={`Share ${target.name}`} />
      </button>
      {open ? <ShareDialog target={target} onClose={() => setOpen(false)} /> : null}
    </>
  )
}

type Item = { readonly id: Id; readonly name: string; readonly isSubscribed?: boolean }

/**
 * Other people's and shared accounts' folders, calendars or address books in the sidebar, one group per owner. The
 * subscribed ones are listed; "Manage" shows every one with a checkbox to subscribe (RFC 8621 §2 isSubscribed).
 */
function SharedGroups<T extends Item>({
  kind,
  title,
  items,
  link,
  icon,
  current,
  actions = () => [],
}: {
  kind: ShareKind
  title: string
  items: (a: SharedAccount) => readonly T[]
  link: (a: SharedAccount, item: T) => string
  icon: (item: T) => string
  current: (a: SharedAccount, item: T) => boolean
  /** The item's own entries in its menu, before Hide. */
  actions?: (a: SharedAccount, item: T) => readonly MenuEntry[]
}): JSX.Element | null {
  const { sharing, navigate, own } = useApp()
  const accounts = useStore(sharing.store, (s) => s.accounts)
  const [managing, setManaging] = useState<Id | null>(null)
  const withItems = accounts.filter((a) => items(a).length > 0)
  if (withItems.length === 0) return null
  return (
    <div class="shared-groups">
      <h3 class="side-head">{title}</h3>
      {withItems.map((a) => {
        const all = items(a)
        const shown = managing === a.accountId ? all : all.filter((x) => x.isSubscribed !== false)
        const label = ownerLabel(a)
        return (
          <section key={a.accountId} class="shared-owner" aria-label={label} data-account={a.name}>
            <div class="shared-owner-head">
              <span class="name" title={a.name}>
                {label}
              </span>
              <button
                type="button"
                class="link small"
                aria-expanded={managing === a.accountId}
                aria-label={managing === a.accountId ? 'Done' : `Manage ${label}`}
                onClick={() => setManaging(managing === a.accountId ? null : a.accountId)}
              >
                {managing === a.accountId ? 'Done' : 'Manage'}
              </button>
            </div>
            <ul class="folders">
              {shown.map((x) => (
                <li
                  key={x.id}
                  class={`folder${current(a, x) ? ' current' : ''}`}
                  data-shared={x.name}
                  onContextMenu={contextMenu(x.name, () => [
                    { label: 'Open', icon: icon(x), run: () => navigate(link(a, x)) },
                    { label: 'Open in new tab', run: () => openInNewTab(link(a, x)) },
                    {
                      label: 'Copy link',
                      run: () => copyText(linkTo(link(a, x)), own.notify.bind(own), 'Link'),
                    },
                    '-',
                    ...actions(a, x),
                    {
                      label: 'Hide',
                      run: () =>
                        sharing
                          .setSubscribed(kind, a.accountId, x.id, false)
                          .catch((err) => own.notify(errorText(err), true)),
                    },
                  ])}
                >
                  {managing === a.accountId ? (
                    <label class="check">
                      <input
                        type="checkbox"
                        checked={x.isSubscribed !== false}
                        onChange={(e) =>
                          sharing
                            .setSubscribed(kind, a.accountId, x.id, e.currentTarget.checked)
                            .catch((err) => own.notify(errorText(err), true))
                        }
                      />{' '}
                      Show {x.name}
                    </label>
                  ) : (
                    <button
                      type="button"
                      class="folder-link"
                      aria-current={current(a, x) ? 'page' : undefined}
                      onClick={() => navigate(link(a, x))}
                    >
                      <Icon name={icon(x)} />
                      <span class="name">{x.name}</span>
                      {'unreadThreads' in x && (x.unreadThreads as number) > 0 ? (
                        <span class="count">{x.unreadThreads as number}</span>
                      ) : null}
                    </button>
                  )}
                </li>
              ))}
              {shown.length === 0 ? <li class="muted small">Nothing shown. Use Manage to pick.</li> : null}
            </ul>
          </section>
        )
      })}
    </div>
  )
}

/** `route`: the screen's route, to mark the folder or account on screen. */
export function SharedFolders({ route }: { route: Route }): JSX.Element | null {
  const { mailOf, navigate } = useApp()
  const at = route.kind === 'mail' ? route.mailboxId : null
  const link = (a: SharedAccount, m: Mailbox) =>
    formatRoute({ kind: 'mail', mailboxId: m.id, search: '', thread: null, account: a.accountId })
  return (
    <SharedGroups
      kind="mailbox"
      title="Shared with me"
      items={(a) => a.mailboxes}
      link={link}
      icon={(m) => roleIcon(m.role)}
      current={(a, m) => route.account === a.accountId && at === m.id}
      actions={(a, m) => [
        m.myRights?.maySetSeen !== false && {
          label: 'Mark all as read',
          icon: 'readAll',
          hint: 'Shift+C',
          disabled: m.unreadEmails === 0,
          run: () => {
            // the folder's screen shows the account's toast, with Undo
            navigate(link(a, m))
            mailOf(a.accountId)
              .markAllRead(m.id)
              .catch(() => {})
          },
        },
        '-',
      ]}
    />
  )
}

/** Folders of other people's files shared with the user, in the Files sidebar. */
export function SharedFiles({ route }: { route: Route }): JSX.Element | null {
  return (
    <SharedGroups
      kind="files"
      title="Shared folders"
      items={(a) => a.files}
      link={(a, f) => formatRoute({ kind: 'files', place: 'folder', folder: f.id, node: null, account: a.accountId })}
      icon={() => 'folder'}
      current={(a, f) => route.kind === 'files' && route.account === a.accountId && route.folder === f.id}
    />
  )
}

export function SharedCalendars({ route }: { route: Route }): JSX.Element | null {
  return (
    <SharedGroups
      kind="calendar"
      title="Shared calendars"
      items={(a) => a.calendars}
      link={(a) => formatRoute({ kind: 'calendar', view: 'week', date: '', account: a.accountId })}
      icon={() => 'calendar'}
      current={(a) => route.account === a.accountId}
    />
  )
}

export function SharedAddressBooks({ route }: { route: Route }): JSX.Element | null {
  return (
    <SharedGroups
      kind="addressbook"
      title="Shared address books"
      items={(a) => a.addressBooks}
      link={(a) => formatRoute({ kind: 'contacts', card: null, account: a.accountId })}
      icon={() => 'contacts'}
      current={(a) => route.account === a.accountId}
    />
  )
}

/** "Someone shared X with you": a bell with the count, the list, a link that subscribes and opens it, Dismiss. */
export function ShareNotifications(): JSX.Element | null {
  const { sharing, navigate, own } = useApp()
  const notifications = useStore(sharing.store, (s) => s.notifications)
  const [open, setOpen] = useState(false)
  if (notifications.length === 0 && !open) return null
  const show = async (n: ShareNotification): Promise<void> => {
    const kind = OBJECT_KIND[n.objectType]
    await sharing.setSubscribed(kind, n.objectAccountId, n.objectId, true)
    await sharing.dismiss([n.id])
    setOpen(false)
    navigate(
      kind === 'mailbox'
        ? formatRoute({ kind: 'mail', mailboxId: n.objectId, search: '', thread: null, account: n.objectAccountId })
        : kind === 'calendar'
          ? formatRoute({ kind: 'calendar', view: 'week', date: '', account: n.objectAccountId })
          : kind === 'files'
            ? formatRoute({
                kind: 'files',
                place: 'folder',
                folder: n.objectId,
                node: null,
                account: n.objectAccountId,
              })
            : formatRoute({ kind: 'contacts', card: null, account: n.objectAccountId }),
    )
  }
  const report = (p: Promise<void>) => p.catch((err) => own.notify(errorText(err), true))
  return (
    <>
      <button
        type="button"
        class="icon-btn share-bell"
        title="Sharing notifications"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon name="bell" label={`Sharing notifications: ${notifications.length}`} />
        <span class="count">{notifications.length}</span>
      </button>
      {open ? (
        <Dialog title="Shared with you" onClose={() => setOpen(false)}>
          <ul class="share-notes">
            {notifications.map((n) => {
              const gone = n.newRights === null || !Object.values(n.newRights).some(Boolean)
              return (
                <li key={n.id}>
                  <span>{notificationText(n)}</span>{' '}
                  {gone ? null : (
                    <button type="button" class="link" onClick={() => report(show(n))}>
                      Show it
                    </button>
                  )}{' '}
                  <button type="button" class="link" onClick={() => report(sharing.dismiss([n.id]))}>
                    Dismiss
                  </button>
                </li>
              )
            })}
          </ul>
          {notifications.length ? null : <p class="muted">No notifications.</p>}
          <div class="form-foot">
            <button type="button" class="primary" onClick={() => setOpen(false)}>
              Close
            </button>
          </div>
        </Dialog>
      ) : null}
    </>
  )
}

const KINDS: readonly [ShareKind, string][] = [
  ['mailbox', 'Mail'],
  ['calendar', 'Calendars'],
  ['addressbook', 'Contacts'],
]

/** Settings > Delegation: who may use the user's mail, calendars and contacts, and send for them. */
export function DelegationSettings(): JSX.Element {
  const { sharing } = useApp()
  const [list, setList] = useState<readonly (Delegation & { label: string })[] | null>(null)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [editing, setEditing] = useState<{ principal: Principal | null; d: Delegation | null } | null>(null)
  const load = async (): Promise<void> => {
    const ds = (await sharing.delegations()).filter((d) => d.principalId !== 'anyone')
    const names = new Map((await sharing.principals(ds.map((d) => d.principalId))).map((p) => [p.id, p]))
    setList(ds.map((d) => ({ ...d, label: principalLabel(names.get(d.principalId), d.principalId) })))
  }
  useEffect(() => {
    load().catch((err) => setError(errorText(err)))
  }, [])
  if (!sharing.mayDelegate) return <p>This server does not offer delegation.</p>
  return (
    <div class="delegation">
      <h2>Delegation</h2>
      <p class="muted">
        Give an assistant access to your mail, calendars and contacts, and let them send for you. They use it with their
        own sign-in.
      </p>
      {error ? (
        <p class="error" role="alert">
          {error}
        </p>
      ) : null}
      {list === null ? (
        <p class="muted">Loading…</p>
      ) : list.length === 0 ? (
        <p>Nobody has access to your account.</p>
      ) : (
        <table class="delegates" aria-label="Delegates">
          <thead>
            <tr>
              <th scope="col">Who</th>
              {KINDS.map(([k, label]) => (
                <th key={k} scope="col">
                  {label}
                </th>
              ))}
              <th scope="col">Sending</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {list.map((d) => (
              <tr key={d.id}>
                <th scope="row">{d.label}</th>
                {KINDS.map(([k]) => (
                  <td key={k}>{levelOfLetters(k, d.rights[k]).label}</td>
                ))}
                <td>{SEND_LABELS[d.send ?? 'none']}</td>
                <td>
                  <button
                    type="button"
                    class="link"
                    onClick={() =>
                      setEditing({
                        principal: { id: d.principalId, type: 'individual', name: d.label, email: null },
                        d,
                      })
                    }
                  >
                    Change {d.label}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p>
        <button type="button" class="primary" onClick={() => setEditing({ principal: null, d: null })}>
          Add a delegate
        </button>{' '}
        <span class="muted" aria-live="polite">
          {status}
        </span>
      </p>
      {editing !== null ? (
        <DelegateDialog
          initial={editing}
          onClose={() => setEditing(null)}
          onSaved={(message) => {
            setEditing(null)
            setStatus(message)
            load().catch((err) => setError(errorText(err)))
          }}
        />
      ) : null}
    </div>
  )
}

function DelegateDialog({
  initial,
  onClose,
  onSaved,
}: {
  initial: { principal: Principal | null; d: Delegation | null }
  onClose: () => void
  onSaved: (message: string) => void
}): JSX.Element {
  const { sharing } = useApp()
  const [who, setWho] = useState<Principal | null>(initial.principal)
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<readonly Principal[]>([])
  const [rights, setRights] = useState<Delegation['rights']>(
    initial.d?.rights ?? { mailbox: SHARE_LEVELS.mailbox[0]?.rights },
  )
  const [send, setSend] = useState<SendRight | null>(initial.d?.send ?? null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (who !== null) return
    const t = setTimeout(() => {
      sharing.findPrincipals(query).then(
        (ps) => setFound(ps.filter((p) => p.type === 'individual')),
        () => setFound([]),
      )
    }, 150)
    return () => clearTimeout(t)
  }, [query, who])
  const save = async (remove = false): Promise<void> => {
    if (who === null) return
    setError('')
    try {
      await sharing.setDelegation(who.id, remove ? {} : rights, remove ? null : send)
      onSaved(`${remove ? 'Removed' : 'Saved'} ${principalLabel(who, who.id)}`)
    } catch (err) {
      setError(errorText(err))
    }
  }
  const levels = useMemo(
    () => KINDS.map(([k, label]) => ({ k, label, current: levelOfLetters(k, rights[k]) })),
    [rights],
  )
  return (
    <Dialog title={who === null ? 'Add a delegate' : `Delegate: ${principalLabel(who, who.id)}`} onClose={onClose}>
      <form
        class="delegate-form"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        {who === null ? (
          <>
            <input
              type="search"
              aria-label="Find a person"
              placeholder="Name or address"
              value={query}
              onInput={(e) => setQuery(e.currentTarget.value)}
            />
            <ul class="share-found" aria-label="People">
              {found.map((p) => (
                <li key={p.id}>
                  <button type="button" class="link" onClick={() => setWho(p)}>
                    {principalLabel(p, p.id)}
                  </button>
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {levels.map(({ k, label, current }) => (
          <label key={k}>
            {label}
            <select onChange={(e) => setRights({ ...rights, [k]: e.currentTarget.value || undefined })}>
              <option value="" selected={current.id === 'none'}>
                No access
              </option>
              {current.id === 'custom' ? (
                <option value={current.rights} selected>
                  {current.label}
                </option>
              ) : null}
              {SHARE_LEVELS[k].map((l) => (
                <option key={l.id} value={l.rights} selected={l.id === current.id}>
                  {l.label}
                </option>
              ))}
            </select>
          </label>
        ))}
        <label>
          Sending
          <select
            onChange={(e) => setSend(e.currentTarget.value === 'none' ? null : (e.currentTarget.value as SendRight))}
          >
            {(['none', 'as', 'on-behalf'] as const).map((s) => (
              <option key={s} value={s} selected={(send ?? 'none') === s}>
                {SEND_LABELS[s]}
              </option>
            ))}
          </select>
        </label>
        {error ? (
          <p class="error" role="alert">
            {error}
          </p>
        ) : null}
        <div class="form-foot">
          <button type="submit" class="primary" disabled={who === null}>
            Save
          </button>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          {initial.d !== null ? (
            <button type="button" class="danger push-right" onClick={() => save(true)}>
              Remove access
            </button>
          ) : null}
        </div>
      </form>
    </Dialog>
  )
}
