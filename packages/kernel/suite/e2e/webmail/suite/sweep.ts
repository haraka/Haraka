import { expect, type Page } from '@playwright/test'
import { openIn } from './localized.ts'

const SETTINGS = [
  'identities',
  'masked',
  'booking',
  'vacation',
  'appearance',
  'images',
  'notifications',
  'apps',
  'sessions',
  'delegation',
  'filters',
  'smime',
  'shortcuts',
]

/** Every hash route of the webmail, and the screens a route opens on top of the page. */
export const WEBMAIL_SCREENS: Readonly<Record<string, string>> = {
  mail: '#/',
  search: '#/search/suite',
  thread: '#/',
  compose: '#/',
  'compose send later': '#/',
  scheduled: '#/scheduled',
  'calendar day': '#/calendar/day',
  'calendar week': '#/calendar/week',
  'calendar month': '#/calendar/month',
  'calendar agenda': '#/calendar/agenda',
  'new event': '#/calendar/week',
  contacts: '#/contacts',
  'contact card': '#/contacts',
  'new contact': '#/contacts',
  files: '#/files',
  'files trash': '#/files/trash',
  'files shared': '#/files/shared',
  ...Object.fromEntries(SETTINGS.map((tab) => [`settings ${tab}`, `#/settings/${tab}`])),
}

const READY: Readonly<Record<string, string>> = {
  mail: '.row:not(.placeholder)',
  search: '.list',
  scheduled: '.app',
  contacts: '.contacts-list[data-status=ready]',
  'new contact': '.contacts-list[data-status=ready]',
  'new event': '.cal-toolbar',
  files: '.app',
}

/** Shows `screen` in `lang`, the person already signed in. */
export async function showWebmail(page: Page, lang: string, screen: string): Promise<void> {
  const hash = WEBMAIL_SCREENS[screen] as string
  await openIn(page, lang, hash)
  // a draft survives a reload, and its pane hides the screen under it
  if (await page.locator('.compose-foot .danger').isVisible()) {
    await page.locator('.compose-foot .danger').click()
    await expect(page.locator('.compose-foot .danger')).toBeHidden()
  }
  const ready = READY[screen] ?? READY[screen.split(' ')[0] as string]
  if (ready !== undefined) await expect(page.locator(ready).first()).toBeVisible()
  if (screen === 'thread') {
    // an unread row would be marked read, which later specs count on
    await page.locator('.row:not(.placeholder):not(.unread)').first().click()
    await expect(page.locator('.reader, .thread').first()).toBeVisible()
  }
  if (screen.startsWith('compose')) {
    await page.keyboard.press('c')
    await expect(page.locator('.compose').first()).toBeVisible()
  }
  if (screen === 'compose send later') {
    await page.locator('.send-later > button').click()
    await expect(page.locator('.send-later-menu')).toBeVisible()
  }
  // a phone opens no pane for the new-contact editor: `has-open` in app.tsx follows the route only
  const phone = (page.viewportSize()?.width ?? 0) < 700
  if (screen === 'new event' || (screen === 'new contact' && !phone)) {
    // the key does nothing until the address books and calendars are loaded
    await expect(async () => {
      await page.keyboard.press('c')
      await expect(page.locator('dialog[open], .contact-pane form').first()).toBeVisible({ timeout: 2000 })
    }).toPass({ timeout: 15_000 })
  }
  if (screen === 'contact card') await page.locator('.contacts-list article, .contacts-list .card-row').first().click()
  await page.waitForTimeout(250)
}

/** What a person wrote or the server stored: mail rows and bodies, names, addresses, key caps. The pseudo-language leaves it as it is. */
export const DATA: readonly string[] = [
  '.row .from',
  '.row .subject',
  '.row .preview',
  '.avatar',
  '.top-actions .account',
  '.message-meta',
  '.message .person',
  '.plain-body',
  'kbd',
  '.card-row',
  '.contact-head',
  '.event-title, .event-where, .event-bar, .month-event, .event-box',
]

/** Names that stay as they are: the brand, a standard, and names of things the person or the server made. */
export const TOKENS: readonly string[] = [
  'Haraka Webmail',
  'S/MIME',
  'Éloïse Émond',
  'E',
  'Assistant Desktop',
  'alice@suite.test',
  'postmaster@suite.test',
  'alice@suite.test <postmaster@suite.test>',
  'Intro call',
  'name@example.com, …',
  // the names the server and the person gave the calendar and the address books
  'Calendar',
  'Contacts',
  'Directory',
]

/** The subject of a message the suite server was seeded with. */
export const isSeededMail = (text: string): boolean => /^Suite message \d+$/.test(text)
