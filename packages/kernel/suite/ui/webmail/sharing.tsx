import type { JSX } from 'preact'
import { useEffect, useMemo, useState } from 'preact/hooks'
import type { Id, Mailbox } from '../../src/webmail/jmap/types.ts'
import { folderLabel } from '../../src/webmail/folders.ts'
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
import {
  type Delegation,
  emptyGrant,
  MIN_SEARCH_LETTERS,
  ownerLabel,
  searchable,
  type SharedAccount,
} from '../../src/webmail/state/sharing.ts'
import { askConfirm, Dialog } from './dialogs.tsx'
import { useApp, useStore } from './hooks.ts'
import { Icon, roleIcon } from './icons.tsx'
import { contextMenu, copyText, linkTo, type MenuEntry, openInNewTab } from './menu.tsx'
import { Store } from '../../src/webmail/state/store.ts'
import { sharingText } from '../../src/webmail/sharing.i18n.ts'
import { useT } from './i18n.tsx'

const SHARE_TITLE = {
  mailbox: 'share.title.folder',
  calendar: 'share.title.calendar',
  addressbook: 'share.title.addressbook',
  files: 'share.title.folder',
} as const satisfies Record<ShareKind, string>

export interface ShareTarget {
  readonly kind: ShareKind
  readonly accountId: Id
  readonly id: Id
  readonly name: string
}

/** People and groups matching `query`: nothing before `MIN_SEARCH_LETTERS` letters are typed, and nothing while `active` is false. */
function usePrincipalSearch(query: string, active: boolean): { found: readonly Principal[]; error: string } {
  const { sharing } = useApp()
  const [found, setFound] = useState<readonly Principal[]>([])
  const [error, setError] = useState('')
  useEffect(() => {
    if (!active || !searchable(query)) {
      setFound([])
      setError('')
      return
    }
    const t = setTimeout(() => {
      sharing.findPrincipals(query).then(
        (people) => {
          setFound(people)
          setError('')
        },
        (err) => {
          setFound([])
          setError(errorText(err))
        },
      )
    }, 150)
    return () => clearTimeout(t)
  }, [query, active])
  return { found, error }
}

function SearchHint({ query }: { query: string }): JSX.Element | null {
  const t = useT(sharingText)
  return searchable(query) ? null : <p class="muted">{t('share.minLetters', { letters: MIN_SEARCH_LETTERS })}</p>
}

