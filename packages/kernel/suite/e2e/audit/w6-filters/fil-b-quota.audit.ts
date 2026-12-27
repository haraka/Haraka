import { expect, test } from '@playwright/test'
import { Api, openFiles, rowNamed, sandbox } from '../../webmail/files-support.ts'
import { assertWcagContrast } from '../../webmail/support.ts'
import { freshUser, reopen, watch } from './fil-b-support.ts'

test.use({ serviceWorkers: 'block' })

const LIMIT = 2 * 1024 * 1024

test('WM-FIL-057: the sidebar meter names used and limit, says mail shares the pool, has a title and a name, and follows an upload', async ({
  page,
  browserName,
}) => {
  const user = await freshUser(LIMIT)
  const a = await Api.as(user)
  const box = await sandbox(a, 'meter')
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)
  const quota = page.locator('.files-sidebar .quota')
  await expect(quota).toHaveText('0 B of 2.0 MB used (mail and files)')
  await expect(quota).toHaveAttribute('title', '0 B of 2.0 MB')
  const meter = page.getByRole('meter', { name: 'Storage used by mail and files' })
  await expect(meter).toHaveAttribute('max', String(LIMIT))
  await expect.poll(() => meter.evaluate((m: HTMLMeterElement) => m.value)).toBe(0)

  await page
    .locator('.files-list input[type=file]')
    .setInputFiles({ name: 'hundred.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(102_400, 1) })
  await expect(rowNamed(page, 'hundred.bin')).toBeVisible()
  // the meter follows the change on its own, a moment after the burst of changes
  await expect(quota).toHaveText('100 KB of 2.0 MB used (mail and files)')
  await expect(quota).toHaveAttribute('title', '100 KB of 2.0 MB')
  await expect.poll(() => meter.evaluate((m: HTMLMeterElement) => m.value)).toBe(102_400)
  expect(found.problems).toEqual([])
})

test('WM-FIL-058: banners: almost full (90%) links to the Trash, full is an alert, and the text differs in the Trash', async ({
  page,
  browserName,
}) => {
  const user = await freshUser(LIMIT)
  const a = await Api.as(user)
  const box = await sandbox(a, 'banners')
  await a.put(box.id, 'chunk1.bin', Api.bytes(1_900_000))
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)
  const banner = page.locator('.files-banner')

  await expect(banner).toHaveText('Your storage is almost full. Delete files or empty the Trash.')
  await expect(banner).toHaveAttribute('role', 'status')
  await expect(banner).toHaveClass(/warn/)
  await assertWcagContrast(page, 'quota-near-light')
  await page.emulateMedia({ colorScheme: 'dark' })
  await assertWcagContrast(page, 'quota-near-dark')
  await page.emulateMedia({ colorScheme: 'light' })
  await banner.getByRole('button', { name: 'empty the Trash' }).click()
  await expect(page.locator('.files-crumbs [aria-current=page]')).toHaveText('Trash')
  await expect(banner).toHaveText('Your storage is almost full. Delete files or empty the Trash.')

  // full: the rest of the pool
  await a.put(box.id, 'chunk2.bin', Api.bytes(LIMIT - 1_900_000))
  await reopen(page, box.hash)
  await expect(banner).toHaveText('Your storage is full. New files cannot be added. Items in the Trash still count.')
  await expect(banner).toHaveAttribute('role', 'alert')
  await expect(banner).toHaveClass(/error/)
  await assertWcagContrast(page, 'quota-full-light')
  await page.emulateMedia({ colorScheme: 'dark' })
  await assertWcagContrast(page, 'quota-full-dark')
  await page.emulateMedia({ colorScheme: 'light' })
  const trash = (await a.children(null)).find((n) => n.name === 'Trash')?.id as string
  await a.call('FileNode/set', { update: { [(await a.find(box.id, 'chunk2.bin')) as string]: { parentId: trash } } })
  await reopen(page, '#/files/trash')
  await expect(page.locator('.files-crumbs [aria-current=page]')).toHaveText('Trash')
  await expect(banner).toHaveText('Your storage is full. New files cannot be added.')
  await expect(banner).toHaveAttribute('role', 'alert')

  // freeing space takes the banner away: delete a file for good from the Trash
  await rowNamed(page, 'chunk2.bin').click()
  await page.keyboard.press('#')
  await page.getByRole('dialog', { name: 'Delete “chunk2.bin”?' }).getByRole('button', { name: 'Delete' }).click()
  await expect(banner).toHaveText('Your storage is almost full. Delete files or empty the Trash.')
  expect(found.problems).toEqual([])
})
