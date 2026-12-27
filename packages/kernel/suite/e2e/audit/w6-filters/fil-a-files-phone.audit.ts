import { expect, type Locator, type Page, test } from '@playwright/test'
import { fitsPhone } from '../../webmail/phone.ts'
import { ALICE, Api, openFiles, rowNamed, sandbox, tray, watch } from './fil-a-support.ts'

test.use({ serviceWorkers: 'block' })

const top = (page: Page) => page.getByRole('banner')

/** A touch as the page's handlers read it: WebKit builds a Touch only from a real device, so these are plain events. */
function touch(type: string, el: Element, points: { x: number; y: number }[], ended = false): void {
  const list = points.map((p) => ({ identifier: 1, target: el, clientX: p.x, clientY: p.y }))
  const ev = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperties(ev, {
    touches: { value: ended ? [] : list },
    targetTouches: { value: ended ? [] : list },
    changedTouches: { value: list },
  })
  el.dispatchEvent(ev)
}

async function longPress(target: Locator): Promise<void> {
  await target.evaluate(async (el, touchFn) => {
    const send = new Function(`return ${touchFn}`)() as typeof touch
    const r = el.getBoundingClientRect()
    const at = [{ x: r.left + 80, y: r.top + r.height / 2 }]
    send('touchstart', el, at)
    await new Promise((resolve) => setTimeout(resolve, 650))
    send('touchend', el, at, true)
  }, touch.toString())
}

test('WM-FIL-004: on a phone a row shows kind-aware name, size and date on its second line; WM-FIL-010 the up arrow and WM-FIL-011 a tap open folders and files', async ({
  page,
  browserName,
}) => {
  const a = await Api.as(ALICE)
  const box = await sandbox(a, 'phone rows')
  const sub = await a.mkdir(box.id, 'Invoices')
  await a.put(sub, 'inner.txt', Api.bytes(2048), 'text/plain')
  const bad = watch(page)
  await openFiles(page, browserName, box.hash)
  await expect(rowNamed(page, 'Invoices')).toHaveAttribute('aria-label', /^Invoices, Folder, —, modified /)
  await rowNamed(page, 'Invoices').tap()
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('Invoices')
  await expect(page).toHaveURL(new RegExp(`/folder/${sub}$`))
  await expect(rowNamed(page, 'inner.txt').locator('.files-sub')).toHaveText(/^2\.0 KB · /)
  await page.getByRole('button', { name: 'Up one folder' }).tap()
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText(box.name)
  await expect(rowNamed(page, 'Invoices')).toBeVisible()
  expect(bad.problems).toEqual([])
})

test('WM-FIL-021: long press starts selection, a tap extends it, and the bar acts: Download for one file, Delete with Undo, Clear', async ({
  page,
  browserName,
}, info) => {
  const a = await Api.as(ALICE)
  const box = await sandbox(a, 'phone sel')
  await a.put(box.id, 'one.txt', 'one')
  await a.put(box.id, 'two.txt', 'two')
  await a.put(box.id, 'three.txt', 'three')
  await openFiles(page, browserName, box.hash)
  const bar = page.getByRole('toolbar', { name: 'Selection' })
  await longPress(rowNamed(page, 'one.txt'))
  await expect(bar.locator('.sel-count')).toHaveText('1 selected')
  await expect(bar.getByRole('button', { name: 'Download', exact: true })).toBeVisible()
  await rowNamed(page, 'two.txt').tap()
  await expect(bar.locator('.sel-count')).toHaveText('2 selected')
  await expect(rowNamed(page, 'one.txt')).toHaveAttribute('aria-selected', 'true')
  await expect(rowNamed(page, 'two.txt')).toHaveAttribute('aria-selected', 'true')
  await expect(rowNamed(page, 'three.txt')).toHaveAttribute('aria-selected', 'false')
  await expect(bar.getByRole('button', { name: 'Download', exact: true })).toHaveCount(0)
  await bar.getByRole('button', { name: 'Delete', exact: true }).tap()
  await expect(page.locator('.toast')).toContainText('Deleted 2 items')
  await expect(rowNamed(page, 'one.txt')).toHaveCount(0)
  await page.locator('.toast').getByRole('button', { name: 'Undo' }).tap()
  await expect(rowNamed(page, 'one.txt')).toBeVisible()
  await expect(rowNamed(page, 'two.txt')).toBeVisible()
  await longPress(rowNamed(page, 'three.txt'))
  await expect(bar.locator('.sel-count')).toHaveText('1 selected')
  await bar.getByRole('button', { name: 'Clear the selection' }).tap()
  await expect(bar).toHaveCount(0)
  await fitsPhone(page, info, 'files-after-selection', [top(page).getByRole('button', { name: 'New' })])
})

