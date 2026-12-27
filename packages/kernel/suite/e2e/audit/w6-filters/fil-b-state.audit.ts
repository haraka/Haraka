import { expect, type Page, test } from '@playwright/test'
import { Api, openFiles, rowNamed, rowsOf, sandbox } from '../../webmail/files-support.ts'
import { assertWcagContrast } from '../../webmail/support.ts'
import { freshUser, watch } from './fil-b-support.ts'

test.use({ serviceWorkers: 'block' })

const SHORTCUTS: [string, string][] = [
  ['j', 'Move down, up'],
  ['shift+↓', 'Extend the selection'],
  ['x', 'Select the item'],
  ['*', 'Select all'],
  ['o', 'Open a folder, download a file'],
  ['u', 'Up one folder'],
  ['esc', 'Clear the selection, close the details'],
  ['i', 'Show or hide the details'],
  ['d', 'Download'],
  ['r', 'Rename'],
  ['m', 'Move to…'],
  ['shift+C', 'Copy to…'],
  ['c', 'New folder'],
  ['shift+U', 'Upload files'],
  ['s', 'Share the folder'],
  ['#', 'Delete'],
  ['shift+R', 'Restore from Trash'],
  ['z', 'Undo'],
  ['/', 'Filter this folder'],
  ['g', 'Go to Trash'],
  ['?', 'Show shortcuts'],
]

test('WM-FIL-083: ? lists the Files shortcuts, and the ones for selecting and filtering work', async ({
  page,
  browserName,
}) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'help')
  await a.put(box.id, 'a.txt', 'x')
  await a.put(box.id, 'b.txt', 'x')
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)
  await page.locator('.files-items').focus()
  await page.keyboard.press('?')
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
  const files = dialog.locator('tbody', { has: page.getByRole('columnheader', { name: 'Files', exact: true }) })
  await expect(files).toHaveCount(1)
  const rows = await files
    .locator('tr:has(td)')
    .evaluateAll((trs) =>
      trs.map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent?.trim() ?? '') as [string, string]),
    )
  expect(rows.map((r) => r[1])).toEqual(SHORTCUTS.map((s) => s[1]))
  for (const [keys, label] of SHORTCUTS) {
    const row = rows.find((r) => r[1] === label)
    expect(row?.[0].toLowerCase(), label).toContain(keys.toLowerCase())
  }
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)

  await page.locator('.files-items').focus()
  await page.keyboard.press('j')
  await page.keyboard.press('x')
  await expect(rowNamed(page, 'a.txt')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Escape')
  await page.keyboard.press('/')
  await expect(page.getByLabel('Search files')).toBeFocused()
  expect(found.problems).toEqual([])
})

test('WM-FIL-084: selection, cursor and filter reset when the folder, the sort or the filter changes', async ({
  page,
  browserName,
}) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'reset')
  const sub = await a.mkdir(box.id, 'Sub')
  await a.put(sub, 'inside.txt', 'x')
  for (const n of ['apple.txt', 'avocado.txt', 'banana.txt']) await a.put(box.id, n, n)
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)
  const selection = page.locator('.files-row[aria-selected=true]')
  const pick = async () => {
    await rowNamed(page, 'apple.txt').click()
    await rowNamed(page, 'banana.txt').click({ modifiers: ['ControlOrMeta'] })
    await expect(page.locator('.sel-count')).toHaveText('2 selected')
  }

  await pick()
  await page.getByRole('button', { name: /^Sort by Size/ }).click()
  await expect(selection).toHaveCount(0)
  await expect(page.locator('.files-row.cursor')).toHaveCount(0)
  await expect(page.locator('.sel-count')).toHaveCount(0)

  await pick()
  await page.getByLabel('Search files').fill('a')
  await expect(rowsOf(page)).toHaveCount(3)
  await expect(selection).toHaveCount(0)
  await expect(page.locator('.files-row.cursor')).toHaveCount(0)

  await pick().catch(() => {})
  await rowNamed(page, 'avocado.txt').click()
  await page.getByLabel('Search files').fill('')
  await expect(selection).toHaveCount(0)

  // a filter does not follow into another folder, nor does a selection
  await page.getByLabel('Search files').fill('Sub')
  await expect(rowsOf(page)).toHaveCount(1)
  await rowNamed(page, 'Sub').click()
  await expect(selection).toHaveCount(1)
  await rowNamed(page, 'Sub').dblclick()
  await expect(rowNamed(page, 'inside.txt')).toBeVisible()
  await expect(page.getByLabel('Search files')).toHaveValue('')
  await expect(selection).toHaveCount(0)
  await expect(page.locator('.files-row.cursor')).toHaveCount(0)
  await rowNamed(page, 'inside.txt').click()
  await page.keyboard.press('u')
  await expect(rowNamed(page, 'apple.txt')).toBeVisible()
  await expect(selection).toHaveCount(0)
  expect(found.problems).toEqual([])
})

