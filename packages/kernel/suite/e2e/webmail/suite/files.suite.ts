import { expect, type Page, test } from '@playwright/test'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assertWcagContrast, watchErrors } from '../support.ts'
import { Api, ALICE, openFiles, rowNamed, rowsOf, sandbox, shot } from '../files-support.ts'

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
  await shot(page, 'list')
  // the hover actions sit in a column of their own: they never cover the size or the date
  const row = rowNamed(page, 'report.pdf')
  await row.hover()
  await expect(row.locator('.row-actions')).toBeVisible()
  const actions = (await row.locator('.row-actions').boundingBox()) as { x: number }
  const modified = (await row.locator('.files-mod').boundingBox()) as { x: number; width: number }
  expect(modified.x + modified.width).toBeLessThanOrEqual(actions.x)
  await shot(page, 'list-hover')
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
  await shot(page, 'empty')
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

const tray = (page: Page) => page.getByRole('region', { name: 'Uploads' })
const upload = (page: Page, ...files: { name: string; mimeType?: string; buffer: Buffer }[]) =>
  page.locator('.files-list input[type=file]').setInputFiles(files.map((f) => ({ mimeType: 'text/plain', ...f })))

test('upload by the button shows progress and the file appears without a push', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'upload')
  await openFiles(page, browserName, box.hash)
  // WebKit has no push in this suite: the list must move by itself
  await upload(page, { name: 'one.txt', buffer: Buffer.from('first') })
  await expect(tray(page)).toContainText('Uploaded 1 file')
  await expect(rowNamed(page, 'one.txt')).toBeVisible()
  await expect(rowNamed(page, 'one.txt')).toContainText('5 B')
  expect(await a.find(box.id, 'one.txt')).toBeTruthy()
})

test('the tray reports progress of a slow upload and the file is added when it finishes', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'throttling uses the Chrome DevTools protocol')
  const a = await api()
  const box = await sandbox(a, 'slow')
  await openFiles(page, browserName, box.hash)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: 400_000,
  })
  await upload(page, { name: 'slow.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(1_600_000, 1) })
  const bar = tray(page).getByRole('progressbar', { name: 'slow.bin' })
  await expect(bar).toBeVisible()
  await shot(page, 'upload-tray')
  await expect.poll(async () => Number(await bar.getAttribute('aria-valuenow')), { timeout: 15_000 }).toBeGreaterThan(0)
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
  await expect(rowNamed(page, 'slow.bin')).toBeVisible({ timeout: 30_000 })
})

test('upload by drag and drop onto the list and onto a folder row', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'drag events are synthesised in Chromium only')
  const a = await api()
  const box = await sandbox(a, 'drop')
  const folder = await a.mkdir(box.id, 'Target')
  await openFiles(page, browserName, box.hash)
  const files = () =>
    page.evaluateHandle(() => {
      const dt = new DataTransfer()
      dt.items.add(new File(['dropped'], 'dropped.txt', { type: 'text/plain' }))
      return dt
    })
  const list = page.locator('.files-list')
  let dataTransfer = await files()
  await list.dispatchEvent('dragenter', { dataTransfer })
  await expect(page.locator('.drop-veil')).toContainText('Drop to upload to “')
  await list.dispatchEvent('drop', { dataTransfer })
  await expect(rowNamed(page, 'dropped.txt')).toBeVisible()
  dataTransfer = await files()
  await rowNamed(page, 'Target').dispatchEvent('dragover', { dataTransfer })
  await rowNamed(page, 'Target').dispatchEvent('drop', { dataTransfer })
  await expect.poll(async () => a.find(folder, 'dropped.txt')).toBeTruthy()
})