test('WM-FIL-025: New in the top bar uploads through the picker; WM-FIL-040 makes a folder; WM-FIL-043 renames from More actions; WM-FIL-045 the picker makes a folder', async ({
  page,
  browserName,
}, info) => {
  const a = await Api.as(ALICE)
  const box = await sandbox(a, 'phone new')
  await a.put(box.id, 'old.txt', 'x')
  const bad = watch(page)
  await openFiles(page, browserName, box.hash)
  await top(page).getByRole('button', { name: 'New' }).tap()
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('menuitem', { name: 'Upload files' }).tap(),
  ])
  await chooser.setFiles([{ name: 'phone-up.txt', mimeType: 'text/plain', buffer: Buffer.from('p') }])
  await expect(tray(page)).toContainText('Uploaded 1 file')
  await expect(rowNamed(page, 'phone-up.txt')).toBeVisible()
  expect(await a.find(box.id, 'phone-up.txt')).toBeTruthy()

  await top(page).getByRole('button', { name: 'New' }).tap()
  await page.getByRole('menuitem', { name: 'New folder' }).tap()
  const field = page.getByLabel('Folder name')
  await expect(field).toBeFocused()
  await fitsPhone(page, info, 'files-new-folder', [top(page).getByRole('button', { name: 'New' })])
  await field.fill('Phone folder')
  await field.press('Enter')
  await expect(rowNamed(page, 'Phone folder')).toBeVisible()
  expect(await a.find(box.id, 'Phone folder')).toBeTruthy()

  await rowNamed(page, 'old.txt').getByRole('button', { name: 'More actions' }).tap()
  await page.getByRole('menuitem', { name: 'Rename' }).tap()
  const rename = page.getByLabel('Name', { exact: true })
  await expect(rename).toBeFocused()
  await rename.fill('renamed.txt')
  await rename.press('Enter')
  await expect(rowNamed(page, 'renamed.txt')).toBeVisible()
  expect(await a.find(box.id, 'renamed.txt')).toBeTruthy()

  await rowNamed(page, 'renamed.txt').getByRole('button', { name: 'More actions' }).tap()
  await page.getByRole('menuitem', { name: 'Move to…' }).tap()
  const dialog = page.getByRole('dialog', { name: 'Move item to…' })
  await dialog.getByRole('button', { name: 'New folder' }).tap()
  await dialog.getByLabel('New folder name').fill('Made in picker')
  await fitsPhone(page, info, 'files-picker-new', [
    dialog.getByLabel('New folder name'),
    dialog.getByRole('button', { name: 'Create' }),
    dialog.getByRole('button', { name: 'Cancel' }),
  ])
  await dialog.getByRole('button', { name: 'Create' }).tap()
  await expect(dialog.getByRole('button', { name: /^Made in picker/ })).toBeVisible()
  expect(bad.problems).toEqual([])
})

test('WM-FIL-013: the search box filters the folder on a phone; WM-FIL-014 an empty folder shows its text', async ({
  page,
  browserName,
}) => {
  const a = await Api.as(ALICE)
  const box = await sandbox(a, 'phone search')
  await a.put(box.id, 'banana.txt', 'x')
  await a.put(box.id, 'apple.txt', 'x')
  await openFiles(page, browserName, box.hash)
  const search = page.getByLabel('Search files')
  await search.fill('nan')
  await expect(rowNamed(page, 'banana.txt')).toBeVisible()
  await expect(rowNamed(page, 'apple.txt')).toHaveCount(0)
  await search.fill('zzz')
  await expect(page.getByText('No files match “zzz”')).toBeVisible()
  await search.fill('')
  await expect(rowNamed(page, 'apple.txt')).toBeVisible()
  const empty = await sandbox(a, 'phone empty')
  await page.goto(`/webmail/${empty.hash}`)
  await expect(page.getByText('This folder is empty')).toBeVisible()
  await expect(page.getByText('Drop files here')).toBeVisible()
})
