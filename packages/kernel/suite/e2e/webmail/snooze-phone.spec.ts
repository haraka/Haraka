import { expect, type Page, test } from '@playwright/test'
import { login, reset, rows } from './support.ts'

const snooze = (page: Page) => page.getByRole('dialog', { name: 'Snooze until' })
const toast = (page: Page) => page.getByRole('status')

test.beforeEach(async ({ request, page }) => {
  await reset(request, 60, { snooze: true })
  await login(page)
})

/** The open conversation's menu on a phone: More actions, then Snooze. */
async function openPicker(page: Page): Promise<void> {
  await rows(page).first().tap()
  await expect(page.locator('.thread-subject')).toBeVisible()
  await page.getByRole('button', { name: 'More actions' }).tap()
  await page.getByRole('menuitem', { name: 'Snooze' }).tap()
  await expect(snooze(page)).toBeVisible()
}

test('the reader menu has Snooze, and the picker has 44px choices and a date field', async ({ page }) => {
  await openPicker(page)
  const dialog = snooze(page)
  for (const item of await dialog.getByRole('menuitem').all()) {
    const box = await item.boundingBox()
    expect(box?.height).toBeGreaterThanOrEqual(44)
  }
  const field = await dialog.getByLabel('Wake date and time').boundingBox()
  expect(field?.height).toBeGreaterThanOrEqual(44)
  const view = page.viewportSize()
  const frame = await dialog.boundingBox()
  expect((frame?.x ?? 0) + (frame?.width ?? 0)).toBeLessThanOrEqual(view?.width ?? 0)
  await dialog.getByRole('menuitem').first().tap()
  await expect(toast(page)).toContainText('Snoozed 1 conversation until')
})

test.describe('screenshots', () => {
  test.skip(process.env.SNOOZE_SHOTS === undefined, 'set SNOOZE_SHOTS to a directory to write them')
  test('the picker', async ({ page }, info) => {
    await openPicker(page)
    await page.screenshot({ path: `${process.env.SNOOZE_SHOTS}/phone-menu-${info.project.name}.png` })
  })
})
