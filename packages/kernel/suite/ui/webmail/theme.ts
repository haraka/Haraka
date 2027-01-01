import { localeTag, localeWeek } from '../../src/webmail/format.ts'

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
