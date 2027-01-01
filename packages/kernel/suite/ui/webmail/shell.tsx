import type { JSX } from 'preact'
import type { RefObject } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { type AdminLinks, adminLinks } from '../../src/webmail/admin-link.ts'
import { emptyDraft } from '../../src/webmail/compose.ts'
import { canAddHere } from '../../src/webmail/files.ts'
import { formatRoute, type Route } from '../../src/webmail/routes.ts'
import { byRole } from '../../src/webmail/state/mailboxes.ts'
import { type Appearance, DENSITIES, PANES, THEMES } from '../../src/webmail/appearance.ts'
import { appearance, setAppearance } from './appearance.ts'
import { CHOICE_LABEL } from './appearance-labels.ts'
import { calendarQuery } from './calendar.tsx'
import { useApp, useShownFiles, useStore } from './hooks.ts'
import { pickFiles } from './files-ui.ts'
import { Icon } from './icons.tsx'
import { mailIndicator } from './mail-indicator.ts'
import { contextMenu, copyText, linkTo, type MenuEntry, openInNewTab, openMenu } from './menu.tsx'
import { useT } from './i18n.tsx'
import { ShareNotifications } from './sharing.tsx'
import { tabKeys } from './roving.ts'
import { palette } from './palette.i18n.ts'
import { shell } from './shell.i18n.ts'

export type Section = 'mail' | 'calendar' | 'contacts' | 'files'

interface AppLink {
  readonly section: Section
  readonly label: string
  readonly hash: string
}

function useApps(): AppLink[] {
  const { calendar, contacts, files } = useApp()
  const t = useT(shell)
  const apps: AppLink[] = [{ section: 'mail', label: t('app.mail'), hash: '#/' }]
  if (calendar.available) apps.push({ section: 'calendar', label: t('app.calendar'), hash: '#/calendar' })
  if (contacts.available) apps.push({ section: 'contacts', label: t('app.contacts'), hash: '#/contacts' })
  if (files.available) apps.push({ section: 'files', label: t('app.files'), hash: '#/files' })
  return apps
}

