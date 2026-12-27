import { reset } from '../../webmail/support.ts'
import { useFake } from './fake.ts'
import { subjects } from './helpers.ts'
import { expect, fakeLogin, listRows, test } from './kit.ts'

useFake()

test.beforeEach(({ request }) => reset(request))

test('WM-SRC-011: Find mail in the menu of a person searches what they sent or received', async ({ page }) => {
  await fakeLogin(page)
  await listRows(page).first().click()
  const message = page.locator('.message.expanded').last()
  await message.locator('.recipients .person').first().focus()
  await page.keyboard.press('Enter')
  await page.getByRole('menuitem', { name: 'Find mail', exact: true }).click()
  await expect(page).toHaveURL(/#\/search\//)
  expect(decodeURIComponent(new URL(page.url()).hash.replace('#/search/', ''))).toBe(
    'from:alice@example.com OR to:alice@example.com',
  )
  await expect(page.getByLabel('Search mail')).toHaveValue('from:alice@example.com OR to:alice@example.com')
  await expect(listRows(page).first()).toBeVisible()

  await page.goto('/webmail/#/')
  await listRows(page).first().click()
  const sender = (await page.locator('.message.expanded').last().locator('.sender').textContent()) as string
  await page.locator('.message.expanded').last().locator('.message-head').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Find mail', exact: true }).click()
  const query = decodeURIComponent(new URL(page.url()).hash.replace('#/search/', ''))
  expect(query).toMatch(/^from:\S+@\S+ OR to:\S+@\S+$/)
  expect(sender.length).toBeGreaterThan(0)
})

test('WM-SRC-012: the search is in the address: a reload shows it again, and closing a result returns to the same search', async ({
  page,
}) => {
  await fakeLogin(page)
  await page.getByLabel('Search mail').fill('from:carol')
  await expect(page).toHaveURL(/#\/search\/from%3Acarol$/)
  await expect(listRows(page).first()).toBeVisible()
  const found = await subjects(page)
  expect(found.length).toBeGreaterThan(2)
  await page.reload()
  await expect(page.getByLabel('Search mail')).toHaveValue('from:carol')
  await expect.poll(() => subjects(page)).toEqual(found)

  await listRows(page).nth(1).click()
  await expect(page).toHaveURL(/#\/search\/from%3Acarol\/thread\//)
  await expect(page.locator('.thread-subject')).toHaveText(found[1] as string)
  await page.keyboard.press('u')
  await expect(page).toHaveURL(/#\/search\/from%3Acarol$/)
  await expect(page.getByLabel('Search mail')).toHaveValue('from:carol')
  await expect.poll(() => subjects(page)).toEqual(found)
  await listRows(page).nth(1).click()
  await page.reload()
  await expect(page.locator('.thread-subject')).toHaveText(found[1] as string)
  await page.getByRole('button', { name: 'Back' }).click()
  await expect(page).toHaveURL(/#\/search\/from%3Acarol$/)
})

test('WM-SRC-013: typing in the search box of Settings leaves Settings and searches mail', async ({ page }) => {
  await fakeLogin(page)
  await page.getByRole('button', { name: 'Settings' }).first().click()
  await expect(page).toHaveURL(/#\/settings/)
  const search = page.getByRole('searchbox', { name: 'Search mail' })
  await expect(search).toHaveAttribute('placeholder', 'Search mail')
  await search.fill('from:carol')
  await expect(page).toHaveURL(/#\/search\/from%3Acarol/)
  await expect(page.locator('.settings')).toHaveCount(0)
  await expect(listRows(page).first()).toBeVisible()
  for (const from of await listRows(page).locator('.from').allTextContents()) expect(from).toBe('Carol Danvers')
})
