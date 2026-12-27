import type { Page } from '@playwright/test'
import { reset } from '../../webmail/support.ts'
import { useFake } from './fake.ts'
import { stored, toast } from './helpers.ts'
import { expect, fakeLogin, listRows, test } from './kit.ts'

useFake()

test.beforeEach(({ request }) => reset(request))

const menu = (page: Page) => page.getByRole('menu').first()
const item = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })
const names = (page: Page) =>
  menu(page)
    .getByRole('menuitem')
    .evaluateAll((els) => els.map((e) => (e.getAttribute('aria-label') ?? e.textContent ?? '').trim()))

test('WM-LST-018: the menu of a conversation row offers open, reply, move, mark, spam, find and source items', async ({
  page,
}) => {
  await fakeLogin(page)
  await page.locator('[data-role=inbox]').click()
  const first = listRows(page).first()
  const sender = (await first.locator('.from').textContent()) as string
  await first.click({ button: 'right' })
  await expect(menu(page)).toBeVisible()
  const have = await names(page)
  const expected = [
    'Open',
    'Open in new tab',
    'Copy link',
    'Reply',
    'Reply all',
    'Forward',
    'Archive',
    'Delete',
    'Move to',
    /^Mark (read|unread)/,
    'Flag',
    'Report spam',
    `Find mail from ${sender}`,
    'Show source',
    'Download as .eml file',
  ]
  expect(have).toHaveLength(expected.length)
  for (const [i, want] of expected.entries()) {
    if (typeof want === 'string') expect(have[i]).toContain(want)
    else expect(have[i]).toMatch(want)
  }
  await expect(item(page, 'Not spam')).toHaveCount(0)
  await expect(item(page, 'Edit draft')).toHaveCount(0)
})

test('WM-LST-018: Open in new tab and Copy link carry the address of the conversation', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await fakeLogin(page)
  const subject = (await listRows(page).nth(1).locator('.subject').textContent()) as string
  await listRows(page).nth(1).click({ button: 'right' })
  await item(page, 'Copy link').click()
  const link = await page.evaluate(() => navigator.clipboard.readText())
  expect(link).toMatch(/\/webmail\/#\/mailbox\/[^/]+\/thread\/[^/]+$/)
  await listRows(page).nth(1).click({ button: 'right' })
  const popup = page.waitForEvent('popup')
  await item(page, 'Open in new tab').click()
  const tab = await popup
  await expect(tab).toHaveURL(link)
  await expect(tab.locator('.thread-subject')).toHaveText(subject)
})

test('WM-LST-018: Find mail from searches that sender; Download as .eml saves the message', async ({ page }) => {
  await fakeLogin(page)
  const row = listRows(page).first()
  const sender = (await row.locator('.from').textContent()) as string
  const subject = (await row.locator('.subject').textContent()) as string
  await row.click({ button: 'right' })
  const download = page.waitForEvent('download')
  await item(page, 'Download as .eml file').click()
  expect((await download).suggestedFilename()).toBe(`${subject}.eml`)
  await row.click({ button: 'right' })
  await item(page, `Find mail from ${sender}`).click()
  await expect(page).toHaveURL(/#\/search\/from%3A/)
  await expect(page.getByLabel('Search mail')).toHaveValue(/^from:/)
  await expect(listRows(page).first()).toBeVisible()
  for (const from of await listRows(page).locator('.from').allTextContents()) expect(from).toBe(sender)
})

test('WM-LST-018: in Drafts the menu says Edit draft and leaves out the reply items; Edit draft opens compose', async ({
  page,
}) => {
  await fakeLogin(page)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.locator('input[name=subject]').fill('A draft for the menu')
  await compose.getByLabel('Message').fill('Words')
  await expect(compose.locator('.save-state')).toHaveText('Draft saved', { timeout: 10_000 })
  await page.keyboard.press('Escape')
  await page.locator('[data-role=drafts] .folder-link').click()
  await listRows(page).first().click({ button: 'right' })
  await expect(item(page, 'Edit draft')).toBeVisible()
  for (const gone of ['Open', 'Reply', 'Reply all', 'Forward']) await expect(item(page, gone)).toHaveCount(0)
  await item(page, 'Edit draft').click()
  await expect(compose.locator('input[name=subject]')).toHaveValue('A draft for the menu')
  await expect(compose.getByLabel('Message')).toHaveValue(/^Words/)
})

test('WM-LST-018: in Junk the menu offers Not spam, which moves the mail to the Inbox; in Trash it says Delete forever', async ({
  page,
  request,
}) => {
  await fakeLogin(page)
  await page.locator('[data-role=inbox]').click()
  const subject = (await listRows(page).first().locator('.subject').textContent()) as string
  await listRows(page).first().click({ button: 'right' })
  await item(page, 'Report spam').click()
  await expect(toast(page)).toContainText('Marked 1 conversation as spam')
  await page.locator('[data-role=junk] .folder-link').click()
  await expect(listRows(page).first().locator('.subject')).toHaveText(subject)
  await listRows(page).first().click({ button: 'right' })
  await expect(item(page, 'Report spam')).toHaveCount(0)
  await expect(item(page, 'Delete forever')).toBeVisible()
  await item(page, 'Not spam').click()
  await expect(toast(page)).toContainText('Moved 1 conversation to Inbox')
  expect((await stored(request)).find((e) => e.subject === subject)?.mailboxes).toEqual(['Inbox'])
  await page.locator('[data-role=trash] .folder-link').click()
  await expect(listRows(page)).toHaveCount(0)
  await page.locator('[data-role=inbox] .folder-link').click()
  await listRows(page).first().click({ button: 'right' })
  await item(page, 'Delete').click()
  await page.locator('[data-role=trash] .folder-link').click()
  await listRows(page).first().click({ button: 'right' })
  await expect(item(page, 'Delete forever')).toBeVisible()
  await expect(item(page, 'Delete')).toHaveCount(0)
})

test('WM-LST-018: with two conversations selected the menu offers only the actions for all of them', async ({
  page,
}) => {
  await fakeLogin(page)
  await page.locator('[data-role=inbox]').click()
  await listRows(page).nth(0).getByRole('button', { name: 'Select' }).click()
  await listRows(page).nth(1).getByRole('button', { name: 'Select' }).click()
  await listRows(page).nth(1).click({ button: 'right' })
  const have = await names(page)
  expect(have).toHaveLength(6)
  for (const [i, want] of ['Archive', 'Delete', 'Move to', 'Mark', 'Flag', 'Report spam'].entries())
    expect(have[i]).toContain(want)
  await item(page, 'Delete').click()
  await expect(toast(page)).toContainText('Deleted 2 conversations')
})

test('WM-LST-018: Shift+F10 on the focused row opens the same menu with the first item focused', async ({ page }) => {
  await fakeLogin(page)
  await page.keyboard.press('j')
  await page.keyboard.press('Shift+F10')
  await expect(item(page, 'Open')).toBeFocused()
  await expect(menu(page)).toHaveAccessibleName('Conversation')
  await page.keyboard.press('Escape')
  await expect(menu(page)).toHaveCount(0)
})
