import { openIn } from '../../webmail/suite/localized.ts'
import { expect, signIn, test } from './support.ts'
import { countSearches, setUp } from './share-support.ts'

const HINT = 'Type at least 2 letters to search'

test('C9: the Share dialog lists nobody on open and says how many letters a search needs', async ({ page }) => {
  const { owner, folder, prefix, people } = await setUp()
  await signIn(page, owner)
  const searches = countSearches(page)
  await page.locator(`.folders [data-mailbox="${folder}"]`).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Share…', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: `Share folder “${folder}”` })
  const found = dialog.getByRole('list', { name: 'People and groups' })
  await expect(dialog.getByText(HINT)).toBeVisible()
  // the search is debounced: give it time to fire if it were going to
  await page.waitForTimeout(600)
  expect(searches()).toBe(0)
  await expect(found.getByRole('listitem')).toHaveCount(0)

  const field = dialog.getByLabel('Find people or groups')
  await field.fill('p')
  await page.waitForTimeout(600)
  expect(searches()).toBe(0)
  await expect(dialog.getByText(HINT)).toBeVisible()
  // spaces do not count
  await field.fill(' p ')
  await page.waitForTimeout(600)
  expect(searches()).toBe(0)

  await field.fill(prefix)
  for (const p of people) await expect(found.getByRole('button', { name: p.username })).toBeVisible()
  await expect(dialog.getByText(HINT)).toHaveCount(0)
  expect(searches()).toBeGreaterThan(0)

  // back under two letters: the people go, the hint returns
  await field.fill('p')
  await expect(found.getByRole('listitem')).toHaveCount(0)
  await expect(dialog.getByText(HINT)).toBeVisible()
})

test('C9: two letters are enough to find a person and share with them', async ({ page }) => {
  const { owner, folder, prefix, people } = await setUp()
  await signIn(page, owner)
  await page.locator(`.folders [data-mailbox="${folder}"]`).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Share…', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: `Share folder “${folder}”` })
  await dialog.getByLabel('Find people or groups').fill(prefix.slice(0, 2))
  await expect(dialog.getByRole('button', { name: people[0]?.username as string })).toBeVisible()
  await dialog.getByRole('button', { name: people[0]?.username as string }).click()
  await expect(dialog.getByRole('list', { name: 'People' }).getByText(people[0]?.username as string)).toBeVisible()
})

test('C9: the hint reads in French', async ({ page }) => {
  const { owner, folder } = await setUp()
  await signIn(page, owner)
  await openIn(page, 'fr-CA', '')
  await page.locator(`.folders [data-mailbox="${folder}"]`).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Partager…' }).click()
  await expect(page.getByRole('dialog').getByText('Tapez au moins 2 lettres pour rechercher')).toBeVisible()
})