test('several uploads: cancel one, retry a failed one, the rest finish', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'several')
  await openFiles(page, browserName, box.hash)
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  // the files go up side by side: each request is told apart by its body
  await page.route('**/jmap/upload/**', async (route) => {
    const body = route.request().postData()
    if (body === '1') return route.abort()
    if (body === '2') {
      await held
      return route.abort().catch(() => {})
    }
    return route.fallback()
  })

  await upload(
    page,
    { name: 'fails.txt', buffer: Buffer.from('1') },
    { name: 'cancelled.txt', buffer: Buffer.from('2') },
    { name: 'works.txt', buffer: Buffer.from('3') },
  )
  const item = (name: string) => tray(page).locator('.upload-item', { hasText: name })
  await expect(item('fails.txt')).toContainText('Cannot reach the server')
  await expect(rowNamed(page, 'works.txt')).toBeVisible()
  await item('cancelled.txt')
    .getByRole('button', { name: /^Cancel/ })
    .click()
  await expect(item('cancelled.txt')).toContainText('Canceled')
  release()
  await page.unroute('**/jmap/upload/**')
  await item('fails.txt').getByRole('button', { name: 'Retry' }).click()
  await expect(rowNamed(page, 'fails.txt')).toBeVisible()
  await expect(rowNamed(page, 'cancelled.txt')).toHaveCount(0)
})

test('a file over the limit is refused with the WebDAV hint and no request is made', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'toobig')
  await openFiles(page, browserName, box.hash)
  const uploads: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('/jmap/upload/')) uploads.push(r.url())
  })
  // Playwright takes no buffer over 50 MB: a sparse file of the size stands in
  const dir = await mkdtemp(path.join(tmpdir(), 'files-big-'))
  try {
    const big = path.join(dir, 'big.iso')
    await writeFile(big, '')
    await truncate(big, 64_000_000)
    await page.locator('.files-list input[type=file]').setInputFiles(big)
    await expect(tray(page)).toContainText('Larger files can be added with WebDAV')
    await expect(tray(page)).toContainText('“big.iso” is ')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
  expect(uploads).toEqual([])
})

test('name conflict on upload: replace, keep both, skip, and do-for-all', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'clash')
  const old = await a.put(box.id, 'a.txt', 'old a')
  await a.put(box.id, 'b.txt', 'old b')
  await a.put(box.id, 'c.txt', 'old c')
  await openFiles(page, browserName, box.hash)
  await upload(
    page,
    { name: 'a.txt', buffer: Buffer.from('new a') },
    { name: 'b.txt', buffer: Buffer.from('new b') },
    { name: 'c.txt', buffer: Buffer.from('new c') },
  )
  const dialog = page.getByRole('dialog', { name: /“a\.txt” already exists/ })
  await expect(dialog).toBeVisible()
  await dialog.getByLabel('Replace').check()
  await shot(page, 'conflict-dialog')
  await dialog.getByRole('button', { name: 'Continue' }).click()
  const second = page.getByRole('dialog', { name: /“b\.txt” already exists/ })
  await expect(second).toBeVisible()
  await expect(second.getByLabel('Do this for the next 1 conflict')).toBeVisible()
  await second.getByLabel('Skip').check()
  await second.getByLabel('Do this for the next 1 conflict').check()
  await second.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  // a.txt was replaced: the old one is in the Trash, the new one is in place
  await expect(rowNamed(page, 'a.txt')).toContainText('5 B')
  const trash = (await a.children(null)).find((n) => n.name === 'Trash')
  expect(trash).toBeTruthy()
  expect((await a.children(trash?.id ?? null)).some((n) => n.id === old)).toBe(true)
  await expect(rowsOf(page)).toHaveCount(3)
})

test('keep both renames the new file', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'both')
  await a.put(box.id, 'a.txt', 'old')
  await openFiles(page, browserName, box.hash)
  await upload(page, { name: 'a.txt', buffer: Buffer.from('new') })
  await page
    .getByRole('dialog', { name: /already exists/ })
    .getByRole('button', { name: 'Continue' })
    .click()
  await expect(rowNamed(page, 'a (2).txt')).toBeVisible()
})

