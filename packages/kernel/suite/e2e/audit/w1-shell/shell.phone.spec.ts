import { reset } from '../../webmail/support.ts'
import { useFake } from './fake.ts'
import { expect, fakeLogin, test } from './kit.ts'

useFake()

test.beforeEach(({ request, problems }) => {
  problems.allow.push(/Blocked script execution in 'about:srcdoc'/)
  return reset(request)
})

test('WM-SHL-011: the pencil in the top bar opens a full-screen empty draft, and only in Mail', async ({ page }) => {
  await fakeLogin(page)
  const bar = page.getByRole('banner')
  await expect(bar.getByRole('button', { name: 'Compose' })).toHaveAttribute('title', 'Compose (c)')
  await bar.getByRole('button', { name: 'Compose' }).click()
  const compose = page.getByRole('region', { name: 'Compose' })
  await expect(compose).toBeVisible()
  await expect(compose.getByRole('combobox', { name: 'To' })).toHaveValue('')
  await expect(compose.getByRole('textbox', { name: 'Subject' })).toHaveValue('')
  await expect(compose.getByLabel('Message')).toHaveValue('')
  const box = (await compose.boundingBox()) as { x: number; width: number }
  expect(box.x).toBe(0)
  expect(box.width).toBe(page.viewportSize()?.width)
  await compose.getByRole('button', { name: 'Close' }).click()
  await expect(compose).toHaveCount(0)
  await page.goto('/webmail/#/contacts')
  await expect(bar.getByRole('searchbox', { name: 'Search contacts' })).toBeVisible()
  await expect(bar.getByRole('button', { name: 'Compose' })).toHaveCount(0)
})

test('WM-SHL-007: the Folders button opens the drawer with a scrim and pushes one history entry', async ({ page }) => {
  await fakeLogin(page)
  const entries = () => page.evaluate(() => history.length)
  const before = await entries()
  await page.getByRole('banner').getByRole('button', { name: 'Folders' }).click()
  await expect(page.getByRole('navigation', { name: 'Folders' })).toBeInViewport()
  await expect(page.getByRole('navigation', { name: 'Apps' })).toBeInViewport()
  await expect(page.getByRole('button', { name: 'Close folders' })).toBeVisible()
  expect(await entries()).toBe(before + 1)
  await page
    .getByRole('button', { name: 'Close folders' })
    .click({ position: { x: (page.viewportSize()?.width ?? 360) - 4, y: 400 } })
  await expect(page.getByRole('navigation', { name: 'Folders' })).not.toBeInViewport()
  await expect(page).not.toHaveURL(/about:blank/)
  await expect(page.getByRole('searchbox', { name: 'Search mail' })).toBeVisible()
})

test('WM-CTX-004: on a phone the More actions button announces a menu and opens it below itself', async ({ page }) => {
  await fakeLogin(page)
  await page.keyboard.press('j')
  const more = page.getByRole('button', { name: 'More actions' })
  await expect(more).toHaveAttribute('aria-haspopup', 'menu')
  await more.click()
  const menu = page.getByRole('menu', { name: 'More actions' })
  await expect(menu).toBeVisible()
  const b = (await more.boundingBox()) as { y: number; height: number }
  expect(((await menu.boundingBox()) as { y: number }).y).toBeGreaterThanOrEqual(b.y + b.height - 1)
  await expect(menu.getByRole('menuitem')).not.toHaveCount(0)
})