/** The Inbox's unread conversations for the Mail entry of the switcher; the model keeps syncing in every app. */
function useMailIndicator(section: Section): ReturnType<typeof mailIndicator> {
  const { model } = useApp()
  useT(shell)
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
  const t = useT(shell)
  const apps = useApps()
  const mail = useMailIndicator(section)
  return (
    <nav class="rail" aria-label={t('rail.label')}>
      <img class="rail-logo" src="./favicon.svg" alt={config.title} width={30} height={30} />
      <div class="rail-apps" role="tablist" aria-orientation="vertical" onKeyDown={(e) => tabKeys(e, 'vertical')}>
        {apps.map((a) => (
          <button
            key={a.section}
            type="button"
            role="tab"
            tabIndex={a.section === (apps.some((x) => x.section === section) ? section : apps[0]?.section) ? 0 : -1}
            aria-selected={a.section === section}
            aria-label={a.section === 'mail' && mail !== null ? `${a.label}, ${mail.label}` : undefined}
            class={`rail-app${a.section === section ? ' current' : ''}`}
            onClick={() => {
              navigate(a.hash)
              onPick()
            }}
            onContextMenu={contextMenu(a.label, () => [
              { label: t('rail.open', { app: a.label }), icon: a.section, run: () => navigate(a.hash) },
              { label: t('rail.openNewTab'), run: () => openInNewTab(a.hash) },
              {
                label: t('rail.copyLink'),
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
        title={collapsed ? t('sidebar.show') : t('sidebar.hide')}
        onClick={onCollapse}
      >
        <Icon name="sidebar" label={collapsed ? t('sidebar.show') : t('sidebar.hide')} />
      </button>
    </nav>
  )
}

/** Compose in the top bar, for phones: the sidebar's Compose is in the closed drawer there. */
function ComposeButton(): JSX.Element {
  const { model, compose } = useApp()
  const t = useT(shell)
  const identities = useStore(model.store, (s) => s.identities)
  return (
    <button
      type="button"
      class="icon-btn top-compose"
      title={t('compose.title', { key: 'c' })}
      onClick={() => compose(emptyDraft(identities[0]))}
    >
      <Icon name="compose" label={t('compose.label')} />
    </button>
  )
}

const PLACEHOLDER = {
  mail: 'search.mail',
  calendar: 'search.calendar',
  contacts: 'search.contacts',
  files: 'search.files',
} as const satisfies Readonly<Record<Section, string>>

/** New in Files, for phones: the sidebar's New button is in the closed drawer there. */
function NewButton({ account }: { account: Route['account'] }): JSX.Element | null {
  const files = useShownFiles(account)
  const t = useT(shell)
  const place = useStore(files.store, (s) => s.place)
  const folder = useStore(files.store, (s) => s.folder)
  const canAdd = canAddHere(place, folder, files.limits)
  return (
    <button
      type="button"
      class="icon-btn top-new"
      aria-haspopup="menu"
      title={t('new.label')}
      disabled={!canAdd}
      onClick={(e) =>
        dropdown(e, t('new.label'), [
          { label: t('new.upload'), icon: 'upload', run: () => pickFiles() },
          { label: t('new.folder'), icon: 'newfolder', run: () => files.setRenaming('new-folder') },
        ])
      }
    >
      <Icon name="plus" label={t('new.label')} />
    </button>
  )
}

/** The menu entries that choose one value of a preference: a heading, then a checked item for each value. */
function choices<K extends keyof typeof CHOICE_LABEL>(
  heading: string,
  key: K,
  values: readonly Appearance[K][],
  label: (value: Appearance[K]) => string,
): MenuEntry[] {
  return [
    { label: heading, disabled: true },
    ...values.map((value) => ({
      label: label(value),
      checked: appearance.get()[key] === value,
      run: () => setAppearance({ [key]: value }),
    })),
  ]
}

/** The quick appearance menu: the preferences one changes often, and the way to the rest. */
function AppearanceButton(): JSX.Element {
  const { navigate } = useApp()
  const t = useT(shell)
  return (
    <button
      type="button"
      class="icon-btn appearance-btn"
      aria-haspopup="menu"
      title={t('appearance.quick')}
      onClick={(e) =>
        dropdown(e, t('appearance.quick'), [
          ...choices(t('appearance.theme'), 'theme', THEMES, (v) => t(CHOICE_LABEL.theme[v])),
          '-',
          ...choices(t('appearance.density'), 'density', DENSITIES, (v) => t(CHOICE_LABEL.density[v])),
          '-',
          ...choices(t('appearance.pane'), 'pane', PANES, (v) => t(CHOICE_LABEL.pane[v])),
          '-',
          { label: t('appearance.all'), icon: 'settings', run: () => navigate('#/settings/appearance') },
        ])
      }
    >
      <Icon name="appearance" label={t('appearance.quick')} />
    </button>
  )
}

/** The top bar: the app's name (a switcher), search scoped to the app, then help, notices, settings and account. */
export function TopBar({
  route,
  section,
  search,
  onHelp,
  onPalette,
  onSignOut,
  onNav,
  contactsStore,
}: {
  route: Route
  section: Section
  search: RefObject<HTMLInputElement | null>
  onHelp: () => void
  onPalette: () => void
  onSignOut: () => void
  onNav: () => void
  /** The contacts on screen (the user's, or a shared account's). */
  contactsStore: { search: string; show: (q: string) => void }
}): JSX.Element {
  const { navigate, auth, config } = useApp()
  const t = useT(shell)
  const tp = useT(palette)
  const apps = useApps()
  const mail = useMailIndicator(section)
  const name = apps.find((a) => a.section === section)?.label ?? t('app.mail')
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
  const waiting = todo > 0 ? t('tasks.waiting', { count: todo }) : ''
  return (
    <header class="topbar">
      <button
        type="button"
        class="icon-btn menu"
        title={t('nav.folders')}
        aria-label={mail === null ? undefined : t('nav.foldersUnread', { unread: mail.label })}
        onClick={onNav}
      >
        <Icon name="menu" label={t('nav.folders')} />
        {mail === null ? null : <UnreadPill text={mail.text} />}
      </button>
      <button
        type="button"
        class="app-name"
        aria-haspopup="menu"
        onClick={(e) =>
          dropdown(
            e,
            t('rail.label'),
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
      {section === 'files' ? <NewButton account={route.account} /> : null}
      <div class="top-actions">
        <button type="button" class="icon-btn" title={t('help.title', { key: '?' })} onClick={onHelp}>
          <Icon name="help" label={t('help.label')} />
        </button>
        <ShareNotifications />
        <AppearanceButton />
        <button type="button" class="icon-btn" title={t('settings.label')} onClick={() => navigate('#/settings')}>
          <Icon name="settings" label={t('settings.label')} />
        </button>
        <button
          type="button"
          class="account"
          aria-haspopup="menu"
          aria-label={waiting ? t('account.labelTasks', { user, tasks: waiting }) : t('account.label', { user })}
          title={user}
          onClick={(e) =>
            dropdown(e, t('account.menu'), [
              { label: user, icon: 'contacts', disabled: true },
              '-',
              { label: t('settings.label'), icon: 'settings', run: () => navigate('#/settings') },
              { label: tp('title'), icon: 'search', hint: 'Ctrl+K', run: onPalette },
              { label: t('help.label'), icon: 'help', hint: '?', run: onHelp },
              {
                label: t('menu.appearance'),
                items: THEMES.map((value) => ({
                  label: t(CHOICE_LABEL.theme[value]),
                  checked: appearance.get().theme === value,
                  run: () => setAppearance({ theme: value }),
                })),
              },
              links !== null && {
                label: t('menu.security'),
                icon: 'lock',
                run: () => location.assign(links.account),
              },
              admin !== null && {
                label: t('menu.admin'),
                icon: 'external',
                run: () => location.assign(admin),
                ...(todo > 0 ? { badge: { count: todo, label: waiting } } : {}),
              },
              '-',
              { label: t('menu.signOut'), icon: 'logout', run: onSignOut },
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
  const { model } = useApp()
  const files = useShownFiles(route.account)
  const t = useT(shell)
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
  const label = t(PLACEHOLDER[section])
  return (
    <form class="search" onSubmit={(e) => e.preventDefault()}>
      <Icon name="search" />
      <input
        ref={input}
        type="search"
        aria-label={label}
        placeholder={route.kind === 'settings' ? t('search.mail') : label}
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
