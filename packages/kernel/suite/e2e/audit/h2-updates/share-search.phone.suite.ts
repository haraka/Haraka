import { suiteLogin } from '../../webmail/phone.ts'
import { expect, test } from './support.ts'
import { countSearches, setUp } from './share-support.ts'

// WebKit gets its session cookie by hand (suiteLogin) and the worker is blocked so the routes see every request
test.use({ serviceWorkers: 'block', expectedErrors: [/Blocked by Web Inspector/] })

test('C9: on a phone the Share dialog lists nobody on open and a search starts at two letters', async ({
  page,
  browserName,
}) => {
  const { owner, folder, prefix, people } = await setUp()
  await suiteLogin(page, browserName, owner)
  const searches = countSearches(page)
  await page.getByRole('banner').getByRole('button', { name: 'Folders' }).click()
  await page.locator(`.folder[data-mailbox="${folder}"]`).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Share…' }).tap()
  const dialog = page.getByRole('dialog', { name: `Share folder “${folder}”` })
  const found = dialog.getByRole('list', { name: 'People and groups' })
  await expect(dialog.getByText('Type at least 2 letters to search')).toBeVisible()
  await page.waitForTimeout(600)
  expect(searches()).toBe(0)
  await expect(found.getByRole('listitem')).toHaveCount(0)

  await dialog.getByLabel('Find people or groups').fill(prefix)
  for (const p of people) await expect(found.getByRole('button', { name: p.username })).toBeVisible()
  await expect(dialog.getByText('Type at least 2 letters to search')).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})
