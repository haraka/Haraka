import { localeTag, localeWeek } from '../../src/webmail/format.ts'

export type Theme = 'system' | 'light' | 'dark'

/** The theme is a display preference, so it may live in localStorage; nothing secret is ever stored there. */
const KEY = 'webmail.theme'

export function getTheme(): Theme {
  const t = localStorage.getItem(KEY)
  return t === 'light' || t === 'dark' ? t : 'system'
}

export function applyTheme(theme = getTheme()): void {
  if (theme === 'system') delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = theme
}

const watchers = new Set<() => void>()

/** Calls `fn` after every `setTheme`, wherever it was chosen. Returns the unsubscribe. */
export function watchTheme(fn: () => void): () => void {
  watchers.add(fn)
  return () => watchers.delete(fn)
}

export function setTheme(theme: Theme): void {
  if (theme === 'system') localStorage.removeItem(KEY)
  else localStorage.setItem(KEY, theme)
  applyTheme(theme)
  for (const fn of watchers) fn()
}

/** Whether new messages start in rich text; the compose window's toggle remembers the last choice. */
const COMPOSE_KEY = 'webmail.compose'

export function composeMode(): 'rich' | 'plain' {
  return localStorage.getItem(COMPOSE_KEY) === 'rich' ? 'rich' : 'plain'
}

export function setComposeMode(mode: 'rich' | 'plain'): void {
  localStorage.setItem(COMPOSE_KEY, mode)
}

/** Whether the sidebar is hidden (the rail's toggle); kept only once the user hides it. */
const SIDEBAR_KEY = 'webmail.sidebar'

export function sidebarHidden(): boolean {
  return localStorage.getItem(SIDEBAR_KEY) === 'hidden'
}

export function setSidebarHidden(hidden: boolean): void {
  if (hidden) localStorage.setItem(SIDEBAR_KEY, 'hidden')
  else localStorage.removeItem(SIDEBAR_KEY)
}

/** The reading pane beside the list; off by default, so a conversation opens in place of the list. */
const PANE_KEY = 'webmail.pane'

export function readingPane(): boolean {
  return localStorage.getItem(PANE_KEY) === 'right'
}

export function setReadingPane(on: boolean): void {
  if (on) localStorage.setItem(PANE_KEY, 'right')
  else localStorage.removeItem(PANE_KEY)
}

const WEEK_KEY = 'webmail.weekStart'

/** The chosen first day of the week (0 = Sunday), or null for the locale's. */
export function weekStartChoice(): number | null {
  const v = localStorage.getItem(WEEK_KEY)
  return v === null ? null : Number(v) % 7
}

export function setWeekStartChoice(day: number | null): void {
  if (day === null) localStorage.removeItem(WEEK_KEY)
  else localStorage.setItem(WEEK_KEY, String(day))
}

/** The first day of the week, 0 = Sunday: the user's choice, else the app language's. */
export function firstDayOfWeek(): number {
  return weekStartChoice() ?? localeWeek(localeTag()).firstDay % 7
}

/** The weekend days of the app language, 0 = Sunday. */
export function weekendDays(): readonly number[] {
  return localeWeek(localeTag()).weekend.map((d) => d % 7)
}

/** The details pane beside the Files list; off by default. */
const FILES_PANE_KEY = 'webmail.filesPane'

export function filesPane(): boolean {
  return localStorage.getItem(FILES_PANE_KEY) === 'right'
}

export function setFilesPane(on: boolean): void {
  if (on) localStorage.setItem(FILES_PANE_KEY, 'right')
  else localStorage.removeItem(FILES_PANE_KEY)
}
