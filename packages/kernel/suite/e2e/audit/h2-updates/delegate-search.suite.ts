import { openIn } from '../../webmail/suite/localized.ts'
import { expect, signIn, test } from './support.ts'
import { countSearches, setUp } from './share-support.ts'

const HINT = 'Type at least 2 letters to search'

async function openDialog(page: import('@playwright/test').Page) {
  await page.getByRole('button', { name: 'Add a delegate' }).click()
  return page.getByRole('dialog', { name: 'Add a delegate' })
}

test('C9: the delegate dialog lists nobody on open and a search starts at two letters', async ({ page }) => {
  const { owner, prefix, people } = await setUp()
  await signIn(page, owner, '#/settings/delegation')
  const searches = countSearches(page)
  const dialog = await openDialog(page)
  const found = dialog.getByRole('list', { name: 'People' })
  await expect(dialog.getByText(HINT)).toBeVisible()
  // the search is debounced: give it time to fire if it were going to
  await page.waitForTimeout(600)
  expect(searches()).toBe(0)
  await expect(found.getByRole('listitem')).toHaveCount(0)

  const field = dialog.getByLabel('Find a person')
  await field.fill(' p ')
  await page.waitForTimeout(600)
  expect(searches()).toBe(0)
  await expect(dialog.getByText(HINT)).toBeVisible()

  await field.fill(prefix)
  for (const p of people) await expect(found.getByRole('button', { name: p.username })).toBeVisible()
  await expect(dialog.getByText(HINT)).toHaveCount(0)
  expect(searches()).toBeGreaterThan(0)

  await field.fill('p')
  await expect(found.getByRole('listitem')).toHaveCount(0)
  await expect(dialog.getByText(HINT)).toBeVisible()
})

test('C9: two letters are enough to find a delegate and pick them', async ({ page }) => {
  const { owner, prefix, people } = await setUp()
  await signIn(page, owner, '#/settings/delegation')
  const dialog = await openDialog(page)
  const field = dialog.getByLabel('Find a person')
  // two letters match every earlier test user too, and the server answers with 20: the list is not this test's people
  await field.fill(prefix.slice(0, 2))
  await expect(dialog.getByRole('list', { name: 'People' }).getByRole('button').first()).toBeVisible()
  await field.fill(prefix)
  await dialog.getByRole('button', { name: people[0]?.username as string }).click()
  await expect(page.getByRole('dialog', { name: `Delegate: ${people[0]?.username}` })).toBeVisible()
})

test('C9: the delegate dialog hint reads in French', async ({ page }) => {
  const { owner } = await setUp()
  await signIn(page, owner)
  await openIn(page, 'fr-CA', '#/settings/delegation')
  await page.getByRole('button', { name: 'Ajouter une personne déléguée' }).click()
  await expect(page.getByRole('dialog').getByText('Tapez au moins 2 lettres pour rechercher')).toBeVisible()
})
