import type { JSX } from 'preact'
import { useEffect, useMemo, useState } from 'preact/hooks'
import { type DomainStatus, dnsCounts } from '../../src/admin-ui/dns-status.ts'
import { allowed, home, type Section, sections, pendingBadge } from '../../src/admin-ui/nav.ts'
import { adminNav } from '../../src/admin-ui/nav.i18n.ts'
import { formatRoute, parseRoute, type Route, type View as SectionView } from '../../src/admin-ui/routes.ts'
import type { BlocklistStatus } from '../../src/admin-ui/onboard.ts'
import type { AdminSession } from '../../src/admin-ui/session.ts'
import type { TodoCounts } from '../../src/admin-ui/todo.ts'
import { webmailLink } from '../../src/admin-ui/webmail-link.ts'
import { AccountDetail, Accounts } from './accounts.tsx'
import { Aliases } from './aliases.tsx'
import { Bans } from './bans.tsx'
import { BlocklistBanner } from './blocklists.tsx'
import { BulkQueue } from './bulk.tsx'
import { Certificates } from './certificates.tsx'
import { Dashboard } from './dashboard.tsx'
import { DnsBanner } from './dns-banner.tsx'
import { DomainDmarc } from './dmarc.tsx'
import { DomainDetail, Domains, DomainWizard } from './domains.tsx'
import { Egress, Shaping } from './egress.tsx'
import { GroupDetail, Groups } from './groups.tsx'
import { adminCore } from './core.i18n.ts'
import { type AppContext, Ctx, useApp, useStore } from './hooks.ts'
import { useT } from './i18n.tsx'
import { Icon, type IconName } from './icons.tsx'
import { Login, TotpStep } from './login.tsx'
import { HeldPost } from './mailing-list.tsx'
import { Me } from './me.tsx'
import { Queue, QueueDetail } from './queue.tsx'
import { Retention } from './retention.tsx'
import { Suppression } from './suppression.tsx'
import { Tenants } from './tenants.tsx'
import { getTheme, nextTheme, setTheme, type Theme } from './theme.ts'

const NAV_GROUPS: readonly {
  readonly id: 'overview' | 'directory' | 'operations' | 'account'
  readonly views: readonly SectionView[]
}[] = [
  { id: 'overview', views: ['dashboard'] },
  { id: 'directory', views: ['domains', 'accounts', 'groups', 'aliases', 'tenants'] },
  {
    id: 'operations',
    views: ['queue', 'bulk', 'egress', 'shaping', 'bans', 'certificates', 'retention', 'suppression'],
  },
  { id: 'account', views: ['me'] },
]

const NAV_GROUP_LABEL = {
  overview: 'nav.overview',
  directory: 'nav.directory',
  operations: 'nav.operations',
  account: 'nav.account',
} as const

const THEME_LABEL: Readonly<Record<Theme, 'theme.system' | 'theme.light' | 'theme.dark'>> = {
  system: 'theme.system',
  light: 'theme.light',
  dark: 'theme.dark',
}

const THEME_ICON: Readonly<Record<Theme, IconName>> = {
  system: 'monitor',
  light: 'sun',
  dark: 'moon',
}

/**
 * How often the shell re-reads the DNS status, the blocklists and the to-do counts while open; all also re-read on
 * navigation.
 */
const STATUS_REFRESH_MS = 5 * 60_000

function initials(name: string): string {
  const clean = name.trim()
  if (!clean) return '?'
  const parts = clean.split(/[\s.@_-]+/).filter(Boolean)
  if (parts.length >= 2) return `${parts[0]?.[0] ?? ''}${parts[1]?.[0] ?? ''}`.toUpperCase()
  return clean.slice(0, 2).toUpperCase()
}

export function Root({
  session,
  title,
  webmailUrl,
}: {
  session: AdminSession
  title: string
  webmailUrl: string
}): JSX.Element {
  const t = useT(adminCore)
  const status = useStore(session.store, (s) => s.status)
  const state = session.store.get()
  if (status === 'loading') return <div class="boot">{t('boot.loading')}</div>
  if (status === 'signed-out') return <Login session={session} title={title} />
  if (status === 'totp') return <TotpStep session={session} title={title} />
  return <Shell key={state.principal?.id} session={session} title={title} webmailUrl={webmailUrl} />
}

/** A `#main` hash is not a route: the router would read it as an unknown view and open the home view. */
function skipToMain(e: Event): void {
  e.preventDefault()
  document.getElementById('main')?.focus()
}

