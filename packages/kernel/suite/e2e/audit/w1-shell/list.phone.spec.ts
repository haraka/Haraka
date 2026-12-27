import { reset } from '../../webmail/support.ts'
import { useFake } from './fake.ts'
import { toast } from './helpers.ts'
import { expect, fakeLogin, listRows, test } from './kit.ts'

useFake()

test.beforeEach(({ request }) => reset(request))

test('WM-LST-011: on a phone a row has no hover buttons', async ({ page }) => {
  await fakeLogin(page)
  await expect(listRows(page).first().locator('.row-actions')).toBeHidden()
  await expect(listRows(page).first().locator('.row-act:visible')).toHaveCount(0)
})

test('WM-FLD-003: a folder picked in the drawer opens its mail at its address and closes the drawer', async ({
  page,
}) => {
  await fakeLogin(page)
  const drawer = page.getByRole('navigation', { name: 'Folders' })
  await expect(drawer).not.toBeInViewport()
  await page.getByRole('banner').getByRole('button', { name: 'Folders' }).click()
  await expect(drawer).toBeInViewport()
  await drawer.locator('[data-role=archive] .folder-link').tap()
  await expect(page).toHaveURL(/#\/mailbox\/[^/]+$/)
  await expect(drawer).not.toBeInViewport()
  await expect(listRows(page).first()).toBeVisible()
  await page.getByRole('banner').getByRole('button', { name: 'Folders' }).click()
  await expect(drawer.locator('[data-role=archive] .folder-link')).toHaveAttribute('aria-current', 'page')
})

test('WM-ACT-001: on a phone the toolbar is one row and Spam and Flag move into More actions', async ({ page }) => {
  await fakeLogin(page)
  await listRows(page).first().getByRole('button', { name: 'Select' }).tap()
  const bar = page.getByRole('toolbar', { name: 'Actions' })
  await expect(bar.getByRole('button', { name: 'Archive' })).toBeVisible()
  await expect(bar.getByRole('button', { name: 'Spam' })).toBeHidden()
  await expect(bar.getByRole('button', { name: /^Flag/ })).toBeHidden()
  await bar.getByRole('button', { name: 'More actions' }).tap()
  const menu = page.getByRole('menu', { name: 'More actions' })
  await menu.getByRole('menuitem', { name: 'Flag', exact: true }).tap()
  await expect(toast(page)).toContainText('Flagged 1 conversation')
  await expect(listRows(page).first().locator('.flag')).toBeVisible()
})