test('download saves the same bytes under the right name; the response is an attachment with a sandbox CSP and nosniff', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'download')
  const bytes = Api.bytes(4096, 7)
  await a.put(box.id, 'data.bin', bytes, 'application/octet-stream')
  await a.put(box.id, 'page.html', '<script>alert(1)</script>', 'text/html')
  await openFiles(page, browserName, box.hash)
  await rowNamed(page, 'data.bin').click()
  const [download] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('d')])
  expect(download.suggestedFilename()).toBe('data.bin')
  const path = await download.path()
  expect(
    createHash('sha256')
      .update(await readFile(path))
      .digest('hex'),
  ).toBe(createHash('sha256').update(bytes).digest('hex'))
  await rowNamed(page, 'page.html').click()
  const [html] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('d')])
  // the same request again, with the page's own cookie: a download shows no response of its own
  const headers = await page.evaluate(async (url) => Object.fromEntries((await fetch(url)).headers), html.url())
  expect(headers['content-disposition']).toMatch(/^attachment/)
  expect(headers['content-security-policy']).toBe("default-src 'none'; sandbox")
  expect(headers['x-content-type-options']).toBe('nosniff')
  expect(headers['content-type']).not.toMatch(/html/)
  // no element ever points at file bytes
  const risky = await page.evaluate(() =>
    [...document.querySelectorAll('img, iframe, object, embed, video, audio, a[target=_blank]')]
      .map((e) => e.getAttribute('src') ?? e.getAttribute('href') ?? '')
      .filter((u) => u.includes('/download/') || u.startsWith('blob:')),
  )
  expect(risky).toEqual([])
})

test('hostile names: bidi override and zero-width characters are visible markers, the extension stays visible', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'hostile')
  await a.put(box.id, 'invoice\u202Efdp.exe', 'x')
  await a.put(box.id, 'zero\u200Bwidth.txt', 'x')
  await a.put(box.id, `${'x'.repeat(250)}.txt`, 'x')
  await openFiles(page, browserName, box.hash)
  await expect(page.locator('.files-name', { hasText: '‹U+202E›' })).toHaveText('invoice‹U+202E›fdp.exe')
  await expect(page.locator('.files-name', { hasText: '‹U+200B›' })).toBeVisible()
  const long = page.locator('.files-name', { hasText: 'xxxxxx' })
  await expect(long.locator('.ext')).toHaveText('.txt')
  const row = await long.locator('xpath=ancestor::*[contains(@class,"files-row")]').boundingBox()
  const ext = await long.locator('.ext').boundingBox()
  expect((ext?.x ?? 0) + (ext?.width ?? 0)).toBeLessThanOrEqual((row?.x ?? 0) + (row?.width ?? 0))
})

test('rename inline with F2: Esc cancels, a taken name shows an error, Enter commits', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'rename')
  await a.put(box.id, 'old.txt', 'x')
  await a.put(box.id, 'taken.txt', 'x')
  await openFiles(page, browserName, box.hash)
  await rowNamed(page, 'old.txt').click()
  await page.keyboard.press('F2')
  const field = page.getByLabel('Name', { exact: true })
  await expect(field).toBeFocused()
  // the stem is selected, the extension is not
  expect(
    await field.evaluate((el: HTMLInputElement) => el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0)),
  ).toBe('old')
  await page.keyboard.press('Escape')
  await expect(field).toHaveCount(0)
  await expect(rowNamed(page, 'old.txt')).toBeVisible()
  await page.keyboard.press('F2')
  await field.fill('Taken.txt')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('alert').filter({ hasText: 'already exists here' })).toBeVisible()
  await expect(field).toBeVisible()
  await field.fill('new name.txt')
  await page.keyboard.press('Enter')
  await expect(rowNamed(page, 'new name.txt')).toBeVisible()
  await expect(rowNamed(page, 'old.txt')).toHaveCount(0)
  expect(await a.find(box.id, 'new name.txt')).toBeTruthy()
})

