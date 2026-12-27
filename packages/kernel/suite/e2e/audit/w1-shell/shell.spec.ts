import type { Page } from '@playwright/test'
import { answerText } from '../../webmail/dialog.ts'
import { reset, serverState } from '../../webmail/support.ts'
import { useFake } from './fake.ts'
import { evidence, expect, fakeLogin, listRows, test } from './kit.ts'

useFake()

test.beforeEach(({ request, problems }) => {
  // the seeded HTML messages carry a script that the sandboxed message frame refuses to run
  problems.allow.push(/Blocked script execution in 'about:srcdoc'/)
  return reset(request)
})

const apps = (page: Page) => page.getByRole('navigation', { name: 'Apps' })
const menu = (page: Page) => page.getByRole('menu').first()
const account = (page: Page) => page.getByRole('button', { name: /^Account / })

async function tabNames(page: Page): Promise<string[]> {
  return apps(page)
    .getByRole('tab')
    .evaluateAll((tabs) => tabs.map((t) => t.querySelector('span')?.textContent ?? ''))
}

/** The server answers the session as the fake does, minus these capabilities. */
async function withoutCapabilities(page: Page, urns: string[]): Promise<void> {
  await page.route('**/.well-known/jmap', async (route) => {
    const response = await route.fetch()
    const session = (await response.json()) as {
      capabilities: Record<string, unknown>
      primaryAccounts: Record<string, string>
    }
    for (const urn of urns) {
      delete session.capabilities[urn]
      delete session.primaryAccounts[urn]
    }
    await route.fulfill({ response, json: session })
  })
}

test('WM-SHL-002: the Calendar tab is not offered by a server without calendars, and g c does nothing', async ({
  page,
}) => {
  await fakeLogin(page)
  expect(await tabNames(page)).toEqual(['Mail', 'Contacts', 'Files'])
  await page.getByRole('button', { name: 'Mail', exact: true }).click()
  await expect(menu(page).getByRole('menuitemcheckbox')).toHaveText([/Mail$/, /Contacts$/, /Files$/])
  await page.keyboard.press('Escape')
  await page.keyboard.press('g')
  await page.keyboard.press('c')
  await expect(page.getByRole('searchbox', { name: 'Search mail' })).toBeVisible()
  await expect(page).not.toHaveURL(/calendar/)
})

for (const [app, hash, urn] of [
  ['Calendar', 'calendar', null],
  ['Contacts', 'contacts', 'urn:ietf:params:jmap:contacts'],
  ['Files', 'files', 'urn:ietf:params:jmap:filenode'],
] as const) {
  test(`WM-SHL-002: a link to #/${hash} on a server without ${app} does not open the ${app} screen`, async ({
    page,
  }) => {
    test.fail(true, 'BUG w1-shell-30: a link to an app the server does not offer opens its screen')
    if (urn !== null) await withoutCapabilities(page, [urn])
    await fakeLogin(page)
    await page.goto(`/webmail/#/${hash}`)
    await page.reload()
    await expect(page.locator('.app[data-status=ready]')).toBeAttached()
    await expect(page.getByRole('button', { name: 'Mail', exact: true })).toBeVisible()
    await evidence(page, `w1-shell-30-${hash}`)
    await expect(page.getByRole('searchbox', { name: `Search ${app.toLowerCase()}` })).toHaveCount(0, {
      timeout: 2_000,
    })
  })
}

