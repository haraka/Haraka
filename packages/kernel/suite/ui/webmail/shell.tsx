import type { JSX } from 'preact'
import type { RefObject } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { type AdminLinks, adminLinks } from '../../src/webmail/admin-link.ts'
import { emptyDraft } from '../../src/webmail/compose.ts'
import { formatRoute, type Route } from '../../src/webmail/routes.ts'
import { byRole } from '../../src/webmail/state/mailboxes.ts'
import { calendarQuery } from './calendar.tsx'
import { useApp, useStore } from './hooks.ts'
import { pickFiles } from './files-ui.ts'
import { Icon } from './icons.tsx'
import { mailIndicator } from './mail-indicator.ts'
import { contextMenu, copyText, linkTo, type MenuEntry, openInNewTab, openMenu } from './menu.tsx'
import { ShareNotifications } from './sharing.tsx'
import { getTheme, setTheme, type Theme } from './theme.ts'

export type Section = 'mail' | 'calendar' | 'contacts' | 'files'

interface AppLink {
  readonly section: Section
  readonly label: string
  readonly hash: string
}

function useApps(): AppLink[] {
  const { calendar, contacts, files } = useApp()
  const apps: AppLink[] = [{ section: 'mail', label: 'Mail', hash: '#/' }]
  if (calendar.available) apps.push({ section: 'calendar', label: 'Calendar', hash: '#/calendar' })
  if (contacts.available) apps.push({ section: 'contacts', label: 'Contacts', hash: '#/contacts' })
  if (files.available) apps.push({ section: 'files', label: 'Files', hash: '#/files' })
  return apps
}

/** The Inbox's unread conversations for the Mail entry of the switcher; the model keeps syncing in every app. */
function useMailIndicator(section: Section): ReturnType<typeof mailIndicator> {
  const { model } = useApp()
  const unread = useStore(model.store, (s) => byRole(s.mailboxes, 'inbox')?.unreadThreads ?? 0)
  return mailIndicator(unread, section === 'mail')
}

function UnreadPill({ text }: { text: string }): JSX.Element {
  return (
    <span class="app-unread" aria-hidden="true">
      {text}
    </span>
  )
}

/** Opens a menu below a button (a dropdown), focused on its first item when opened from the keyboard. */
export function dropdown(e: MouseEvent, label: string, items: readonly MenuEntry[]): void {
  const el = e.currentTarget as HTMLElement
  const r = el.getBoundingClientRect()
  openMenu(items, { x: r.left, y: r.bottom + 4 }, { label, invoker: el, keyboard: e.detail === 0 })
}

/** The apps, as icons down the left edge; the sidebar toggle at the bottom. */
export function Rail({
  section,
  onPick,
  collapsed,
  onCollapse,
}: {
  section: Section
  onPick: () => void
  collapsed: boolean
  onCollapse: () => void
}): JSX.Element {
  const { navigate, own, config } = useApp()
  const apps = useApps()
  const mail = useMailIndicator(section)
  return (
    <nav class="rail" aria-label="Apps">
      <img class="rail-logo" src="./favicon.svg" alt={config.title} width={30} height={30} />
      <div class="rail-apps" role="tablist" aria-orientation="vertical">
        {apps.map((a) => (
          <button
            key={a.section}
            type="button"
            role="tab"
            aria-selected={a.section === section}
            aria-label={a.section === 'mail' && mail !== null ? `${a.label}, ${mail.label}` : undefined}
            class={`rail-app${a.section === section ? ' current' : ''}`}
            onClick={() => {
              navigate(a.hash)
              onPick()
            }}
            onContextMenu={contextMenu(a.label, () => [
              { label: `Open ${a.label}`, icon: a.section, run: () => navigate(a.hash) },
              { label: 'Open in new tab', run: () => openInNewTab(a.hash) },
              {
                label: 'Copy link',
                run: () => copyText(linkTo(a.hash), own.notify.bind(own), 'Link'),
              },
            ])}
          >
            <Icon name={a.section} />
            <span>{a.label}</span>
            {a.section === 'mail' && mail !== null ? <UnreadPill text={mail.text} /> : null}
          </button>
        ))}
      </div>
      <button
        type="button"
        class="icon-btn rail-collapse"
        aria-pressed={collapsed}
        title={collapsed ? 'Show the sidebar' : 'Hide the sidebar'}
        onClick={onCollapse}
      >
        <Icon name="sidebar" label={collapsed ? 'Show the sidebar' : 'Hide the sidebar'} />
      </button>
    </nav>
  )
}

