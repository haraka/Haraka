import { expect, test } from '@playwright/test'
import { Api, EDIT, openFiles, READ, rowNamed, sandbox } from '../../webmail/files-support.ts'
import { evidence, freshUser, knownBug, watch } from './fil-b-support.ts'

test.use({ serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'] })

/** An owner and a sharee, each with a user of their own; the sharee has `rights` in a new folder. */
async function share(label: string, rights: Record<string, boolean>) {
  const owner = await freshUser()
  const sharee = await freshUser()
  const [o, s] = await Promise.all([Api.as(owner), Api.as(sharee)])
  const box = await sandbox(o, label)
  await o.put(box.id, 'plan.txt', 'the plan')
  await o.share(box.id, await o.principalId(sharee.username), rights)
  await s.subscribe(o.accountId, box.id)
  return { o, s, owner, sharee, box, hash: `#/account/${o.accountId}/files/folder/${box.id}` }
}

const side = (page: import('@playwright/test').Page) => page.getByRole('navigation', { name: 'Files' })

test('WM-FIL-071: Shared with me says so when empty, then lists folders by owner with the access level and a menu', async ({
  page,
  browserName,
  context,
}) => {
  const owner = await freshUser()
  const sharee = await freshUser()
  const [o, s] = await Promise.all([Api.as(owner), Api.as(sharee)])
  const found = watch(page)
  await openFiles(page, browserName, '#/files/shared', sharee)
  const overview = page.locator('.files-shared-overview')
  await expect(overview.getByRole('heading', { name: 'Shared with me' })).toBeVisible()
  await expect(overview).toContainText(
    'Nothing has been shared with you yet. When someone shares a folder, it appears here.',
  )

  const viewOnly = await sandbox(o, 'overview view')
  const editable = await sandbox(o, 'overview edit')
  const pid = await o.principalId(sharee.username)
  await o.share(viewOnly.id, pid, READ)
  await o.share(editable.id, pid, EDIT)
  await s.subscribe(o.accountId, viewOnly.id)
  await s.subscribe(o.accountId, editable.id)
  await page.reload()
  await expect(page.locator('.files-list[data-status=ready]')).toBeVisible()
  await expect(overview.locator('.shared-owner')).toHaveCount(1)
  await expect(overview.locator('.shared-owner h3')).toContainText(/alice|filb|suite\.test/i)
  const view = overview.locator('.folder', { hasText: viewOnly.name })
  const edit = overview.locator('.folder', { hasText: editable.name })
  await expect(view).toContainText('Can view')
  await expect(edit).toContainText('Can edit')

  await view.click({ button: 'right' })
  expect(await page.getByRole('menu').getByRole('menuitem').allInnerTexts()).toEqual([
    'Open',
    'Open in new tab',
    'Copy link',
    'Hide',
  ])
  const link = `${new URL(page.url()).origin}/webmail/#/account/${o.accountId}/files/folder/${viewOnly.id}`
  const [popup] = await Promise.all([
    context.waitForEvent('page'),
    page.getByRole('menuitem', { name: 'Open in new tab' }).click(),
  ])
  await popup.waitForLoadState()
  expect(popup.url()).toBe(link)
  await popup.close()
  await view.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Copy link' }).click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link)
  await view.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Open', exact: true }).click()
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText(viewOnly.name)
  await expect(rowNamed(page, 'plan.txt')).toHaveCount(0)
  expect(found.problems).toEqual([])
})

test('WM-FIL-074: the sidebar New menu uploads into a shared folder the sharee may edit', async ({
  page,
  browserName,
}) => {
  const w = await share('new upload', EDIT)
  const found = watch(page)
  await openFiles(page, browserName, w.hash, w.sharee)
  await expect(rowNamed(page, 'plan.txt')).toBeVisible()
  const create = side(page).getByRole('button', { name: 'New', exact: true })
  await expect(create).toBeEnabled()
  await create.click()
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('menuitem', { name: 'Upload files' }).click(),
  ])
  await chooser.setFiles({ name: 'from-new.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') })
  await expect(rowNamed(page, 'from-new.txt')).toBeVisible()
  expect(await w.o.find(w.box.id, 'from-new.txt')).toBeTruthy()
  expect(found.problems).toEqual([])
})

test('WM-FIL-074: the sidebar New menu makes a folder in a shared folder the sharee may edit', async ({
  page,
  browserName,
}) => {
  knownBug('B02', 'New → New folder in the sidebar does nothing inside a shared folder')
  const w = await share('new folder', EDIT)
  await openFiles(page, browserName, w.hash, w.sharee)
  await expect(rowNamed(page, 'plan.txt')).toBeVisible()
  await side(page).getByRole('button', { name: 'New', exact: true }).click()
  await page.getByRole('menuitem', { name: 'New folder' }).click()
  await evidence(page, 'w6-filters-B02')
  const field = page.getByLabel('Folder name')
  await expect(field).toBeVisible({ timeout: 3000 })
  await field.fill('Made by sharee')
  await page.keyboard.press('Enter')
  await expect(rowNamed(page, 'Made by sharee')).toBeVisible()
  expect(await w.o.find(w.box.id, 'Made by sharee')).toBeTruthy()
})

test('WM-FIL-074: the sidebar New button is disabled in a folder shared as Can view', async ({ page, browserName }) => {
  knownBug('B03', 'the sidebar New button is enabled in a folder shared as Can view')
  const w = await share('new view only', READ)
  await openFiles(page, browserName, w.hash, w.sharee)
  await expect(rowNamed(page, 'plan.txt')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Upload' })).toBeDisabled()
  await evidence(page, 'w6-filters-B03')
  const create = side(page).getByRole('button', { name: 'New', exact: true })
  await expect(create).toBeDisabled({ timeout: 3000 })
  await expect(create).toHaveAttribute('title', 'You can only view this folder')
})

test('WM-FIL-073: inside a shared folder the sidebar does not show My files as the place you are in', async ({
  page,
  browserName,
}) => {
  knownBug('B04', 'the sidebar marks My files as the current place while a shared folder is open')
  const w = await share('place mark', EDIT)
  await openFiles(page, browserName, w.hash, w.sharee)
  await expect(rowNamed(page, 'plan.txt')).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText(w.box.name)
  await evidence(page, 'w6-filters-B04')
  await expect(side(page).getByRole('button', { name: 'My files' })).not.toHaveAttribute('aria-current', 'page', {
    timeout: 3000,
  })
})

test('WM-FIL-073: the Search files box filters a shared folder as it does your own', async ({ page, browserName }) => {
  knownBug('B05', 'the Search files box does nothing inside a shared folder')
  const w = await share('filter shared', EDIT)
  await w.o.put(w.box.id, 'banana.txt', 'x')
  await openFiles(page, browserName, w.hash, w.sharee)
  await expect(rowNamed(page, 'plan.txt')).toBeVisible()
  await expect(rowNamed(page, 'banana.txt')).toBeVisible()
  await page.getByLabel('Search files').fill('nan')
  await evidence(page, 'w6-filters-B05')
  await expect(rowNamed(page, 'banana.txt')).toBeVisible()
  await expect(rowNamed(page, 'plan.txt')).toHaveCount(0, { timeout: 3000 })
})