test('the rename field takes typing the moment it appears, over the selected stem', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'typing')
  await a.put(box.id, 'old.txt', 'x')
  await openFiles(page, browserName, box.hash)
  await rowNamed(page, 'old.txt').click()
  await page.evaluate(() => {
    const typed = new Promise<string>((resolve) => {
      new MutationObserver((_, observer) => {
        const field = document.querySelector<HTMLInputElement>('.files-rename input')
        if (field === null) return
        observer.disconnect()
        // a person who selects all and types, with the field still settling in between
        field.select()
        setTimeout(() => {
          document.execCommand('insertText', false, 'Taken.txt')
          resolve(field.value)
        }, 500)
      }).observe(document.body, { childList: true, subtree: true })
    })
    Object.assign(window, { typed })
  })
  await page.keyboard.press('F2')
  expect(await page.evaluate(() => (window as unknown as { typed: Promise<string> }).typed)).toBe('Taken.txt')
})

test('new folder inline: Esc discards, a taken name shows an error, Enter creates and selects it', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'newfolder')
  await a.mkdir(box.id, 'Exists')
  await openFiles(page, browserName, box.hash)
  await page.locator('.files-items').focus()
  await page.keyboard.press('c')
  const field = page.getByLabel('Folder name')
  await expect(field).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(field).toHaveCount(0)
  expect(await a.children(box.id)).toHaveLength(1)
  await page.keyboard.press('c')
  await field.fill('exists')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('alert').filter({ hasText: 'already exists here' })).toBeVisible()
  await field.fill('Fresh')
  await page.keyboard.press('Enter')
  await expect(rowNamed(page, 'Fresh')).toHaveAttribute('aria-selected', 'true')
  expect(await a.find(box.id, 'Fresh')).toBeTruthy()
})

test('move with the dialog and by drag; a folder cannot move into itself', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'drag events are synthesised in Chromium only')
  const a = await api()
  const box = await sandbox(a, 'move')
  const dest = await a.mkdir(box.id, 'Dest')
  const other = await a.mkdir(box.id, 'Other')
  const mine = await a.put(box.id, 'mine.txt', 'x')
  const dragged = await a.put(box.id, 'dragged.txt', 'x')
  await openFiles(page, browserName, box.hash)
  await rowNamed(page, 'mine.txt').click()
  await page.keyboard.press('m')
  const dialog = page.getByRole('dialog', { name: 'Move item to…' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Move here' })).toBeDisabled()
  await dialog.getByRole('button', { name: /^Dest/ }).click()
  await expect(dialog.getByRole('navigation', { name: 'Location' })).toContainText('Dest')
  await shot(page, 'move-dialog')
  await dialog.getByRole('button', { name: 'Move here' }).click()
  await expect(rowNamed(page, 'mine.txt')).toHaveCount(0)
  await expect(page.locator('.toast')).toContainText('Moved “mine.txt” to “Dest”')
  expect((await a.children(dest)).map((n) => n.id)).toContain(mine)
  // by drag onto a folder row
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer())
  await rowNamed(page, 'dragged.txt').dispatchEvent('dragstart', { dataTransfer })
  await rowNamed(page, 'Other').dispatchEvent('dragover', { dataTransfer })
  await rowNamed(page, 'Other').dispatchEvent('drop', { dataTransfer })
  await expect(rowNamed(page, 'dragged.txt')).toHaveCount(0)
  expect((await a.children(other)).map((n) => n.id)).toContain(dragged)
  // a folder cannot be picked as its own destination
  await rowNamed(page, 'Other').click()
  await page.keyboard.press('m')
  await expect(
    page.getByRole('dialog', { name: 'Move item to…' }).getByRole('button', { name: /^Other/ }),
  ).toBeDisabled()
})