/** Compose in the top bar, for phones: the sidebar's Compose is in the closed drawer there. */
function ComposeButton(): JSX.Element {
  const { model, compose } = useApp()
  const identities = useStore(model.store, (s) => s.identities)
  return (
    <button
      type="button"
      class="icon-btn top-compose"
      title="Compose (c)"
      onClick={() => compose(emptyDraft(identities[0]))}
    >
      <Icon name="compose" label="Compose" />
    </button>
  )
}

const PLACEHOLDER: Readonly<Record<Section, string>> = {
  mail: 'Search mail',
  calendar: 'Search calendar',
  contacts: 'Search contacts',
  files: 'Search files',
}

/** New in Files, for phones: the sidebar's New button is in the closed drawer there. */
function NewButton(): JSX.Element | null {
  const { files } = useApp()
  const place = useStore(files.store, (s) => s.place)
  const folder = useStore(files.store, (s) => s.folder)
  const canAdd =
    place.kind === 'folder' &&
    (place.id === null ? files.limits.mayCreateTopLevelFileNode : folder?.mayAddChildren === true)
  return (
    <button
      type="button"
      class="icon-btn top-new"
      aria-haspopup="menu"
      title="New"
      disabled={!canAdd}
      onClick={(e) =>
        dropdown(e, 'New', [
          { label: 'Upload files', icon: 'upload', run: () => pickFiles() },
          { label: 'New folder', icon: 'newfolder', run: () => files.setRenaming('new-folder') },
        ])
      }
    >
      <Icon name="plus" label="New" />
    </button>
  )
}

/** The top bar: the app's name (a switcher), search scoped to the app, then help, notices, settings and account. */
export function TopBar({
  route,
  section,
  search,
  onHelp,
  onSignOut,
  onNav,
  contactsStore,
}: {
  route: Route
  section: Section
  search: RefObject<HTMLInputElement | null>
  onHelp: () => void
  onSignOut: () => void
  onNav: () => void
  /** The contacts on screen (the user's, or a shared account's). */
  contactsStore: { search: string; show: (q: string) => void }
}): JSX.Element {
  const { navigate, auth, config } = useApp()
  const apps = useApps()
  const mail = useMailIndicator(section)
  const name = apps.find((a) => a.section === section)?.label ?? 'Mail'
  const user = auth.current?.username ?? ''
  const [links, setLinks] = useState<AdminLinks | null>(null)
  useEffect(() => {
    void adminLinks(config.adminUrl).then(setLinks)
  }, [config.adminUrl])
  const admin = links?.admin ?? null
  // read on load and on every navigation; an admin who stays on one screen sees a change on the next move
  const readTodo = links?.todo ?? null
  const [todo, setTodo] = useState(0)
  useEffect(() => {
    if (readTodo === null) return
    let live = true
    readTodo().then((n) => live && setTodo(n ?? 0))
    return () => {
      live = false
    }
  }, [readTodo, route])
  const waiting = todo > 0 ? `${todo} task${todo === 1 ? '' : 's'} waiting in the admin panel` : ''
  const theme = (t: Theme, label: string): MenuEntry => ({ label, checked: getTheme() === t, run: () => setTheme(t) })
  return (
    <header class="topbar">
      <button
        type="button"
        class="icon-btn menu"
        title="Folders"
        aria-label={mail === null ? undefined : `Folders, ${mail.label} in Mail`}
        onClick={onNav}
      >
        <Icon name="menu" label="Folders" />
        {mail === null ? null : <UnreadPill text={mail.text} />}
      </button>
      <button
        type="button"
        class="app-name"
        aria-haspopup="menu"
        onClick={(e) =>
          dropdown(
            e,
            'Apps',
            apps.map((a) => ({
              label: a.label,
              icon: a.section,
              checked: a.section === section,
              run: () => navigate(a.hash),
              ...(a.section === 'mail' && mail !== null ? { badge: { count: mail.text, label: mail.label } } : {}),
            })),
          )
        }
      >
        {name} <Icon name="down" />
        {mail === null ? null : <UnreadPill text={mail.text} />}
      </button>
      <SearchBox route={route} section={section} input={search} contacts={contactsStore} />
      {section === 'mail' ? <ComposeButton /> : null}
      {section === 'files' ? <NewButton /> : null}
      <div class="top-actions">
        <button type="button" class="icon-btn" title="Keyboard shortcuts (?)" onClick={onHelp}>
          <Icon name="help" label="Keyboard shortcuts" />
        </button>
        <ShareNotifications />
        <button type="button" class="icon-btn" title="Settings" onClick={() => navigate('#/settings')}>
          <Icon name="settings" label="Settings" />
        </button>
        <button
          type="button"
          class="account"
          aria-haspopup="menu"
          aria-label={`Account ${user}${waiting ? `, ${waiting}` : ''}`}
          title={user}
          onClick={(e) =>
            dropdown(e, 'Account', [
              { label: user, icon: 'contacts', disabled: true },
              '-',
              { label: 'Settings', icon: 'settings', run: () => navigate('#/settings') },
              { label: 'Keyboard shortcuts', icon: 'help', hint: '?', run: onHelp },
              {
                label: 'Appearance',
                items: [theme('system', 'Match the system'), theme('light', 'Light'), theme('dark', 'Dark')],
              },
              links !== null && {
                label: 'Account & security',
                icon: 'lock',
                run: () => location.assign(links.account),
              },
              admin !== null && {
                label: 'Admin panel',
                icon: 'external',
                run: () => location.assign(admin),
                ...(todo > 0 ? { badge: { count: todo, label: waiting } } : {}),
              },
              '-',
              { label: 'Sign out', icon: 'logout', run: onSignOut },
            ])
          }
        >
          {(user[0] ?? '?').toUpperCase()}
          {todo > 0 ? <span class="todo-dot" aria-hidden="true" /> : null}
        </button>
      </div>
    </header>
  )
}

