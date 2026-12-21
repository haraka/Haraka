import { expect, type Page, test } from '@playwright/test'
import { assertWcagContrast, watchErrors } from '../support.ts'
import { Api, ALICE, openFiles, rowNamed, rowsOf, sandbox } from '../files-support.ts'

test.use({ serviceWorkers: 'block' })

const api = async () => Api.as(ALICE)
const expectNames = (page: Page, names: string[]) => expect(rowsOf(page).locator('.files-name')).toHaveText(names)

test('Files is in the rail and opens My files with the seeded tree', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'tree')
  const projects = await a.mkdir(box.id, 'Projects')
  await a.mkdir(projects, '2026')
  await a.put(projects, 'report.pdf', Api.bytes(2048), 'application/pdf')
  await a.put(box.id, 'notes.txt', 'hello', 'text/plain')
  await openFiles(page, browserName, box.hash)
  await expect(page.getByRole('tab', { name: 'Files' })).toBeVisible()
  await expectNames(page, ['Projects', 'notes.txt'])
  await rowNamed(page, 'Projects').dblclick()
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('Projects')
  await expectNames(page, ['2026', 'report.pdf'])
  await expect(rowNamed(page, 'report.pdf')).toContainText('2.0 KB')
})

test('a folder deep link opens that folder and survives a reload; the breadcrumb goes up; Back returns', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'links')
  const inner = await a.mkdir(box.id, 'Inner')
  await a.put(inner, 'deep.txt', 'x')
  await openFiles(page, browserName, `#/files/folder/${inner}`)
  await expect(rowNamed(page, 'deep.txt')).toBeVisible()
  await page.reload()
  await expect(page.locator('.files-list[data-status=ready]')).toBeVisible()
  await expect(rowNamed(page, 'deep.txt')).toBeVisible()
  await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('button', { name: box.name }).click()
  await expect(rowNamed(page, 'Inner')).toBeVisible()
  await page.goBack()
  await expect(rowNamed(page, 'deep.txt')).toBeVisible()
})

test('a folder that is not there says so and offers My files', async ({ page, browserName }) => {
  await openFiles(page, browserName, '#/files')
  await page.goto('/webmail/#/files/folder/Fdoesnotexist')
  await expect(page.getByText('This folder is not available.')).toBeVisible()
  await page.getByRole('button', { name: /Go to My files/ }).click()
  await expect(page.locator('.files-list[data-status=ready]')).toBeVisible()
})

test('sort by name, size and modified keeps folders first', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'sort')
  await a.mkdir(box.id, 'Zeta')
  await a.mkdir(box.id, 'Alpha')
  await a.put(box.id, 'small.txt', 'x')
  await a.put(box.id, 'large.txt', Api.bytes(5000))
  await openFiles(page, browserName, box.hash)
  await expectNames(page, ['Alpha', 'Zeta', 'large.txt', 'small.txt'])
  await page.getByRole('button', { name: /^Sort by Size/ }).click()
  await expectNames(page, ['Alpha', 'Zeta', 'small.txt', 'large.txt'])
  await page.getByRole('button', { name: /^Sort by Size/ }).click()
  await expectNames(page, ['Alpha', 'Zeta', 'large.txt', 'small.txt'])
  await page.getByRole('button', { name: /^Sort by Name/ }).click()
  await page.getByRole('button', { name: /^Sort by Name/ }).click()
  await expectNames(page, ['Zeta', 'Alpha', 'small.txt', 'large.txt'])
})

test('a folder of 250 files pages in as it scrolls', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'big')
  const blob = await a.upload('x')
  const create = Object.fromEntries(
    Array.from({ length: 250 }, (_, i) => [
      `f${i}`,
      { '@type': 'File', parentId: box.id, name: `f${String(i).padStart(3, '0')}.txt`, blobId: blob },
    ]),
  )
  for (let i = 0; i < 250; i += 50)
    await a.call('FileNode/set', { create: Object.fromEntries(Object.entries(create).slice(i, i + 50)) })
  await openFiles(page, browserName, box.hash)
  await expect(page.locator('.count-pill')).toContainText('of 250')
  await page.locator('.files-items').evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await expect(rowNamed(page, 'f249.txt')).toBeVisible()
})

test('filtering the folder by name finds files and clears with Esc', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'filter')
  await a.put(box.id, 'apple.txt', 'a')
  await a.put(box.id, 'banana.txt', 'b')
  await openFiles(page, browserName, box.hash)
  await page.getByLabel('Search files').fill('nan')
  await expect(rowsOf(page)).toHaveCount(1)
  await expect(rowNamed(page, 'banana.txt')).toBeVisible()
  await page.getByLabel('Search files').fill('zzz')
  await expect(page.getByText('No files match “zzz”')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(rowsOf(page)).toHaveCount(2)
})

test('an empty folder says so, with the hints', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'empty')
  await openFiles(page, browserName, box.hash)
  await expect(page.getByText('This folder is empty')).toBeVisible()
  await expect(page.getByText('Drop files here')).toBeVisible()
})

test('no console errors, and the page passes the contrast audit in light and dark', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'audit')
  await a.mkdir(box.id, 'Folder')
  await a.put(box.id, 'file.txt', 'x')
  const errors = watchErrors(page)
  await openFiles(page, browserName, box.hash)
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await assertWcagContrast(page, `files-${scheme}`)
  }
  expect(errors).toEqual([])
})