test('copy to… and make a copy', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'copy')
  const dest = await a.mkdir(box.id, 'Dest')
  await a.put(box.id, 'orig.txt', 'content')
  await openFiles(page, browserName, box.hash)
  await rowNamed(page, 'orig.txt').click()
  await page.keyboard.press('Shift+C')
  const dialog = page.getByRole('dialog', { name: 'Copy item to…' })
  await dialog.getByRole('button', { name: /^Dest/ }).click()
  await dialog.getByRole('button', { name: 'Copy here' }).click()
  await expect(page.locator('.toast')).toContainText('Copied')
  expect(await a.find(dest, 'orig.txt')).toBeTruthy()
  await rowNamed(page, 'orig.txt').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Make a copy' }).click()
  await expect(rowNamed(page, 'orig (2).txt')).toBeVisible()
})

test('delete goes to Trash with Undo; z undoes; restore; empty Trash asks first', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'trash')
  const id = await a.put(box.id, 'gone.txt', 'bye')
  await a.put(box.id, 'stays.txt', 'x')
  await openFiles(page, browserName, box.hash)
  await rowNamed(page, 'gone.txt').click()
  await page.keyboard.press('#')
  await expect(rowNamed(page, 'gone.txt')).toHaveCount(0)
  await expect(page.locator('.toast')).toContainText('Deleted “gone.txt”')
  await shot(page, 'delete-toast')
  await page.locator('.toast').getByRole('button', { name: 'Undo' }).click()
  await expect(rowNamed(page, 'gone.txt')).toBeVisible()
  await rowNamed(page, 'gone.txt').click()
  await page.keyboard.press('Delete')
  await expect(rowNamed(page, 'gone.txt')).toHaveCount(0)
  await expect(page.locator('.toast')).toContainText('Deleted “gone.txt”')
  await page.keyboard.press('z')
  await expect(rowNamed(page, 'gone.txt')).toBeVisible()
  // to the Trash, then restore
  await rowNamed(page, 'gone.txt').click()
  await page.keyboard.press('#')
  await page.getByRole('navigation', { name: 'Files' }).getByRole('button', { name: 'Trash' }).click()
  await expect(rowNamed(page, 'gone.txt')).toBeVisible()
  await rowNamed(page, 'gone.txt').click()
  await page.getByRole('button', { name: 'Restore' }).click()
  await expect(rowNamed(page, 'gone.txt')).toHaveCount(0)
  expect((await a.children(box.id)).map((n) => n.id)).toContain(id)
  // empty Trash
  await a.call('FileNode/set', {
    update: { [id]: { parentId: (await a.children(null)).find((n) => n.name === 'Trash')?.id } },
  })
  await page.reload()
  await expect(page.locator('.files-list[data-status=ready]')).toBeVisible()
  await page.getByRole('button', { name: 'Actions' }).click()
  await page.getByRole('menuitem', { name: 'Empty Trash' }).click()
  const dialog = page.getByRole('dialog', { name: 'Empty the Trash?' })
  await expect(dialog).toContainText('for good')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(rowsOf(page)).not.toHaveCount(0)
  await page.getByRole('button', { name: 'Actions' }).click()
  await page.getByRole('menuitem', { name: 'Empty Trash' }).click()
  await page.getByRole('dialog', { name: 'Empty the Trash?' }).getByRole('button', { name: 'Empty the Trash' }).click()
  await expect(page.getByText('Trash is empty')).toBeVisible()
})