/**
 * Search for the app on screen: mail as you type (the route keeps the query), contacts by the server's text filter,
 * calendar events by the server's text filter.
 */
function SearchBox({
  route,
  section,
  input,
  contacts,
}: {
  route: Route
  section: Section
  input: RefObject<HTMLInputElement | null>
  contacts: { search: string; show: (q: string) => void }
}): JSX.Element {
  const { model, files } = useApp()
  const view = useStore(model.store, (s) => s.view)
  const calendarQ = useStore(calendarQuery, (s) => s.q)
  const filesQ = useStore(files.store, (s) => s.options.filter)
  const shown =
    section === 'mail'
      ? view.search
      : section === 'contacts'
        ? contacts.search
        : section === 'files'
          ? filesQ
          : calendarQ
  const [query, setQuery] = useState(shown)
  const [focused, setFocused] = useState(false)
  useEffect(() => setQuery(shown), [shown, section])
  const typing = useRef<ReturnType<typeof setTimeout>>(undefined)
  const run = (q: string): void => {
    if (section === 'mail') {
      // replaceState keeps one history entry per search
      const hash = formatRoute({ kind: 'mail', mailboxId: model.state.view.mailboxId, search: q.trim(), thread: null })
      history.replaceState(null, '', hash)
      dispatchEvent(new HashChangeEvent('hashchange'))
    } else if (section === 'contacts') contacts.show(q)
    else if (section === 'files') files.setFilter(q.trim()).catch(() => {})
    else calendarQuery.set({ q: q.trim() })
  }
  const onSearch = (q: string, now = false): void => {
    setQuery(q)
    clearTimeout(typing.current)
    // search as you type: each pause runs the query
    if (now) run(q)
    else typing.current = setTimeout(() => run(q), 200)
  }
  useEffect(() => () => clearTimeout(typing.current), [section])
  const label = PLACEHOLDER[section]
  return (
    <form class="search" onSubmit={(e) => e.preventDefault()}>
      <Icon name="search" />
      <input
        ref={input}
        type="search"
        aria-label={label}
        placeholder={route.kind === 'settings' ? 'Search mail' : label}
        value={query}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onInput={(e) => onSearch(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') onSearch(e.currentTarget.value, true)
          if (e.key === 'Escape' && section !== 'mail' && query) {
            e.stopPropagation()
            onSearch('', true)
          }
        }}
      />
      {!focused && query === '' ? (
        <span class="search-kbd" aria-hidden="true">
          /
        </span>
      ) : null}
    </form>
  )
}

export const sectionOf = (route: Route): Section =>
  route.kind === 'calendar' || route.kind === 'contacts' || route.kind === 'files' ? route.kind : 'mail'
