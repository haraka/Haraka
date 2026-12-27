import type { Page } from '@playwright/test'
import { reset } from '../../webmail/support.ts'
import { useFake } from './fake.ts'
import { evidence, expect, fakeLogin, listRows, test } from './kit.ts'

useFake()

test.beforeEach(({ request, problems }) => {
  problems.allow.push(/Blocked script execution in 'about:srcdoc'/)
  return reset(request)
})

const compose = (page: Page) => page.getByRole('region', { name: 'Compose' })
const menu = (page: Page) => page.getByRole('menu').first()

test('WM-A11-001: the screens have named landmarks, a list of options and labelled dialogs', async ({ page }) => {
  await fakeLogin(page)
  await expect(page.getByRole('navigation', { name: 'Apps' })).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Folders' })).toBeVisible()
  await expect(page.getByRole('banner')).toBeVisible()
  await expect(page.getByRole('toolbar', { name: 'Actions' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Conversations' })).toBeVisible()
  await expect(page.getByRole('tablist', { name: 'Show' }).getByRole('tab')).toHaveCount(4)
  const list = page.getByRole('listbox')
  await expect(list).toHaveAttribute('aria-multiselectable', 'true')
  const options = list.getByRole('option')
  expect(await options.count()).toBeGreaterThan(5)
  for (const selected of await options.evaluateAll((os) => os.map((o) => o.getAttribute('aria-selected'))))
    expect(selected).toBe('false')
  await page.keyboard.press('x')
  await expect(options.first()).toHaveAttribute('aria-selected', 'false')
  await page.keyboard.press('j')
  await page.keyboard.press('x')
  await expect(options.first()).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('x')

  await listRows(page).first().click()
  const article = page.getByRole('article', { name: 'Conversation' })
  await expect(article).toBeVisible()
  await expect(article.getByRole('toolbar', { name: 'Conversation actions' })).toBeVisible()
  await expect(article.getByRole('heading', { level: 1 })).toBeVisible()
  await page.keyboard.press('u')

  await page.keyboard.press('c')
  await expect(compose(page)).toBeVisible()
  await expect(compose(page).getByRole('heading', { name: 'New message' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(compose(page)).toHaveCount(0)

  await page.keyboard.press('?')
  const help = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
  await expect(help).toBeVisible()
  await expect(help.getByRole('heading', { name: 'Keyboard shortcuts' })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.keyboard.press('j')
  await page.keyboard.press('m')
  await expect(
    page.getByRole('dialog', { name: 'Move to folder' }).getByRole('heading', { name: 'Move to folder' }),
  ).toBeVisible()
  await page.keyboard.press('Escape')

  await page.keyboard.press('e')
  await expect(page.getByRole('status')).toContainText('Archived')
  await page.getByRole('tab', { name: 'Contacts' }).click()
  await expect(page.getByRole('navigation', { name: 'Address books' })).toBeVisible()
})

const UNNAMED =
  /^\s*- (button|link|checkbox|radio|textbox|searchbox|combobox|tab|switch|slider|spinbutton|menuitem|menuitemcheckbox|img)(?: \[[^\]]*\])*:?\s*$/gm

async function unnamed(page: Page): Promise<string[]> {
  return ((await page.locator('body').ariaSnapshot()).match(UNNAMED) ?? []).map((l) => l.trim())
}

test('WM-A11-002: every button, link, field and icon on the main screens has an accessible name', async ({ page }) => {
  await fakeLogin(page)
  await page.evaluate(() => {
    const b = document.createElement('button')
    b.id = 'unnamed-control'
    document.body.append(b)
  })
  expect(await unnamed(page)).toEqual(['- button'])
  await page.locator('#unnamed-control').evaluate((el) => el.remove())
  const seen: Record<string, string[]> = {}
  const audit = async (screen: string) => {
    seen[screen] = await unnamed(page)
  }
  await audit('inbox')
  await listRows(page).nth(2).hover()
  await audit('inbox, row hovered')
  await listRows(page).first().click()
  await expect(page.getByRole('article', { name: 'Conversation' })).toBeVisible()
  await audit('conversation')
  await page.getByRole('button', { name: 'Details' }).first().click()
  await audit('conversation, details')
  await page.keyboard.press('u')
  await page.keyboard.press('c')
  await expect(compose(page)).toBeVisible()
  await compose(page).getByRole('button', { name: 'Cc/Bcc' }).click()
  await audit('compose')
  await compose(page).getByRole('button', { name: 'Rich text' }).click()
  await audit('compose, rich text')
  await page.keyboard.press('Escape')
  await expect(compose(page)).toHaveCount(0)
  await page.keyboard.press('?')
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible()
  await audit('help')
  await page.keyboard.press('Escape')
  await page.keyboard.press('j')
  await page.keyboard.press('m')
  await expect(page.getByRole('dialog', { name: 'Move to folder' })).toBeVisible()
  await audit('move dialog')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: /^Account / }).click()
  await audit('account menu')
  await page.keyboard.press('Escape')
  for (const hash of [
    '#/settings',
    '#/settings/vacation',
    '#/settings/appearance',
    '#/settings/images',
    '#/settings/notifications',
    '#/settings/filters',
    '#/settings/shortcuts',
    '#/contacts',
    '#/files',
  ]) {
    await page.evaluate((h) => {
      location.hash = h
    }, hash)
    await expect(page).toHaveURL(new RegExp(`${hash}$`))
    await expect(page.locator('.app[data-status=ready]')).toBeAttached()
    await audit(hash)
  }
  const problems = Object.entries(seen).filter(([, names]) => names.length > 0)
  expect(problems, 'controls with no accessible name, by screen').toEqual([])
})

test('WM-A11-003: focus returns to the button after its menu and its dialog, and moves into a conversation and a dialog', async ({
  page,
}) => {
  await fakeLogin(page)
  const accountButton = page.getByRole('button', { name: /^Account / })
  await accountButton.focus()
  await page.keyboard.press('Enter')
  await expect(menu(page).getByRole('menuitem').nth(1)).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(accountButton).toBeFocused()
  await accountButton.click()
  await menu(page).getByRole('menuitem', { name: 'Settings' }).click()
  await expect(page).toHaveURL(/#\/settings/)
  await page.evaluate(() => {
    location.hash = '#/'
  })

  await page.keyboard.press('j')
  await page.keyboard.press('m')
  await expect(page.getByRole('searchbox', { name: 'Folder' })).toBeFocused()
  await page.keyboard.press('Escape')

  const newFolder = page.getByRole('button', { name: 'New folder' })
  await newFolder.click()
  await expect(page.getByRole('dialog').getByRole('textbox')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(newFolder).toBeFocused()

  await listRows(page).nth(1).click()
  await expect(page.getByRole('article', { name: 'Conversation' })).toBeFocused()
  await page.keyboard.press('u')
  await page.keyboard.press('j')
  await page.keyboard.press('o')
  await expect(page.getByRole('article', { name: 'Conversation' })).toBeFocused()
})

test('WM-A11-004: conversation rows and their hover buttons are not tab stops', async ({ page }) => {
  await fakeLogin(page)
  await expect(page.locator('.row[role=option]:not([tabindex="-1"]), .row-act:not([tabindex="-1"])')).toHaveCount(0)
  await page.getByRole('checkbox', { name: 'Select all' }).focus()
  const stops: string[] = []
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab')
    stops.push(
      await page.evaluate(() => {
        const a = document.activeElement
        return `${a?.tagName}.${a?.className}|${a?.getAttribute('aria-label') ?? ''}|${a?.closest('.row') ? 'in-row' : ''}`
      }),
    )
  }
  expect(stops.some((s) => /^DIV\.row|row-act/.test(s))).toBe(false)
  await page.keyboard.press('Escape')
})

test('WM-A11-005: arrow keys do not move between the tabs of the rail or of the list', async ({ page }) => {
  await fakeLogin(page)
  const mail = page.getByRole('navigation', { name: 'Apps' }).getByRole('tab', { name: 'Mail' })
  await mail.focus()
  await page.keyboard.press('ArrowDown')
  await expect(mail).toBeFocused()
  await expect(mail).toHaveAttribute('aria-selected', 'true')
  const all = page.getByRole('tab', { name: 'All', exact: true })
  const unread = page.getByRole('tab', { name: 'Unread' })
  await all.focus()
  await page.keyboard.press('ArrowRight')
  await expect(all).toBeFocused()
  await expect(all).toHaveAttribute('aria-selected', 'true')
  await expect(unread).toHaveAttribute('aria-selected', 'false')
  await page.keyboard.press('Tab')
  await expect(unread).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(unread).toHaveAttribute('aria-selected', 'true')
})

test('WM-A11-006: toasts are polite status messages, the send countdown stays out of the live region, and errors are alerts', async ({
  page,
  problems,
}) => {
  await fakeLogin(page)
  await page.keyboard.press('j')
  await page.keyboard.press('s')
  const toast = page.locator('.toast')
  await expect(toast).toHaveAttribute('role', 'status')
  await expect(toast).toHaveAttribute('aria-live', 'polite')

  await page.keyboard.press('c')
  await compose(page).getByRole('combobox', { name: 'To' }).fill('not an address')
  await compose(page).getByRole('textbox', { name: 'Subject' }).fill('Alerts')
  await compose(page).getByRole('button', { name: 'Send', exact: true }).click()
  await expect(compose(page).getByRole('alert')).toBeVisible()
  await compose(page).getByRole('combobox', { name: 'To' }).fill('Bob <bob@example.net>')
  await page.keyboard.press('Control+Enter')
  const sending = page.locator('.pending-send')
  await expect(sending).toHaveAttribute('role', 'status')
  await expect(sending).toHaveAttribute('aria-live', 'polite')
  await expect(sending.locator('.pending-state')).toHaveAttribute('aria-hidden', 'true')
  await expect(sending.locator('.vh')).toHaveText('Sending message, undo available')
  expect(await sending.ariaSnapshot()).not.toMatch(/Sending in \d+s/)
  await sending.getByRole('button', { name: 'Undo' }).click()

  problems.allow.push(/jmap\/api/)
  await page.route('**/jmap/api', (route) =>
    route.request().postData()?.includes('EmailSubmission/set') ? route.abort() : route.fallback(),
  )
  await compose(page).getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.locator('.pending-send.failed')).toHaveAttribute('role', 'alert', { timeout: 20_000 })
})

test('WM-A11-003: closing the shortcut help or the move dialog puts focus back where it was', async ({ page }) => {
  test.fail(true, 'BUG w1-shell-31: closing the shortcut help or the move dialog leaves the focus on the page body')
  await fakeLogin(page)
  const help = page.getByRole('button', { name: 'Keyboard shortcuts' })
  await help.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await evidence(page, 'w1-shell-31')
  await expect(help).toBeFocused({ timeout: 2_000 })
})