test('selection: click, Ctrl-click, Shift-click, Shift+arrows, select all, Esc', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'select')
  for (const n of ['a', 'b', 'c', 'd', 'e']) await a.put(box.id, `${n}.txt`, n)
  await openFiles(page, browserName, box.hash)
  const selected = () => page.locator('.files-row[aria-selected=true] .files-name').allTextContents()
  await rowNamed(page, 'a.txt').click()
  expect(await selected()).toEqual(['a.txt'])
  await rowNamed(page, 'c.txt').click({ modifiers: ['ControlOrMeta'] })
  expect(await selected()).toEqual(['a.txt', 'c.txt'])
  await rowNamed(page, 'e.txt').click({ modifiers: ['Shift'] })
  expect(await selected()).toEqual(['a.txt', 'c.txt', 'd.txt', 'e.txt'])
  await rowNamed(page, 'b.txt').click()
  await rowNamed(page, 'b.txt').click({ modifiers: ['Shift'] })
  await page.keyboard.press('Shift+ArrowDown')
  expect(await selected()).toEqual(['b.txt', 'c.txt'])
  await page.keyboard.press('ControlOrMeta+a')
  await expect(page.locator('.sel-count')).toHaveText('5 selected')
  await page.keyboard.press('Escape')
  await expect(page.locator('.files-row[aria-selected=true]')).toHaveCount(0)
})

test('keyboard: j k o u c r # m ? g f g t', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'keys')
  await a.mkdir(box.id, 'Sub')
  await a.put(box.id, 'f.txt', 'x')
  await openFiles(page, browserName, box.hash)
  await page.locator('.files-items').focus()
  await page.keyboard.press('j')
  await expect(page.locator('.files-row.cursor .files-name')).toHaveText('Sub')
  await page.keyboard.press('j')
  await expect(page.locator('.files-row.cursor .files-name')).toHaveText('f.txt')
  await page.keyboard.press('k')
  await page.keyboard.press('o')
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('Sub')
  await page.keyboard.press('u')
  await expect(rowNamed(page, 'f.txt')).toBeVisible()
  await page.keyboard.press('?')
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toContainText('Upload files')
  await page.keyboard.press('Escape')
  await page.keyboard.press('g')
  await page.keyboard.press('t')
  await expect(page.locator('.files-crumbs [aria-current=page]')).toHaveText('Trash')
  await page.keyboard.press('g')
  await page.keyboard.press('f')
  await expect(page.locator('.files-crumbs [aria-current=page]')).toHaveText('My files')
})

test('the context menu offers what the row allows; the menu key opens it', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'menu')
  await a.put(box.id, 'f.txt', 'x')
  await a.mkdir(box.id, 'Dir')
  await openFiles(page, browserName, box.hash)
  await rowNamed(page, 'f.txt').click({ button: 'right' })
  const menu = page.getByRole('menu', { name: 'Files' })
  for (const item of ['Download', 'Rename', 'Move to…', 'Copy to…', 'Make a copy', 'Details', 'Delete'])
    await expect(menu.getByRole('menuitem', { name: item })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'Share folder…' })).toBeVisible()
  await shot(page, 'context-menu')
  await page.keyboard.press('Escape')
  await rowNamed(page, 'Dir').click({ button: 'right' })
  await expect(menu.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'Share…' })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.locator('.files-items').click({ button: 'right', position: { x: 300, y: 400 } })
  await expect(page.getByRole('menuitem', { name: 'Upload files…' })).toBeVisible()
})

test('the details pane shows size, path and dates; Esc closes it', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'details')
  await a.put(box.id, 'report.pdf', Api.bytes(2048), 'application/pdf')
  await openFiles(page, browserName, box.hash)
  await rowNamed(page, 'report.pdf').click()
  await page.keyboard.press('i')
  const pane = page.locator('.files-details')
  await expect(pane).toContainText('PDF document')
  await expect(pane).toContainText('2.0 KB (2,048 bytes)')
  await expect(pane).toContainText(box.name)
  await expect(pane.getByRole('button', { name: 'Download' })).toBeVisible()
  await shot(page, 'details')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(pane).toBeHidden()
})