function useRoute(): Route | null {
  const [hash, setHash] = useState(location.hash)
  useEffect(() => {
    const on = () => setHash(location.hash)
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  return parseRoute(hash)
}

function Shell({
  session,
  title,
  webmailUrl,
}: {
  session: AdminSession
  title: string
  webmailUrl: string
}): JSX.Element {
  const t = useT(adminCore)
  const principal = useStore(session.store, (s) => s.principal)
  const access = useStore(session.store, (s) => s.access)
  const route = useRoute()
  const [menu, setMenu] = useState(false)
  const [notice, setNotice] = useState('')
  const [theme, setThemeState] = useState<Theme>(() => getTheme())
  const [dns, setDns] = useState<readonly DomainStatus[] | null>(null)
  const [todo, setTodo] = useState<TodoCounts | null>(null)
  const [blocklists, setBlocklists] = useState<BlocklistStatus | null>(null)
  const [statusTick, setStatusTick] = useState(0)
  const [webmail, setWebmail] = useState<string | null>(null)
  useEffect(() => {
    void webmailLink(webmailUrl).then(setWebmail)
  }, [webmailUrl])
  const watchesStatus = access !== null && (access.operator || access.tenantAdmin)
  useEffect(() => {
    if (!watchesStatus) return
    let live = true
    session.onboard.dnsStatus().then(
      (d) => live && setDns(d),
      () => {},
    )
    return () => {
      live = false
    }
  }, [session, watchesStatus, route?.view, route?.id, statusTick])
  useEffect(() => {
    if (!watchesStatus) return
    let live = true
    session.todo.counts().then(
      (t) => live && setTodo(t),
      () => {},
    )
    return () => {
      live = false
    }
  }, [session, watchesStatus, route?.view, route?.id, route?.sub, route?.item, statusTick])
  const operator = access?.operator === true
  useEffect(() => {
    if (!operator) return
    let live = true
    session.onboard.blocklists().then(
      (b) => live && setBlocklists(b),
      () => {},
    )
    return () => {
      live = false
    }
  }, [session, operator, route?.view, statusTick])
  useEffect(() => {
    if (!watchesStatus) return
    const timer = setInterval(() => setStatusTick((n) => n + 1), STATUS_REFRESH_MS)
    return () => clearInterval(timer)
  }, [watchesStatus])
  const ctx = useMemo<AppContext | null>(
    () =>
      access === null
        ? null
        : {
            session,
            access,
            now: () => Date.now(),
            navigate: (hash) => {
              location.hash = hash
            },
            notify: (message) => {
              setNotice(message)
              setTimeout(() => setNotice((n) => (n === message ? '' : n)), 4000)
            },
            dns,
            todo,
            reloadStatus: () => setStatusTick((n) => n + 1),
          },
    [session, access, dns, todo],
  )
  const view = route?.view
  useEffect(() => {
    setMenu(false)
    document.getElementById('page-title')?.focus()
  }, [view, route?.id, route?.sub])
  useEffect(() => {
    if (!menu) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [menu])
  if (ctx === null || principal === null) return <div class="boot">{t('boot.loading')}</div>
  const effective: Route = route ?? { view: home(ctx.access), id: null, sub: null, item: null }
  const nav = sections(ctx.access)
  const byView = new Map<SectionView, Section>(nav.map((s) => [s.view, s]))
  const groups = NAV_GROUPS.map((g) => ({
    ...g,
    label: t(NAV_GROUP_LABEL[g.id]),
    items: g.views.map((v) => byView.get(v)).filter((s): s is Section => s !== undefined),
  })).filter((g) => g.items.length > 0)
  const displayName = principal.displayName ?? principal.name
  const themeLabel = t(THEME_LABEL[theme])
  const cycleTheme = () => {
    const next = nextTheme(theme)
    setTheme(next)
    setThemeState(next)
  }
  return (
    <Ctx.Provider value={ctx}>
      <div class="shell" data-menu={menu ? 'open' : 'closed'}>
        {/* biome-ignore lint/a11y/useValidAnchor: a skip link is an anchor to the main area; the handler keeps the route */}
        <a class="skip" href="#main" onClick={skipToMain}>
          {t('shell.skip')}
        </a>
        <header class="topbar">
          <div class="topbar-start">
            <button
              type="button"
              class="ghost icon-btn menu-button"
              aria-label={t('shell.menu')}
              aria-expanded={menu}
              aria-controls="nav"
              onClick={() => setMenu(!menu)}
            >
              <Icon name={menu ? 'close' : 'menu'} />
            </button>
            <a class="brand" href={formatRoute({ view: home(ctx.access) })}>
              <img class="brand-mark" src="./favicon.svg" alt="" width={24} height={24} />
              <span class="brand-name">{title}</span>
            </a>
          </div>
          <div class="topbar-end">
            <button
              type="button"
              class="ghost icon-btn"
              aria-label={themeLabel}
              title={themeLabel}
              onClick={cycleTheme}
            >
              <Icon name={THEME_ICON[theme]} />
            </button>
            <span class="who" title={principal.name}>
              <span class="avatar" aria-hidden="true">
                {initials(displayName)}
              </span>
              <span class="who-name">{displayName}</span>
            </span>
            {webmail !== null ? (
              <a class="button ghost small" href={webmail} title={t('shell.webmail')}>
                <Icon name="mail" />
                <span class="topbar-label">{t('shell.webmail')}</span>
              </a>
            ) : null}
            <button
              type="button"
              class="ghost small"
              aria-label={t('shell.signOut')}
              title={t('shell.signOut')}
              onClick={() => session.signOut()}
            >
              <Icon name="logout" />
              <span class="signout-label">{t('shell.signOut')}</span>
            </button>
          </div>
        </header>
        <div class="nav-backdrop" aria-hidden="true" onClick={() => setMenu(false)} />
        <nav id="nav" class="nav" aria-label={t('nav.sections')}>
          {groups.map((g) => (
            <div key={g.id} class="nav-group">
              <div class="nav-label" aria-hidden="true">
                {g.label}
              </div>
              <ul>
                {g.items.map((s) => (
                  <li key={s.view}>
                    <a
                      href={formatRoute({ view: s.view })}
                      aria-current={effective.view === s.view ? 'page' : undefined}
                    >
                      <Icon name={s.view} />
                      <span>{s.label}</span>
                      <NavBadge view={s.view} todo={todo} dns={dns} />
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
        <main id="main" class="main" tabIndex={-1}>
          {dns ? <DnsBanner dns={dns} operator={ctx.access.operator} /> : null}
          {blocklists ? <BlocklistBanner status={blocklists} /> : null}
          {allowed(effective.view, ctx.access) ? (
            <View route={effective} />
          ) : (
            <section class="page">
              <header class="page-head">
                <h1 id="page-title" tabIndex={-1}>
                  {t('shell.unavailable')}
                </h1>
              </header>
              <div class="card">
                <p class="muted">{t('shell.noAccess')}</p>
              </div>
            </section>
          )}
        </main>
        <div class="toast" role="status" aria-live="polite">
          {notice}
        </div>
      </div>
    </Ctx.Provider>
  )
}

/**
 * A section's to-do count in red (`GET /api/v1/todo`); Domains also shows the DNS status' advice in amber while no
 * domain fails.
 */
function NavBadge({
  view,
  todo,
  dns,
}: {
  view: SectionView
  todo: TodoCounts | null
  dns: readonly DomainStatus[] | null
}): JSX.Element | null {
  const pending = todo === null ? null : pendingBadge(view, todo)
  if (pending !== null) return <NavCount kind="error" count={pending.count} label={pending.label} />
  if (view !== 'domains') return null
  return <DnsNavBadge dns={dns} />
}

function DnsNavBadge({ dns }: { dns: readonly DomainStatus[] | null }): JSX.Element | null {
  if (dns === null) return null
  useT(adminNav)
  const { failing, warning } = dnsCounts(dns)
  if (failing + warning === 0) return null
  const count = failing || warning
  const label = adminNav.t(failing ? 'badge.dns' : 'badge.dnsWarnings', { count })
  return <NavCount kind={failing ? 'error' : 'warn'} count={count} label={label} />
}

/** The count is drawn by CSS from data-count, so the link's text stays the section name. */
function NavCount({ kind, count, label }: { kind: 'error' | 'warn'; count: number; label: string }): JSX.Element {
  return <span class={`nav-badge nav-badge-${kind}`} data-count={count} role="img" aria-label={label} title={label} />
}

function View({ route }: { route: Route }): JSX.Element {
  const { access } = useApp()
  switch (route.view) {
    case 'dashboard':
      return <Dashboard />
    case 'domains':
      if (route.id && route.sub === 'setup') return <DomainWizard key={route.id} domain={route.id} />
      if (route.id === 'new') return <DomainWizard key="new" domain={null} />
      if (route.id && route.sub === 'dmarc')
        return <DomainDmarc key={`${route.id}/${route.item}`} name={route.id} reportId={route.item} />
      return route.id ? (
        <DomainDetail key={route.id} name={route.id} section={route.sub} focus={route.item} />
      ) : (
        <Domains />
      )
    case 'accounts':
      return route.id ? <AccountDetail key={route.id} id={route.id} /> : <Accounts />
    case 'groups':
      if (route.id && route.sub === 'held' && route.item && access.operator)
        return <HeldPost key={route.item} list={route.id} held={route.item} />
      return route.id ? <GroupDetail key={route.id} id={route.id} held={route.sub === 'held'} /> : <Groups />
    case 'aliases':
      return <Aliases />
    case 'tenants':
      return <Tenants />
    case 'queue':
      return route.id ? <QueueDetail key={route.id} id={route.id} explain={route.sub === 'explain'} /> : <Queue />
    case 'bans':
      return <Bans />
    case 'certificates':
      return <Certificates />
    case 'retention':
      return <Retention />
    case 'suppression':
      return <Suppression />
    case 'bulk':
      return <BulkQueue />
    case 'egress':
      return <Egress />
    case 'shaping':
      return <Shaping />
    case 'me':
      return <Me />
  }
}