const fullAudit = async (page: Page, name: string) => {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await assertWcagContrast(page, `${name}-${scheme}`)
  }
}

test('WM-FIL-088: Trash, details, a dialog and the Shared with me page pass the contrast audit in light and dark, with no console errors', async ({
  page,
  browserName,
}) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'contrast')
  await a.put(box.id, 'file.txt', 'x')
  await a.mkdir(box.id, 'Folder')
  const trash = (await a.children(null)).find((n) => n.name === 'Trash')?.id as string
  await a.put(trash, 'old.txt', 'x')
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)

  await rowNamed(page, 'file.txt').click()
  await page.keyboard.press('i')
  await expect(page.locator('.files-details')).toContainText('file.txt')
  await fullAudit(page, 'details')

  await rowNamed(page, 'Folder').click({ button: 'right' })
  await expect(page.getByRole('menu', { name: 'Files' })).toBeVisible()
  await fullAudit(page, 'menu')
  await page.keyboard.press('Escape')

  await rowNamed(page, 'file.txt').click()
  await page.keyboard.press('m')
  await expect(page.getByRole('dialog', { name: 'Move item to…' })).toBeVisible()
  await fullAudit(page, 'move-dialog')
  await page.keyboard.press('Escape')

  await page.goto('/webmail/#/files/trash')
  await expect(rowNamed(page, 'old.txt')).toBeVisible()
  await fullAudit(page, 'trash')
  await rowNamed(page, 'old.txt').click()
  await page.keyboard.press('#')
  await expect(page.getByRole('dialog', { name: 'Delete “old.txt”?' })).toBeVisible()
  await fullAudit(page, 'delete-dialog')
  await page.keyboard.press('Escape')

  await page.goto('/webmail/#/files/shared')
  await expect(page.locator('.files-shared-overview')).toBeVisible()
  await fullAudit(page, 'shared')
  expect(found.problems).toEqual([])
})

test('WM-FIL-089: roles and names: listbox with the active row, row labels, live summary, progress bar, offline banner', async ({
  page,
  browserName,
  context,
}) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'a11y')
  const dir = await a.mkdir(box.id, 'Dir')
  await a.put(box.id, 'note.txt', 'twelve bytes')
  await a.put(dir, 'x', 'x')
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)

  const list = page.getByRole('listbox', { name: box.name })
  await expect(list).toHaveAttribute('aria-multiselectable', 'true')
  await expect(list.getByRole('option')).toHaveCount(2)
  await expect(rowNamed(page, 'Dir')).toHaveAttribute('aria-label', /^Dir, Folder, —, modified .+/)
  await expect(rowNamed(page, 'note.txt')).toHaveAttribute('aria-label', /^note\.txt, Text, 12 B, modified .+/)
  await expect(page.locator('.vh[aria-live=polite]', { hasText: `${box.name}, 2 items` })).toBeAttached()

  await list.focus()
  await page.keyboard.press('j')
  const active = await list.getAttribute('aria-activedescendant')
  const id = await rowNamed(page, 'Dir').getAttribute('id')
  expect(active).toBe(id)
  await page.keyboard.press('j')
  expect(await list.getAttribute('aria-activedescendant')).toBe(await rowNamed(page, 'note.txt').getAttribute('id'))
  await rowNamed(page, 'note.txt').click()
  await expect(rowNamed(page, 'note.txt')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('toolbar', { name: 'Selection' })).toBeVisible()
  await expect(page.locator('.sel-count')).toHaveAttribute('aria-live', 'polite')

  // an upload that has not finished has a named progress bar
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/jmap/upload/**', async (route) => {
    await held
    await route.fallback()
  })
  await page
    .locator('.files-list input[type=file]')
    .setInputFiles({ name: 'big.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(2000, 1) })
  const tray = page.getByRole('region', { name: 'Uploads' })
  const bar = tray.getByRole('progressbar', { name: 'big.bin' })
  await expect(bar).toBeVisible()
  await expect(bar).toHaveAttribute('aria-valuemin', '0')
  await expect(bar).toHaveAttribute('aria-valuemax', /\d+/)
  release()
  await page.unroute('**/jmap/upload/**')
  await expect(rowNamed(page, 'big.bin')).toBeVisible()

  // the offline banner is a status
  await context.setOffline(true)
  await expect(page.locator('.files-banner')).toHaveAttribute('role', 'status')
  await expect(page.locator('.files-banner')).toHaveText('You are offline. Changes will fail until you are back.')
  await context.setOffline(false)
  await expect(page.locator('.files-banner')).toHaveCount(0)
  expect(found.problems.filter((p) => !/ERR_INTERNET_DISCONNECTED|eventsource/.test(p))).toEqual([])
})
