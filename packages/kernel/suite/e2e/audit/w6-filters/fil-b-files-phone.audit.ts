import { expect, test } from '@playwright/test'
import { Api, openFiles, READ, rowNamed, sandbox } from '../../webmail/files-support.ts'
import { evidence, freshUser, knownBug, watch } from './fil-b-support.ts'

test.use({ serviceWorkers: 'block' })

const topNew = (page: import('@playwright/test').Page) => page.getByRole('banner').getByRole('button', { name: 'New' })

test('WM-FIL-062: on a phone a tapped file opens a details page by route, with Download and Close; Close returns to the list', async ({
  page,
  browserName,
}) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'phone details')
  const id = await a.put(box.id, 'report.pdf', Api.bytes(2048), 'application/pdf')
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)
  await rowNamed(page, 'report.pdf').tap()
  await expect.poll(() => page.evaluate(() => location.hash)).toBe(`#/files/folder/${box.id}/node/${id}`)
  const details = page.locator('.files-details')
  await expect(details).toContainText('2.0 KB (2,048 bytes)')
  await expect(details.getByRole('button', { name: 'Download' })).toBeVisible()
  const view = page.viewportSize() as { width: number }
  const at = (await details.boundingBox()) as { x: number; width: number }
  expect(at.x).toBeLessThanOrEqual(1)
  expect(at.width).toBeGreaterThanOrEqual(view.width - 1)
  await expect(page.locator('.files-items')).not.toBeInViewport()
  await details.getByRole('button', { name: 'Close the details' }).tap()
  await expect.poll(() => page.evaluate(() => location.hash)).toBe(box.hash)
  await expect(rowNamed(page, 'report.pdf')).toBeVisible()
  await expect(details).toBeHidden()

  // the route alone opens the page
  await page.goto(`/webmail/#/files/folder/${box.id}/node/${id}`)
  await expect(page.locator('.files-details')).toContainText('report.pdf')
  await expect(page.locator('.files-details').getByRole('button', { name: 'Download' })).toBeVisible()
  expect(found.problems).toEqual([])
})

test('WM-FIL-068: the ⋯ button of a row opens the Actions menu under the button', async ({ page, browserName }) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'phone more')
  await a.put(box.id, 'f.txt', 'x')
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)
  const button = rowNamed(page, 'f.txt').getByRole('button', { name: 'More actions' })
  await button.tap()
  const menu = page.getByRole('menu', { name: 'Actions' })
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: /^Rename/ })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: /^Delete/ })).toBeVisible()
  const under = (await button.boundingBox()) as { y: number; height: number }
  const at = (await menu.boundingBox()) as { x: number; y: number; width: number; height: number }
  const view = page.viewportSize() as { width: number; height: number }
  expect(at.y).toBeGreaterThanOrEqual(under.y + under.height - 2)
  expect(at.x).toBeGreaterThanOrEqual(0)
  expect(at.x + at.width).toBeLessThanOrEqual(view.width + 1)
  expect(at.y + at.height).toBeLessThanOrEqual(view.height + 1)
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  expect(found.problems).toEqual([])
})

test('WM-FIL-087: the top-bar New menu has Upload files and New folder, and makes a folder', async ({
  page,
  browserName,
}) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'phone new')
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)
  await topNew(page).tap()
  await expect(page.getByRole('menuitem')).toHaveText([/^Upload files/, /^New folder/])
  await page.getByRole('menuitem', { name: /^New folder/ }).tap()
  const field = page.getByLabel('Folder name')
  await expect(field).toBeFocused()
  await field.fill('Phone folder')
  await field.press('Enter')
  await expect(rowNamed(page, 'Phone folder')).toBeVisible()
  expect(await a.find(box.id, 'Phone folder')).toBeTruthy()
  expect(found.problems).toEqual([])
})

test('WM-FIL-087: the top-bar New button is disabled in a folder shared as Can view', async ({ page, browserName }) => {
  knownBug('B03', 'the New button (sidebar, and top bar on a phone) is enabled in a folder shared as Can view')
  const owner = await freshUser()
  const sharee = await freshUser()
  const [o, s] = await Promise.all([Api.as(owner), Api.as(sharee)])
  const box = await sandbox(o, 'phone view only')
  await o.put(box.id, 'plan.txt', 'x')
  await o.share(box.id, await o.principalId(sharee.username), READ)
  await s.subscribe(o.accountId, box.id)
  await openFiles(page, browserName, `#/account/${o.accountId}/files/folder/${box.id}`, sharee)
  await expect(rowNamed(page, 'plan.txt')).toBeVisible()
  await evidence(page, `w6-filters-B03-phone-${test.info().project.name}`)
  await expect(topNew(page)).toBeDisabled({ timeout: 3000 })
})