/** Share a folder, calendar or address book: who has access at which level, add people or groups, remove them. */
export function ShareDialog({ target, onClose }: { target: ShareTarget; onClose: () => void }): JSX.Element {
  const { sharing } = useApp()
  const t = useT(sharingText)
  const [entries, setEntries] = useState<readonly ShareEntry[] | null>(null)
  const [hidden, setHidden] = useState(false)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const { found, error: searchError } = usePrincipalSearch(query, true)
  const [level, setLevel] = useState(SHARE_LEVELS[target.kind][target.kind === 'calendar' ? 1 : 0]?.id ?? 'read')
  const [busy, setBusy] = useState(false)
  const reload = async (): Promise<void> => {
    const shareWith = await sharing.shareWith(target.kind, target.accountId, target.id)
    setHidden(shareWith === null)
    const names = await sharing.principals(Object.keys(shareWith ?? {}))
    setEntries(shareEntries(target.kind, shareWith, new Map(names.map((p) => [p.id, p]))))
  }
  useEffect(() => {
    reload().catch((err) => setError(errorText(err)))
  }, [target.id])
  // `closes`: the person lost the right to share, so the server no longer shows who has access
  const run = async (work: () => Promise<void>, closes = false): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      await work()
      if (closes) return onClose()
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
  const mayLoseAccess = async (principalId: string): Promise<boolean> =>
    target.kind !== 'files' ||
    principalId !== sharing.currentUserPrincipalId ||
    (await askConfirm({
      title: t('share.self.title'),
      message: t('share.self.message'),
      confirm: t('share.self.confirm'),
      danger: true,
    }))
  return (
    <Dialog title={t(SHARE_TITLE[target.kind], { name: target.name })} onClose={onClose} wide>
      <section class="share-dialog">
        {target.kind === 'files' ? <p class="muted">{t('share.filesHint')}</p> : null}
        <h3>{t('share.people')}</h3>
        {entries === null ? (
          <p class="muted">{t('loading')}</p>
        ) : entries.length === 0 ? (
          <p class="muted">{hidden ? t('share.hidden') : t('share.empty')}</p>
        ) : (
          <ul class="share-list" aria-label={t('share.people')}>
            {entries.map((e) => (
              <li key={e.principalId} data-principal={e.principalId}>
                <span class="name">{e.label}</span>
                <select
                  aria-label={t('share.accessFor', { name: e.label })}
                  value={e.level.id}
                  disabled={busy}
                  onChange={async (ev) => {
                    const rights = rightsOf(ev.currentTarget.value)
                    if (rights && (await mayLoseAccess(e.principalId)))
                      void run(
                        () => sharing.share(target.kind, target.accountId, target.id, e.principalId, rights),
                        target.kind === 'files' && e.principalId === sharing.currentUserPrincipalId && !rights.mayShare,
                      )
                    else void reload()
                  }}
                >
                  {e.level.id === 'custom' ? <option value="custom">{e.level.label}</option> : null}
                  {SHARE_LEVELS[target.kind].map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  class="link"
                  aria-label={t('share.removeLabel', { name: e.label })}
                  disabled={busy}
                  onClick={async () => {
                    if (await mayLoseAccess(e.principalId))
                      await run(
                        () => sharing.share(target.kind, target.accountId, target.id, e.principalId, null),
                        target.kind === 'files' && e.principalId === sharing.currentUserPrincipalId,
                      )
                  }}
                >
                  {t('remove')}
                </button>
              </li>
            ))}
          </ul>
        )}
        <h3>{t('share.add')}</h3>
        <div class="share-add">
          <input
            type="search"
            aria-label={t('share.find')}
            placeholder={t('share.findPlaceholder')}
            value={query}
            onInput={(e) => setQuery(e.currentTarget.value)}
          />
          <select aria-label={t('share.level')} value={level} onChange={(e) => setLevel(e.currentTarget.value)}>
            {SHARE_LEVELS[target.kind].map((l) => (
              <option key={l.id} value={l.id}>
                {l.label}
              </option>
            ))}
          </select>
        </div>
        <SearchHint query={query} />
        <ul class="share-found" aria-label={t('share.found')}>
          {found
            .filter((p) => !shared.has(p.id))
            .map((p) => (
              <li key={p.id}>
                <button type="button" class="link" disabled={busy} onClick={() => give(p)}>
                  {p.type === 'group' ? t('share.group', { name: principalLabel(p, p.id) }) : principalLabel(p, p.id)}
                </button>
              </li>
            ))}
        </ul>
        {error || searchError ? (
          <p class="error" role="alert">
            {error || searchError}
          </p>
        ) : null}
        <div class="form-foot">
          <button type="button" class="primary" onClick={onClose}>
            {t('share.done')}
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
  const t = useT(sharingText)
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        class="icon-btn folder-delete folder-share"
        title={t('share.button', { name: target.name })}
        onClick={() => setOpen(true)}
      >
        <Icon name="share" label={t('share.button', { name: target.name })} />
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
  nameOf = (item) => item.name,
}: {
  kind: ShareKind
  title: string
  items: (a: SharedAccount) => readonly T[]
  link: (a: SharedAccount, item: T) => string
  icon: (item: T) => string
  current: (a: SharedAccount, item: T) => boolean
  /** The item's own entries in its menu, before Hide. */
  actions?: (a: SharedAccount, item: T) => readonly MenuEntry[]
  /** How an item is named on screen. */
  nameOf?: (item: T) => string
}): JSX.Element | null {
  const { sharing, navigate, own } = useApp()
  const t = useT(sharingText)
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
                aria-label={managing === a.accountId ? t('shared.done') : t('shared.manageLabel', { name: label })}
                onClick={() => setManaging(managing === a.accountId ? null : a.accountId)}
              >
                {managing === a.accountId ? t('shared.done') : t('shared.manage')}
              </button>
            </div>
            <ul class="folders">
              {shown.map((x) => (
                <li
                  key={x.id}
                  class={`folder${current(a, x) ? ' current' : ''}`}
                  data-shared={x.name}
                  onContextMenu={contextMenu(nameOf(x), () => [
                    { label: t('shared.open'), icon: icon(x), run: () => navigate(link(a, x)) },
                    { label: t('shared.openTab'), run: () => openInNewTab(link(a, x)) },
                    {
                      label: t('shared.copyLink'),
                      run: () => copyText(linkTo(link(a, x)), own.notify.bind(own), 'Link'),
                    },
                    '-',
                    ...actions(a, x),
                    {
                      label: t('shared.hide'),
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
                      {t('shared.show', { name: nameOf(x) })}
                    </label>
                  ) : (
                    <button
                      type="button"
                      class="folder-link"
                      aria-current={current(a, x) ? 'page' : undefined}
                      onClick={() => navigate(link(a, x))}
                    >
                      <Icon name={icon(x)} />
                      <span class="name">{nameOf(x)}</span>
                      {'unreadThreads' in x && (x.unreadThreads as number) > 0 ? (
                        <span class="count">{x.unreadThreads as number}</span>
                      ) : null}
                    </button>
                  )}
                </li>
              ))}
              {shown.length === 0 ? <li class="muted small">{t('shared.nothing')}</li> : null}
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
  const t = useT(sharingText)
  const at = route.kind === 'mail' ? route.mailboxId : null
  const link = (a: SharedAccount, m: Mailbox) =>
    formatRoute({ kind: 'mail', mailboxId: m.id, search: '', thread: null, account: a.accountId })
  return (
    <SharedGroups
      kind="mailbox"
      title={t('shared.mail')}
      nameOf={folderLabel}
      items={(a) => a.mailboxes}
      link={link}
      icon={(m) => roleIcon(m.role)}
      current={(a, m) => route.account === a.accountId && at === m.id}
      actions={(a, m) => [
        m.myRights?.maySetSeen !== false && {
          label: t('shared.markRead'),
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
  const t = useT(sharingText)
  return (
    <SharedGroups
      kind="files"
      title={t('shared.files')}
      items={(a) => a.files}
      link={(a, f) => formatRoute({ kind: 'files', place: 'folder', folder: f.id, node: null, account: a.accountId })}
      icon={() => 'folder'}
      current={(a, f) => route.kind === 'files' && route.account === a.accountId && route.folder === f.id}
    />
  )
}

export function SharedCalendars({ route }: { route: Route }): JSX.Element | null {
  const t = useT(sharingText)
  return (
    <SharedGroups
      kind="calendar"
      title={t('shared.calendars')}
      items={(a) => a.calendars}
      link={(a) => formatRoute({ kind: 'calendar', view: 'week', date: '', account: a.accountId })}
      icon={() => 'calendar'}
      current={(a) => route.account === a.accountId}
    />
  )
}

export function SharedAddressBooks({ route }: { route: Route }): JSX.Element | null {
  const t = useT(sharingText)
  return (
    <SharedGroups
      kind="addressbook"
      title={t('shared.addressBooks')}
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
  const t = useT(sharingText)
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
        title={t('bell.title')}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon name="bell" label={t('bell.label', { count: notifications.length })} />
        <span class="count" aria-hidden="true">
          {notifications.length}
        </span>
      </button>
      {open ? (
        <Dialog title={t('notes.title')} onClose={() => setOpen(false)}>
          <ul class="share-notes">
            {notifications.map((n) => {
              const gone = n.newRights === null || !Object.values(n.newRights).some(Boolean)
              return (
                <li key={n.id}>
                  <span>{notificationText(n)}</span>{' '}
                  {gone ? null : (
                    <button type="button" class="link" onClick={() => report(show(n))}>
                      {t('notes.show')}
                    </button>
                  )}{' '}
                  <button type="button" class="link" onClick={() => report(sharing.dismiss([n.id]))}>
                    {t('notes.dismiss')}
                  </button>
                </li>
              )
            })}
          </ul>
          {notifications.length ? null : <p class="muted">{t('notes.empty')}</p>}
          <div class="form-foot">
            <button type="button" class="primary" onClick={() => setOpen(false)}>
              {t('notes.close')}
            </button>
          </div>
        </Dialog>
      ) : null}
    </>
  )
}

const KINDS = [
  ['mailbox', 'kind.mailbox'],
  ['calendar', 'kind.calendar'],
  ['addressbook', 'kind.addressbook'],
] as const

/** Settings > Delegation: who may use the user's mail, calendars and contacts, and send for them. */
export function DelegationSettings(): JSX.Element {
  const { sharing, model } = useApp()
  const t = useT(sharingText)
  // the session (and with it `mayDelegate` and the own account) is known once the mail model has started
  const started = useStore(model.store, (s) => s.status === 'ready')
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
    if (started) load().catch((err) => setError(errorText(err)))
  }, [started])
  if (!started) return <p class="muted">{t('loading')}</p>
  if (!sharing.mayDelegate) return <p>{t('delegation.unavailable')}</p>
  return (
    <div class="delegation">
      <h2>{t('delegation.title')}</h2>
      <p class="muted">{t('delegation.intro')}</p>
      {error ? (
        <p class="error" role="alert">
          {error}
        </p>
      ) : null}
      {list === null ? (
        <p class="muted">{t('loading')}</p>
      ) : list.length === 0 ? (
        <p>{t('delegation.none')}</p>
      ) : (
        <table class="delegates" aria-label={t('delegation.table')}>
          <thead>
            <tr>
              <th scope="col">{t('delegation.who')}</th>
              {KINDS.map(([k, label]) => (
                <th key={k} scope="col">
                  {t(label)}
                </th>
              ))}
              <th scope="col">{t('delegation.sending')}</th>
              <th scope="col">{t('delegation.actions')}</th>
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
                    {t('delegation.change', { name: d.label })}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p>
        <button type="button" class="primary" onClick={() => setEditing({ principal: null, d: null })}>
          {t('delegation.add')}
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
  const t = useT(sharingText)
  const [who, setWho] = useState<Principal | null>(initial.principal)
  const [query, setQuery] = useState('')
  const { found, error: searchError } = usePrincipalSearch(query, who === null)
  const [rights, setRights] = useState<Delegation['rights']>(
    initial.d?.rights ?? { mailbox: SHARE_LEVELS.mailbox[0]?.rights },
  )
  const [send, setSend] = useState<SendRight | null>(initial.d?.send ?? null)
  const [error, setError] = useState('')
  const save = async (remove = false): Promise<void> => {
    if (who === null) return
    if (!remove && initial.d === null && emptyGrant(rights, send)) return setError(t('delegate.empty'))
    setError('')
    try {
      await sharing.setDelegation(who.id, remove ? {} : rights, remove ? null : send)
      onSaved(t(remove ? 'delegate.removed' : 'delegate.saved', { name: principalLabel(who, who.id) }))
    } catch (err) {
      setError(errorText(err))
    }
  }
  const levels = useMemo(
    () => KINDS.map(([k, label]) => ({ k, label, current: levelOfLetters(k, rights[k]) })),
    [rights],
  )
  return (
    <Dialog
      title={who === null ? t('delegation.add') : t('delegate.title', { name: principalLabel(who, who.id) })}
      onClose={onClose}
    >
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
              aria-label={t('delegate.find')}
              placeholder={t('share.findPlaceholder')}
              value={query}
              onInput={(e) => setQuery(e.currentTarget.value)}
            />
            <SearchHint query={query} />
            <ul class="share-found" aria-label={t('delegate.people')}>
              {found
                .filter((p) => p.type === 'individual')
                .map((p) => (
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
            {t(label)}
            <select onChange={(e) => setRights({ ...rights, [k]: e.currentTarget.value || undefined })}>
              <option value="" selected={current.id === 'none'}>
                {t('delegate.noAccess')}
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
          {t('delegate.sending')}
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
        {error || searchError ? (
          <p class="error" role="alert">
            {error || searchError}
          </p>
        ) : null}
        <div class="form-foot">
          <button type="submit" class="primary" disabled={who === null}>
            {t('save')}
          </button>
          <button type="button" onClick={onClose}>
            {t('cancel')}
          </button>
          {initial.d !== null ? (
            <button type="button" class="danger push-right" onClick={() => save(true)}>
              {t('delegate.removeAccess')}
            </button>
          ) : null}
        </div>
      </form>
    </Dialog>
  )
}
