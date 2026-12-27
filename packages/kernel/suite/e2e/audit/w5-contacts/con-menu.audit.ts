import type { Page } from '@playwright/test'
import {
  answerConfirm,
  bugShot,
  type Json,
  cardRows,
  contactsReady,
  expect,
  Jmap,
  newUser,
  rowOf,
  test,
  type User,
} from './support.ts'

type SignIn = (u: User, h?: string) => Promise<void>

const person = (name: string, email: string | null = `${name.split(' ')[0]?.toLowerCase()}@example.org`): Json => ({
  name: { full: name },
  ...(email === null ? {} : { emails: { e1: { address: email } } }),
})

async function listWith(page: Page, signIn: SignIn, label: string, cards: Json[]) {
  const user = await newUser(label)
  const jmap = await Jmap.as(user)
  const ids: string[] = []
  for (const card of cards) ids.push(await jmap.createCard(card))
  await signIn(user, '#/contacts')
  await contactsReady(page)
  return { jmap, ids, user }
}

const item = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })

test('WM-CON-045: the row menu opens by right-click, or by Shift+F10 with Open focused; Open opens the card', async ({
  page,
  signIn,
}) => {
  const { ids } = await listWith(page, signIn, 'con045', [person('Menu Mouse'), person('Menu Keys')])
  await rowOf(page, 'Menu Mouse').click({ button: 'right' })
  await expect(page.getByRole('menu')).toBeVisible()
  await item(page, 'Open').click()
  await expect(page).toHaveURL(new RegExp(`#/contacts/${ids[0]}$`))
  await expect(page.getByRole('article', { name: 'Menu Mouse' })).toBeVisible()

  await rowOf(page, 'Menu Keys').focus()
  await page.keyboard.press('Shift+F10')
  await expect(item(page, 'Open')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(new RegExp(`#/contacts/${ids[1]}$`))
  await expect(page.getByRole('article', { name: 'Menu Keys' })).toBeVisible()
  // Escape closes a menu without acting
  await rowOf(page, 'Menu Mouse').click({ button: 'right' })
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(page).toHaveURL(new RegExp(`#/contacts/${ids[1]}$`))
})

test('WM-CON-046: Open in new tab opens the card in a new page', async ({ page, signIn, context }) => {
  const { ids } = await listWith(page, signIn, 'con046', [person('Tab Person')])
  await rowOf(page, 'Tab Person').click({ button: 'right' })
  const popup = context.waitForEvent('page')
  await item(page, 'Open in new tab').click()
  const tab = await popup
  await tab.waitForLoadState()
  expect(tab.url()).toMatch(new RegExp(`/webmail/#/contacts/${ids[0]}$`))
  await expect(tab.getByRole('article', { name: 'Tab Person' })).toBeVisible()
  await tab.close()
})

test('WM-CON-047: Copy link puts the full URL on the clipboard and says so', async ({
  page,
  signIn,
  context,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'clipboard permissions are a Chromium feature of the harness')
  const { ids } = await listWith(page, signIn, 'con047', [person('Link Person')])
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await rowOf(page, 'Link Person').click({ button: 'right' })
  await item(page, 'Copy link').click()
  await expect(page.getByRole('status')).toContainText('Link copied')
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  expect(copied).toBe(`${new URL(page.url()).origin}/webmail/#/contacts/${ids[0]}`)
})

test('WM-CON-048: Copy address copies the address; Write to and Copy address are absent without an email', async ({
  page,
  signIn,
  context,
  browserName,
}) => {
  await listWith(page, signIn, 'con048', [person('Mail Person', 'mp@example.org'), person('No Mail', null)])
  if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await rowOf(page, 'Mail Person').click({ button: 'right' })
  await expect(item(page, 'Write to')).toBeVisible()
  await item(page, 'Copy address').click()
  await expect(page.getByRole('status')).toContainText('Address copied')
  if (browserName === 'chromium')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('mp@example.org')
  await rowOf(page, 'No Mail').click({ button: 'right' })
  await expect(item(page, 'Open')).toBeVisible()
  await expect(item(page, 'Write to')).toHaveCount(0)
  await expect(item(page, 'Copy address')).toHaveCount(0)
  await expect(item(page, 'Invite to an event')).toHaveCount(0)
})

test('WM-CON-048: Write to opens Compose with the address', async ({ page, signIn }) => {
  test.fail(
    true,
    "BUG w5-contacts-03: Write, the email link and the row menu's Write to open no compose window on the Contacts screen",
  )
  await listWith(page, signIn, 'con048b', [person('Mail Person', 'mp@example.org')])
  await rowOf(page, 'Mail Person').click({ button: 'right' })
  await item(page, 'Write to').click()
  await bugShot(page, 'w5-contacts-03', () =>
    expect(page.getByRole('region', { name: 'Compose' }).locator('input[name=to]')).toHaveValue(
      'Mail Person <mp@example.org>, ',
      {
        timeout: 3000,
      },
    ),
  )
})

test('WM-CON-052: Delete… asks first; Cancel keeps the row; Delete removes it and, if it was open, returns to the list', async ({
  page,
  signIn,
}) => {
  const { jmap, ids } = await listWith(page, signIn, 'con052', [person('Gone Soon'), person('Stays Put')])
  await rowOf(page, 'Gone Soon').click()
  await expect(page).toHaveURL(new RegExp(`#/contacts/${ids[0]}$`))
  await rowOf(page, 'Gone Soon').click({ button: 'right' })
  await item(page, 'Delete…').click()
  await expect(page.getByRole('dialog', { name: 'Delete Gone Soon?' })).toBeVisible()
  await answerConfirm(page, 'Cancel')
  await expect(rowOf(page, 'Gone Soon')).toHaveCount(1)
  await rowOf(page, 'Gone Soon').click({ button: 'right' })
  await item(page, 'Delete…').click()
  await answerConfirm(page, 'Delete')
  await expect(rowOf(page, 'Gone Soon')).toHaveCount(0)
  await expect(page).toHaveURL(/#\/contacts$/)
  await expect(cardRows(page)).toHaveCount(1)
  expect((await jmap.cards()).map((c) => c.name.full)).toEqual(['Stays Put'])
})

test('WM-CON-053: a company Directory entry offers no edit, delete or VIP in its menu', async ({ page, signIn }) => {
  const { user } = await listWith(page, signIn, 'con053', [])
  await page.locator('[data-book=Directory] .folder-link').click()
  await page.getByLabel('Search contacts').fill('alice@suite.test')
  const row = cardRows(page).filter({ hasText: 'alice@suite.test' }).first()
  await expect(row).toBeVisible()
  await row.click({ button: 'right' })
  await expect(page.getByRole('menuitem')).toHaveText([
    'Open',
    'Open in new tab',
    'Copy link',
    'Write to',
    'Invite to an event',
    'Copy address',
  ])
  expect(user.username).toBeTruthy()
})