test('a change made through JMAP elsewhere appears without a reload', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'WebKit runs without the push stream')
  const a = await api()
  const box = await sandbox(a, 'push')
  await openFiles(page, browserName, box.hash)
  await a.put(box.id, 'pushed.txt', 'x')
  await expect(rowNamed(page, 'pushed.txt')).toBeVisible()
})

test('changes made while the push stream was down show after it reconnects: list and a renamed ancestor', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'WebKit runs without the push stream')
  const a = await api()
  const box = await sandbox(a, 'resync')
  const inner = await a.mkdir(box.id, 'Inner')
  await openFiles(page, browserName, `#/files/folder/${inner}`)
  const leaveAndReturn = () =>
    page.evaluate(() => {
      dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
      dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    })
  await page.route('**/jmap/eventsource*', (route) => route.abort())
  await leaveAndReturn()
  await a.put(inner, 'while-away.bin', Api.bytes(300_000), 'application/octet-stream')
  await a.rename(box.id, `${box.name} renamed`)
  await page.waitForTimeout(500)
  await expect(rowNamed(page, 'while-away.bin')).toHaveCount(0)
  await page.unroute('**/jmap/eventsource*')
  await leaveAndReturn()
  await expect(rowNamed(page, 'while-away.bin')).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText(`${box.name} renamed`)
})

test('nothing from /jmap/ is in Cache Storage or localStorage after use', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'cache')
  await a.put(box.id, 'secret-name.txt', 'x')
  await openFiles(page, browserName, box.hash)
  await expect(rowNamed(page, 'secret-name.txt')).toBeVisible()
  const stored = await page.evaluate(async () => {
    const caches_ =
      'caches' in window
        ? await Promise.all(
            (await caches.keys()).map(async (k) => (await (await caches.open(k)).keys()).map((r) => r.url)),
          )
        : []
    return { cache: caches_.flat().filter((u) => u.includes('/jmap/')), local: JSON.stringify({ ...localStorage }) }
  })
  expect(stored.cache).toEqual([])
  expect(stored.local).not.toContain('secret-name')
})

test('shortcuts do not act on the list behind a native dialog the Share dialog opened', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'dialogkeys')
  await a.put(box.id, 'keep.txt', 'x')
  await openFiles(page, browserName, box.hash)
  await rowNamed(page, 'keep.txt').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Share folder…' }).click()
  const dialog = page.getByRole('dialog', { name: /^Share folder/ })
  await expect(dialog).toBeVisible()
  // a button inside the dialog has the focus, which is not a text field
  await dialog.getByRole('button', { name: 'Done' }).focus()
  await page.keyboard.press('#')
  await page.keyboard.press('Delete')
  await page.keyboard.press('c')
  await expect(page.getByLabel('Folder name')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Done' }).click()
  await expect(rowNamed(page, 'keep.txt')).toBeVisible()
  await expect(page.locator('.toast')).toHaveCount(0)
  expect(await a.find(box.id, 'keep.txt')).toBeTruthy()
})

test('offline: a banner says so, and a change fails and rolls back', async ({ page, browserName, context }) => {
  test.skip(browserName !== 'chromium', 'offline emulation is checked in Chromium')
  const a = await api()
  const box = await sandbox(a, 'offline')
  await a.put(box.id, 'stay.txt', 'x')
  await openFiles(page, browserName, box.hash)
  await context.setOffline(true)
  await expect(page.getByText('You are offline.')).toBeVisible()
  await rowNamed(page, 'stay.txt').click()
  await page.keyboard.press('#')
  await expect(page.locator('.toast.error')).toContainText('Cannot reach the server')
  await expect(rowNamed(page, 'stay.txt')).toBeVisible()
  await context.setOffline(false)
  await expect(page.getByText('You are offline.')).toHaveCount(0)
})

test('opening a folder gives the list the keyboard', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'focus')
  await a.put(box.id, 'one.txt', 'x')
  await openFiles(page, browserName, box.hash)
  await expect(page.locator('.files-items')).toBeFocused()
})