test('WM-SHL-002: the Contacts tab and g p are gone when the server has no contacts', async ({ page }) => {
  await withoutCapabilities(page, ['urn:ietf:params:jmap:contacts'])
  await fakeLogin(page)
  expect(await tabNames(page)).toEqual(['Mail', 'Files'])
  await page.keyboard.press('g')
  await page.keyboard.press('p')
  await expect(page).not.toHaveURL(/contacts/)
  await expect(page.getByRole('searchbox', { name: 'Search mail' })).toBeVisible()
  await page.keyboard.press('g')
  await page.keyboard.press('f')
  await expect(page).toHaveURL(/#\/files$/)
})

test('WM-SHL-002: the Files tab and g f are gone when the server has no file storage', async ({ page, request }) => {
  const r = await request.post('/__test/reset', { data: { count: 60, files: false } })
  expect(r.ok()).toBe(true)
  await fakeLogin(page)
  expect(await tabNames(page)).toEqual(['Mail', 'Contacts'])
  await page.keyboard.press('g')
  await page.keyboard.press('f')
  await expect(page).not.toHaveURL(/files/)
  await expect(page.getByRole('searchbox', { name: 'Search mail' })).toBeVisible()
  await page.keyboard.press('g')
  await page.keyboard.press('p')
  await expect(page).toHaveURL(/#\/contacts$/)
})

test('WM-SHL-003: the rail logo is an image named after the app', async ({ page }) => {
  await fakeLogin(page)
  const logo = apps(page).getByRole('img').first()
  await expect(logo).toBeVisible()
  await expect(logo).toHaveAttribute('src', /favicon\.svg$/)
  const alt = await logo.getAttribute('alt')
  expect(alt).toBeTruthy()
  await expect(page).toHaveTitle(alt as string)
})

test('WM-SHL-004: a rail tab has its own menu: open, open in a new tab, copy the link', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await fakeLogin(page)
  await apps(page).getByRole('tab', { name: 'Contacts' }).click({ button: 'right' })
  await expect(menu(page)).toHaveAccessibleName('Contacts')
  await expect(menu(page).getByRole('menuitem')).toHaveText(['Open Contacts', 'Open in new tab', 'Copy link'])
  await menu(page).getByRole('menuitem', { name: 'Copy link' }).click()
  await expect(page.getByRole('status')).toContainText('Link copied')
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    `${new URL(page.url()).origin}/webmail/#/contacts`,
  )
  await apps(page).getByRole('tab', { name: 'Files' }).focus()
  await page.keyboard.press('Shift+F10')
  await expect(menu(page).getByRole('menuitem', { name: 'Open Files' })).toBeFocused()
  const popup = page.waitForEvent('popup')
  await menu(page).getByRole('menuitem', { name: 'Open in new tab' }).click()
  await expect(await popup).toHaveURL(/#\/files$/)
  await apps(page).getByRole('tab', { name: 'Files' }).click({ button: 'right' })
  await menu(page).getByRole('menuitem', { name: 'Open Files' }).click()
  await expect(page).toHaveURL(/#\/files$/)
  await expect(apps(page).getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true')
})

test('WM-SHL-005: the sidebar toggle keeps its state: pressed, stored as hidden, kept over a reload, removed when shown', async ({
  page,
}) => {
  await fakeLogin(page)
  const hide = page.getByRole('button', { name: 'Hide the sidebar' })
  await expect(hide).toHaveAttribute('aria-pressed', 'false')
  await hide.click()
  await expect(page.locator('.sidebar')).toBeHidden()
  await expect(page.getByRole('button', { name: 'Show the sidebar' })).toHaveAttribute('aria-pressed', 'true')
  expect(await page.evaluate(() => localStorage.getItem('webmail.sidebar'))).toBe('hidden')
  await page.reload()
  await expect(listRows(page).first()).toBeVisible()
  await expect(page.locator('.sidebar')).toBeHidden()
  await page.getByRole('button', { name: 'Show the sidebar' }).click()
  await expect(page.locator('.sidebar')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Hide the sidebar' })).toHaveAttribute('aria-pressed', 'false')
  expect(await page.evaluate(() => localStorage.getItem('webmail.sidebar'))).toBeNull()
})

test('WM-SHL-006: the app name opens a menu of the apps with the current one checked; a pick navigates', async ({
  page,
}) => {
  await fakeLogin(page)
  const name = page.getByRole('button', { name: 'Mail', exact: true })
  await expect(name).toHaveAttribute('aria-haspopup', 'menu')
  await name.click()
  await expect(menu(page)).toHaveAccessibleName('Apps')
  await expect(menu(page).getByRole('menuitemcheckbox')).toHaveCount(3)
  await expect(menu(page).getByRole('menuitemcheckbox', { name: 'Mail' })).toHaveAttribute('aria-checked', 'true')
  await expect(menu(page).getByRole('menuitemcheckbox', { name: 'Files' })).toHaveAttribute('aria-checked', 'false')
  await menu(page).getByRole('menuitemcheckbox', { name: 'Files' }).click()
  await expect(page).toHaveURL(/#\/files$/)
  const files = page.getByRole('button', { name: 'Files', exact: true })
  await files.click()
  await expect(menu(page).getByRole('menuitemcheckbox', { name: 'Files' })).toHaveAttribute('aria-checked', 'true')
  await expect(menu(page).getByRole('menuitemcheckbox', { name: 'Mail' })).toHaveAttribute('aria-checked', 'false')
  await page.keyboard.press('Escape')
  await expect(menu(page)).toHaveCount(0)
})

test('WM-SHL-009: the mail search follows the typing in one history entry, Enter runs it at once, and it works from Settings', async ({
  page,
}) => {
  await fakeLogin(page)
  await page.clock.install()
  const search = page.getByRole('searchbox', { name: 'Search mail' })
  const entries = () => page.evaluate(() => history.length)
  const before = await entries()
  await search.pressSequentially('invoice')
  await expect(page).not.toHaveURL(/search/)
  await search.press('Enter')
  await expect(page).toHaveURL(/#\/search\/invoice$/)
  await expect(listRows(page).first()).toBeVisible()
  await search.fill('quarterly')
  await page.clock.runFor(300)
  await expect(page).toHaveURL(/#\/search\/quarterly$/)
  expect(await entries()).toBe(before)

  await page.getByRole('button', { name: 'Settings' }).click()
  await expect(page).toHaveURL(/#\/settings/)
  await expect(page.getByPlaceholder('Search mail')).toBeVisible()
  await search.fill('report')
  await page.clock.runFor(300)
  await expect(page).toHaveURL(/#\/search\/report$/)
  await expect(page.locator('.settings')).toHaveCount(0)
  await expect(listRows(page).first()).toBeVisible()
})

test('WM-SHL-010: the / chip shows on an idle empty box; / focuses the search; Escape blurs it', async ({ page }) => {
  await fakeLogin(page)
  const search = page.getByRole('searchbox', { name: 'Search mail' })
  const chip = page.locator('.search-kbd')
  await expect(chip).toHaveText('/')
  await page.keyboard.press('/')
  await expect(search).toBeFocused()
  await expect(chip).toHaveCount(0)
  await page.keyboard.type('abc')
  await page.keyboard.press('Escape')
  await expect(search).not.toBeFocused()
  await expect(search).toHaveValue('abc')
  await expect(chip).toHaveCount(0)
  await search.fill('')
  await search.blur()
  await expect(chip).toHaveText('/')
})

test('WM-SHL-014: the gear opens Settings at its first tab', async ({ page }) => {
  await fakeLogin(page)
  await page.getByRole('button', { name: 'Settings' }).click()
  await expect(page).toHaveURL(/#\/settings$/)
  await expect(page.getByRole('region', { name: 'Settings' })).toBeVisible()
  const tabs = page.locator('.settings-tabs button')
  await expect(tabs.first()).toHaveClass(/current/)
  await expect(page.locator('.settings-tabs button.current')).toHaveCount(1)
})

test('WM-SHL-015: the account menu lists the user, Settings, shortcuts, appearance and Sign out, and no admin links without an admin address', async ({
  page,
}) => {
  await fakeLogin(page)
  await expect(account(page)).toHaveAccessibleName('Account alice@example.com')
  await expect(account(page)).toHaveAttribute('aria-haspopup', 'menu')
  await account(page).click()
  await expect(menu(page)).toHaveAccessibleName('Account')
  const items = menu(page).getByRole('menuitem')
  await expect(items).toHaveText(['alice@example.com', 'Settings', 'Keyboard shortcuts?', 'Appearance', 'Sign out'])
  await expect(items.first()).toHaveAttribute('aria-disabled', 'true')
  await expect(items.nth(2)).toHaveAttribute('aria-keyshortcuts', '?')
  await expect(items.nth(3)).toHaveAttribute('aria-haspopup', 'menu')
  await expect(menu(page).getByRole('menuitem', { name: /Account & security|Admin panel/ })).toHaveCount(0)
  await items.nth(1).click()
  await expect(page).toHaveURL(/#\/settings/)
  await account(page).click()
  await menu(page)
    .getByRole('menuitem', { name: /Keyboard shortcuts/ })
    .click()
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible()
  await page.keyboard.press('Escape')
  await account(page).click()
  await menu(page).getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page.getByLabel('Email address')).toBeVisible()
  await expect(page.locator('.app')).toHaveCount(0)
})

test('WM-SHL-016: Appearance sets data-theme and webmail.theme, and Match the system removes them', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await fakeLogin(page)
  const theme = () =>
    page.evaluate(() => [document.documentElement.getAttribute('data-theme'), localStorage.getItem('webmail.theme')])
  const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor)
  const pick = async (name: string) => {
    await account(page).click()
    await menu(page).getByRole('menuitem', { name: 'Appearance' }).click()
    await expect(page.getByRole('menu', { name: 'Appearance' }).getByRole('menuitemcheckbox')).toHaveText([
      /Match the system$/,
      /Light$/,
      /Dark$/,
    ])
    await page.getByRole('menuitemcheckbox', { name }).click()
  }
  await pick('Dark')
  expect(await theme()).toEqual(['dark', 'dark'])
  expect(await bg()).toBe('rgb(20, 23, 30)')
  await account(page).click()
  await menu(page).getByRole('menuitem', { name: 'Appearance' }).click()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Dark' })).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await pick('Light')
  expect(await theme()).toEqual(['light', 'light'])
  expect(await bg()).toBe('rgb(255, 255, 255)')
  await page.emulateMedia({ colorScheme: 'dark' })
  expect(await bg()).toBe('rgb(255, 255, 255)')
  await pick('Match the system')
  expect(await theme()).toEqual([null, null])
  expect(await bg()).toBe('rgb(20, 23, 30)')
  await page.emulateMedia({ colorScheme: 'light' })
  expect(await bg()).toBe('rgb(255, 255, 255)')
})

test('WM-SHL-022: Back and Forward walk the thread, the folders and leave search edits alone', async ({ page }) => {
  await fakeLogin(page)
  const inbox = page.url()
  await listRows(page).nth(1).click()
  await expect(page).toHaveURL(/\/thread\//)
  const thread = page.url()
  const subject = await page.locator('.thread-subject').textContent()
  await page.goBack()
  await expect(page).toHaveURL(inbox)
  await expect(page.locator('.thread-subject')).toHaveCount(0)
  await page.goForward()
  await expect(page).toHaveURL(thread)
  await expect(page.locator('.thread-subject')).toHaveText(subject as string)
  await page.goBack()

  await page.locator('[data-role=archive] .folder-link').click()
  await expect(page.locator('[data-role=archive] .folder-link')).toHaveAttribute('aria-current', 'page')
  await page.locator('[data-role=sent] .folder-link').click()
  await expect(page.locator('[data-role=sent] .folder-link')).toHaveAttribute('aria-current', 'page')
  await page.goBack()
  await expect(page.locator('[data-role=archive] .folder-link')).toHaveAttribute('aria-current', 'page')
  await page.goBack()
  await expect(page.locator('[data-role=inbox] .folder-link')).toHaveAttribute('aria-current', 'page')
  await page.goForward()
  await expect(page.locator('[data-role=archive] .folder-link')).toHaveAttribute('aria-current', 'page')
  await page.goForward()
  await expect(page.locator('[data-role=sent] .folder-link')).toHaveAttribute('aria-current', 'page')

  const search = page.getByRole('searchbox', { name: 'Search mail' })
  await search.fill('invoice')
  await expect(page).toHaveURL(/#\/search\/invoice$/)
  await search.fill('report')
  await expect(page).toHaveURL(/#\/search\/report$/)
  // the search took the place of the Sent entry: Back is Archive
  await page.goBack()
  await expect(page).not.toHaveURL(/search/)
  await expect(page.locator('[data-role=archive] .folder-link')).toHaveAttribute('aria-current', 'page')
  await expect(search).toHaveValue('')
})

test('WM-SHL-023: the toast is a polite status with Undo and Dismiss, lasts 8 s with Undo and 4 s as an error', async ({
  page,
  problems,
}) => {
  await fakeLogin(page)
  await page.clock.install()
  const toast = page.getByRole('status')
  await page.keyboard.press('j')
  await page.keyboard.press('e')
  await expect(toast).toContainText('Archived 1 conversation')
  await expect(toast).toHaveAttribute('aria-live', 'polite')
  await expect(toast.getByRole('button', { name: 'Undo' })).toBeVisible()
  await toast.getByRole('button', { name: 'Dismiss' }).click()
  await expect(toast).toHaveCount(0)

  await page.keyboard.press('e')
  await expect(toast).toContainText('Archived 1 conversation')
  await page.clock.runFor(7_500)
  await expect(toast).toBeVisible()
  await page.clock.runFor(1_000)
  await expect(toast).toHaveCount(0)

  problems.allow.push(/jmap\/api/)
  await page.route('**/jmap/api', (route) =>
    route.request().postData()?.includes('Email/set') ? route.abort() : route.fallback(),
  )
  await page.keyboard.press('s')
  await expect(toast).toHaveClass(/error/)
  await expect(toast.getByRole('button', { name: 'Undo' })).toHaveCount(0)
  await page.clock.runFor(3_500)
  await expect(toast).toBeVisible()
  await page.clock.runFor(1_000)
  await expect(toast).toHaveCount(0)
})

test('WM-SHL-024: the shortcut help lists the keys of the four apps', async ({ page }) => {
  await fakeLogin(page)
  await page.getByRole('button', { name: 'Keyboard shortcuts' }).click()
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('heading', { name: 'Keyboard shortcuts' })).toBeVisible()
  const sections = await dialog.locator('table.shortcuts tbody').evaluateAll((bodies) =>
    bodies.map((b) => ({
      name: b.querySelector('th')?.textContent,
      rows: [...b.querySelectorAll('tr:not(:has(th))')].map((r) => [
        r.querySelector('kbd')?.textContent,
        r.querySelectorAll('td')[1]?.textContent,
      ]),
    })),
  )
  expect(sections.map((s) => [s.name, s.rows.length])).toEqual([
    ['Mail', 25],
    ['Calendar', 9],
    ['Contacts', 2],
    ['Files', 21],
  ])
  expect(sections[0]?.rows).toEqual(MAIL)
  expect(sections[1]?.rows).toEqual(CALENDAR)
  expect(sections[2]?.rows).toEqual(CONTACTS)
  expect(sections[3]?.rows).toEqual(FILES)
  await expect(dialog.locator('kbd')).toHaveCount(57)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('WM-SHL-026: ? opens the same help and Escape or a click on the backdrop closes it', async ({ page }) => {
  await fakeLogin(page)
  await page.keyboard.press('?')
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
  await expect(dialog.locator('table.shortcuts tbody')).toHaveCount(4)
  await expect(dialog.locator('tbody:first-child tr:not(:has(th))')).toHaveCount(25)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.keyboard.press('?')
  await expect(dialog).toBeVisible()
  await page.mouse.click(2, 2)
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('WM-SHL-025: the move dialog filters the folders, leaves out the current one, moves on Enter, closes on Escape', async ({
  page,
  request,
}) => {
  await fakeLogin(page)
  for (const name of ['Projects', 'Priorities', 'Receipts']) {
    await page.getByRole('button', { name: 'New folder' }).click()
    await answerText(page, name, 'Create')
    await expect(page.locator(`[data-mailbox="${name}"]`)).toBeVisible()
  }
  await page.keyboard.press('j')
  const subject = (await listRows(page).first().locator('.subject').textContent()) as string
  await page.keyboard.press('m')
  const dialog = page.getByRole('dialog', { name: 'Move to folder' })
  const folder = dialog.getByRole('searchbox', { name: 'Folder' })
  await expect(folder).toBeFocused()
  await expect(folder).toHaveAttribute('placeholder', 'Folder name')
  const all = dialog.locator('.move-list li')
  await expect(all).toContainText(['Drafts', 'Sent', 'Archive', 'Junk', 'Trash', 'Priorities', 'Projects', 'Receipts'])
  await expect(dialog.getByRole('button', { name: 'Inbox' })).toHaveCount(0)
  await folder.fill('pr')
  await expect(all).toHaveText(['Priorities', 'Projects'])
  await folder.fill('zzz')
  await expect(all).toHaveCount(0)
  await folder.press('Enter')
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('.row .subject', { hasText: subject })).toHaveCount(1)

  await page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'Move to' }).click()
  await menu(page).getByRole('menuitem', { name: 'Choose a folder…' }).click()
  await expect(dialog).toBeVisible()
  await folder.fill('RECE')
  await folder.press('Enter')
  await expect(page.getByRole('status')).toContainText('to Receipts')
  await expect(page.locator('.row .subject', { hasText: subject })).toHaveCount(0)
  expect((await serverState(request)).emails.find((e) => e.subject === subject)?.mailboxes).toEqual(['Receipts'])
})

test('WM-SHL-021: a route to a mailbox that does not exist does not crash the app', async ({ page }) => {
  await fakeLogin(page)
  await page.goto('/webmail/#/mailbox/doesnotexist')
  await page.reload()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await expect(page.getByRole('searchbox', { name: 'Search mail' })).toBeVisible()
  await expect(page.locator('[data-role=inbox]')).toBeVisible()
  await page.keyboard.press('g')
  await page.keyboard.press('a')
  await expect(page.locator('[data-role=archive] .folder-link')).toHaveAttribute('aria-current', 'page')
  await expect(listRows(page).first()).toBeVisible()
})

const MAIL = [
  ['j', 'Next conversation'],
  ['k', 'Previous conversation'],
  ['o / Enter', 'Open conversation'],
  ['u / Esc', 'Back to the list'],
  ['r', 'Reply'],
  ['a', 'Reply all'],
  ['f', 'Forward'],
  ['e', 'Archive'],
  ['#', 'Delete'],
  ['s', 'Flag or unflag'],
  ['Shift+I', 'Mark read'],
  ['Shift+U', 'Mark unread'],
  ['Shift+C', 'Mark all in the folder as read'],
  ['!', 'Report spam'],
  ['x', 'Select conversation'],
  ['* a', 'Select all'],
  ['Shift+↓ / Shift+↑', 'Extend the selection'],
  ['m', 'Move to folder'],
  ['z', 'Undo'],
  ['/', 'Search'],
  ['c', 'Compose'],
  ['Ctrl+Enter', 'Send (in compose)'],
  ['g i / g d / g s / g a / g t', 'Go to Inbox, Drafts, Sent, Archive, Trash'],
  ['g c / g p / g f', 'Go to Calendar, Contacts, Files'],
  ['?', 'Show shortcuts'],
]
const CALENDAR = [
  ['t', 'Today'],
  ['n / j / →', 'Next day, week or month'],
  ['p / k / ←', 'Previous day, week or month'],
  ['d / 1', 'Day view'],
  ['w / 2', 'Week view'],
  ['m / 3', 'Month view'],
  ['a / 4', 'Agenda'],
  ['c', 'New event'],
  ['/', 'Search calendar'],
]
const CONTACTS = [
  ['c', 'New contact'],
  ['/', 'Search contacts'],
]
const FILES = [
  ['j / ↓, k / ↑', 'Move down, up'],
  ['Shift+↓ / Shift+↑', 'Extend the selection'],
  ['x', 'Select the item'],
  ['* a / Ctrl+A', 'Select all'],
  ['o / Enter', 'Open a folder, download a file'],
  ['u', 'Up one folder'],
  ['Esc', 'Clear the selection, close the details'],
  ['i', 'Show or hide the details'],
  ['d', 'Download'],
  ['r / F2', 'Rename'],
  ['m', 'Move to…'],
  ['Shift+C', 'Copy to…'],
  ['c', 'New folder'],
  ['Shift+U', 'Upload files'],
  ['s', 'Share the folder'],
  ['# / Delete', 'Delete'],
  ['Shift+R', 'Restore from Trash'],
  ['z', 'Undo'],
  ['/', 'Filter this folder'],
  ['g t', 'Go to Trash'],
  ['?', 'Show shortcuts'],
]
