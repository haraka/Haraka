import type { Id } from '../../src/webmail/jmap/types.ts'
import type { Route } from '../../src/webmail/routes.ts'
import type { View } from '../../src/webmail/state/mail.ts'
import { shell } from './shell.i18n.ts'

/**
 * Whether the Inbox open in the tab is on screen: only in a visible tab. A hidden tab shows none of the page, so its
 * Inbox counts as off screen and the tab shows the count.
 */
export function inboxOnScreen(inboxOpen: boolean, visibility: 'visible' | 'hidden'): boolean {
  return inboxOpen && visibility === 'visible'
}

/** The Inbox count the tab shows: only while some is unread and the Inbox is not on screen. Opening the Inbox clears it. */
export function tabCount(unread: number, viewingInbox: boolean): number | null {
  return unread > 0 && !viewingInbox ? unread : null
}

/** The Inbox list of the user's own account, a thread of it included; a search spans folders, so it is not the Inbox. */
export function viewingInbox(route: Route, view: View, inboxId: Id | null): boolean {
  return (
    route.kind === 'mail' &&
    route.account === undefined &&
    view.search === '' &&
    inboxId !== null &&
    view.mailboxId === inboxId
  )
}

/** Above 99 the tab shows `99+`: three digits would not fit the icon's badge. */
export function countLabel(count: number): string {
  return count > 99 ? '99+' : String(count)
}

export function tabTitle(siteTitle: string, count: number | null): string {
  return count === null ? siteTitle : shell.t('tab.inbox', { count: countLabel(count), site: siteTitle })
}

/** The browser tab, as the badge writes it. */
export interface Tab {
  title(text: string): void
  /** The tab icon with `label` on a red badge; `null` puts the site's own icon back. */
  icon(label: string | null): void
}

/**
 * Keeps the tab in step with the site title and the Inbox count, writing each only when what it shows changes: a
 * push that leaves the count alone does not redraw the icon.
 */
export class TabBadge {
  #siteTitle = ''
  #count: number | null = null
  #title: string | null = null
  /** What the icon shows: the page starts with its own icon in place. */
  #icon: string | null = null
  readonly #tab: Tab

  constructor(tab: Tab) {
    this.#tab = tab
  }

  /** The site title, at each start of the app; a count already shown stays in it. */
  site(title: string): void {
    this.#siteTitle = title
    this.#write()
  }

  /** The language changed: the title is written again in the new one. */
  refresh(): void {
    this.#write()
  }

  count(count: number | null): void {
    if (count === this.#count) return
    this.#count = count
    this.#write()
  }

  #write(): void {
    const title = tabTitle(this.#siteTitle, this.#count)
    if (title !== this.#title) {
      this.#title = title
      this.#tab.title(title)
    }
    const icon = this.#count === null ? null : countLabel(this.#count)
    if (icon !== this.#icon) {
      this.#icon = icon
      this.#tab.icon(icon)
    }
  }
}
