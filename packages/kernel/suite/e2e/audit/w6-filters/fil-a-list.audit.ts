import { expect, type Page, test } from '@playwright/test'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { suiteLogin } from '../../webmail/phone.ts'
import {
  ALICE,
  Api,
  expectNames,
  openFiles,
  patchFilenodeCapability,
  putDated,
  rowNamed,
  READ,
  rowsOf,
  sandbox,
  bobPage,
  sharedWithBob,
  watch,
} from './fil-a-support.ts'

test.use({ serviceWorkers: 'block' })

const api = () => Api.as(ALICE)
const crumb = (page: Page) => page.getByRole('navigation', { name: 'Breadcrumb' })
const current = (page: Page) => page.locator('.files-crumbs [aria-current=page]')

test('WM-FIL-001: Files is a tab in the rail and opens My files; without the filenode capability the tab is absent', async ({
  page,
  browserName,
}) => {
  const bad = watch(page)
  await suiteLogin(page, browserName, ALICE, '#/')
  await page.getByRole('navigation', { name: 'Apps' }).getByRole('tab', { name: 'Files' }).click()
  await expect(page).toHaveURL(/#\/files$/)
  await expect(page.getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true')
  await expect(current(page)).toHaveText('My files')
  expect(bad.problems).toEqual([])

  // the same server, a session without the capability (a fresh page: the session is read at start)
  const other = await page.context().newPage()
  await other.route('**/.well-known/jmap', async (route) => {
    const res = await route.fetch()
    const session = await res.json()
    const cap = 'urn:ietf:params:jmap:filenode'
    delete session.capabilities[cap]
    for (const account of Object.values<{ accountCapabilities: Record<string, unknown> }>(session.accounts))
      delete account.accountCapabilities[cap]
    delete session.primaryAccounts[cap]
    await route.fulfill({ response: res, json: session })
  })
  await other.goto('/webmail/#/')
  await expect(other.locator('.app[data-status=ready]')).toBeAttached()
  await expect(other.getByRole('tab', { name: 'Contacts' })).toBeVisible()
  await expect(other.getByRole('tab', { name: 'Files' })).toHaveCount(0)
  await other.close()
})

test('WM-FIL-002: the routes name the place by ids: folder, trash, shared and node survive a reload and a rename', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'routes')
  const inner = await a.mkdir(box.id, 'Inner')
  const file = await a.put(inner, 'doc.txt', 'x')
  const bad = watch(page)
  await openFiles(page, browserName, `#/files/folder/${inner}`)
  await expect(current(page)).toHaveText('Inner')
  await expect(crumb(page)).toContainText(box.name)
  // the URL holds ids: a rename elsewhere keeps the link, the crumb shows the new name
  await a.rename(inner, 'Inner renamed')
  await page.reload()
  await expect(page.locator('.files-list[data-status=ready]')).toBeVisible()
  await expect(current(page)).toHaveText('Inner renamed')
  await expect(rowNamed(page, 'doc.txt')).toBeVisible()
  expect(page.url()).toContain(`/folder/${inner}`)

  await page.goto(`/webmail/#/files/folder/${inner}/node/${file}`)
  await expect(page.locator('.files-details')).toContainText('doc.txt')
  await expect(page.locator('.files-details')).toContainText('Text')
  await page.reload()
  await expect(page.locator('.files-details')).toContainText('doc.txt')
  await expect(page).toHaveURL(new RegExp(`/node/${file}$`))

  await page.goto('/webmail/#/files/trash')
  await expect(current(page)).toHaveText('Trash')
  await page.reload()
  await expect(current(page)).toHaveText('Trash')

  await page.goto('/webmail/#/files/shared')
  await expect(page.getByRole('heading', { name: 'Shared with me' })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Shared with me' })).toBeVisible()
  await page.goBack()
  await expect(current(page)).toHaveText('Trash')
  expect(bad.problems).toEqual([])
})

test('WM-FIL-004: a row shows icon, name with whole extension, size, date and a kind by extension, then by media type', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'kinds')
  const cases: [name: string, type: string, kind: string][] = [
    ['report.pdf', 'application/pdf', 'PDF document'],
    ['photo.PNG', 'application/octet-stream', 'Image'],
    ['bundle.zip', 'application/octet-stream', 'Archive'],
    ['notes.txt', 'text/plain', 'Text'],
    ['sheet.xlsx', 'application/octet-stream', 'Spreadsheet'],
    ['letter.docx', 'application/octet-stream', 'Document'],
    ['deck.pptx', 'application/octet-stream', 'Presentation'],
    ['song.mp3', 'application/octet-stream', 'Audio'],
    ['clip.mp4', 'application/octet-stream', 'Video'],
    ['blob.xyz', 'application/octet-stream', 'File'],
    ['no-extension-image', 'image/png', 'Image'],
    ['no-extension-sound', 'audio/ogg', 'Audio'],
    ['no-extension-text', 'text/csv', 'Text'],
    ['extension-wins.txt', 'image/png', 'Text'],
  ]
  await a.mkdir(box.id, 'Projects')
  for (const [name, type] of cases) await a.put(box.id, name, Api.bytes(2048), type)
  await openFiles(page, browserName, box.hash)
  await expect(rowNamed(page, 'Projects')).toHaveAttribute('aria-label', /^Projects, Folder, —, modified /)
  for (const [name, , kind] of cases) {
    const label = new RegExp(`^${name.replace(/\./g, '\\.')}, ${kind}, 2\\.0 KB, modified .+`)
    await expect(rowNamed(page, name), name).toHaveAttribute('aria-label', label)
  }
  const row = rowNamed(page, 'report.pdf')
  await expect(row.locator('.files-size')).toHaveText('2.0 KB')
  await expect(row.locator('.files-mod')).toHaveText(/\S/)
  await expect(row.locator('.files-name .ext')).toHaveText('.pdf')
  await expect(row.locator('.files-pick svg, .files-pick .icon').first()).toBeVisible()
})

test('WM-FIL-006: the header buttons sort by Name, Size and Modified, flip with a second click and say so; an unsupported sort is disabled', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'headers')
  await a.mkdir(box.id, 'Folder')
  await putDated(a, box.id, 'b-middle.txt', '2021-06-01T10:00:00Z', 10)
  await putDated(a, box.id, 'a-oldest.txt', '2020-01-01T10:00:00Z', 30)
  await putDated(a, box.id, 'c-newest.txt', '2022-12-01T10:00:00Z', 20)
  await openFiles(page, browserName, box.hash)
  const header = (column: string) => page.getByRole('button', { name: new RegExp(`^Sort by ${column}`) })
  await expect(header('Name')).toHaveAttribute('aria-label', 'Sort by Name, sorted ascending')
  await expect(header('Size')).toHaveAttribute('aria-label', 'Sort by Size')
  await expect(header('Name')).toContainText('▲')

  await header('Modified').click()
  await expect(header('Modified')).toHaveAttribute('aria-label', 'Sort by Modified, sorted ascending')
  await expect(header('Name')).toHaveAttribute('aria-label', 'Sort by Name')
  await expectNames(page, ['Folder', 'a-oldest.txt', 'b-middle.txt', 'c-newest.txt'])
  await header('Modified').click()
  await expect(header('Modified')).toHaveAttribute('aria-label', 'Sort by Modified, sorted descending')
  await expect(header('Modified')).toContainText('▼')
  await expectNames(page, ['Folder', 'c-newest.txt', 'b-middle.txt', 'a-oldest.txt'])

  await header('Size').click()
  await expectNames(page, ['Folder', 'b-middle.txt', 'c-newest.txt', 'a-oldest.txt'])
  await header('Size').click()
  await expect(header('Size')).toHaveAttribute('aria-label', 'Sort by Size, sorted descending')
  await expectNames(page, ['Folder', 'a-oldest.txt', 'c-newest.txt', 'b-middle.txt'])
})

test('WM-FIL-006: a header whose property the server cannot sort by is disabled', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'headers-off')
  await a.put(box.id, 'x.txt', 'x')
  await patchFilenodeCapability(page, { fileNodeQuerySortOptions: ['id', 'name', 'modified'] })
  await openFiles(page, browserName, box.hash)
  await expect(page.getByRole('button', { name: /^Sort by Size/ })).toBeDisabled()
  await expect(page.getByRole('button', { name: /^Sort by Modified/ })).toBeEnabled()
  await expect(page.getByRole('button', { name: /^Sort by Name/ })).toBeEnabled()
})

test('WM-FIL-007: the Actions menu has a Sort submenu with Kind and Created; the checked item follows the sort', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'sortmenu')
  await a.mkdir(box.id, 'Folder')
  await a.put(box.id, 'b.zzz', 'x', 'application/zip')
  await a.put(box.id, 'a.zzz', 'x', 'text/plain')
  await a.put(box.id, 'c.zzz', 'x', 'application/a-first')
  await openFiles(page, browserName, box.hash)
  const open = async () => {
    await page.getByRole('button', { name: 'Actions' }).click()
    await page.getByRole('menuitem', { name: 'Sort' }).click()
  }
  const item = (name: string) => page.getByRole('menuitemcheckbox', { name })
  await open()
  for (const label of ['Name', 'Modified', 'Size', 'Kind', 'Created', 'Descending'])
    await expect(item(label)).toBeVisible()
  await expect(item('Name')).toHaveAttribute('aria-checked', 'true')
  await expect(item('Descending')).toHaveAttribute('aria-checked', 'false')
  await item('Kind').click()
  // Kind sorts by media type: application/a-first, application/zip, text/plain
  await expectNames(page, ['Folder', 'c.zzz', 'b.zzz', 'a.zzz'])
  await expect(page.getByRole('button', { name: /^Sort by Name$/ })).toBeVisible()
  await open()
  await expect(item('Kind')).toHaveAttribute('aria-checked', 'true')
  await expect(item('Name')).toHaveAttribute('aria-checked', 'false')
  await item('Descending').click()
  await expectNames(page, ['Folder', 'a.zzz', 'b.zzz', 'c.zzz'])
  await open()
  await expect(item('Descending')).toHaveAttribute('aria-checked', 'true')
  await item('Created').click()
  await open()
  await expect(item('Created')).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')
})

test('WM-FIL-007: Created and Modified in the Sort menu order by their own date', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'sortdates')
  await putDated(a, box.id, 'a.txt', '2022-01-01T10:00:00Z', 1, '2020-01-01T10:00:00Z')
  await putDated(a, box.id, 'b.txt', '2021-01-01T10:00:00Z', 1, '2021-01-01T10:00:00Z')
  await putDated(a, box.id, 'c.txt', '2020-01-01T10:00:00Z', 1, '2022-01-01T10:00:00Z')
  await openFiles(page, browserName, box.hash)
  const choose = async (label: string) => {
    await page.getByRole('button', { name: 'Actions' }).click()
    await page.getByRole('menuitem', { name: 'Sort' }).click()
    await page.getByRole('menuitemcheckbox', { name: label }).click()
  }
  await choose('Created')
  await expectNames(page, ['a.txt', 'b.txt', 'c.txt'])
  await choose('Modified')
  await expectNames(page, ['c.txt', 'b.txt', 'a.txt'])
})

test('WM-FIL-007: the sort menu offers only what the server lists in fileNodeQuerySortOptions', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'sortmenu-limited')
  await a.put(box.id, 'x.txt', 'x')
  await patchFilenodeCapability(page, { fileNodeQuerySortOptions: ['name', 'modified'] })
  await openFiles(page, browserName, box.hash)
  await page.getByRole('button', { name: 'Actions' }).click()
  await page.getByRole('menuitem', { name: 'Sort' }).click()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Modified' })).toBeVisible()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Name' })).toBeVisible()
  for (const label of ['Size', 'Kind', 'Created'])
    await expect(page.getByRole('menuitemcheckbox', { name: label })).toHaveCount(0)
})

test('WM-FIL-008: a long folder shows "N–M of total", keeps few rows in the page and loads the last row on scroll', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'paged')
  const blob = await a.upload('x')
  const all = Array.from({ length: 250 }, (_, i) => [
    `f${i}`,
    { '@type': 'File', parentId: box.id, name: `f${String(i).padStart(3, '0')}.txt`, blobId: blob },
  ])
  for (let i = 0; i < 250; i += 50) await a.call('FileNode/set', { create: Object.fromEntries(all.slice(i, i + 50)) })
  await openFiles(page, browserName, box.hash)
  const pill = page.locator('.count-pill')
  await expect(pill).toHaveText(/^1–\d+ of 250$/)
  const domRows = await page.locator('.files-row').count()
  expect(domRows).toBeLessThan(60)
  await page.locator('.files-items').evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await expect(rowNamed(page, 'f249.txt')).toBeVisible()
  await expect(pill).toHaveText(/^\d+–250 of 250$/)
  expect(await page.locator('.files-row').count()).toBeLessThan(60)
  await expect(page.locator('.files-row.placeholder')).toHaveCount(0)
})

test('WM-FIL-010: the up arrow (and u) goes to the parent folder; in the Trash it returns to My files; the top level has none', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'up')
  const sub = await a.mkdir(box.id, 'Sub')
  await a.mkdir(sub, 'Deeper')
  await openFiles(page, browserName, '#/files')
  await expect(page.getByRole('button', { name: 'Up one folder' })).toHaveCount(0)
  await page.goto(`/webmail/${box.hash}`)
  const up = page.getByRole('button', { name: 'Up one folder' })
  await expect(up).toHaveAttribute('title', 'Up one folder (u)')
  await rowNamed(page, 'Sub').dblclick()
  await expect(current(page)).toHaveText('Sub')
  await expect(rowNamed(page, 'Deeper')).toBeVisible()
  await up.click()
  await expect(current(page)).toHaveText(box.name)
  await expect(rowNamed(page, 'Sub')).toBeVisible()
  await rowNamed(page, 'Sub').dblclick()
  await expect(current(page)).toHaveText('Sub')
  await expect(page.locator('.files-items')).toBeFocused()
  await page.keyboard.press('u')
  await expect(current(page)).toHaveText(box.name)
  await page.goto('/webmail/#/files/trash')
  await expect(current(page)).toHaveText('Trash')
  await page.getByRole('button', { name: 'Up one folder' }).click()
  await expect(current(page)).toHaveText('My files')
  await expect(page).toHaveURL(/#\/files$/)
})

test('WM-FIL-011: Enter opens a selected folder; the URL changes and the list has the keyboard', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'enter')
  const sub = await a.mkdir(box.id, 'Sub')
  await a.put(sub, 'inside.txt', 'x')
  await openFiles(page, browserName, box.hash)
  await rowNamed(page, 'Sub').click()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(new RegExp(`/folder/${sub}$`))
  await expect(rowNamed(page, 'inside.txt')).toBeVisible()
  await expect(page.locator('.files-items')).toBeFocused()
})

test('WM-FIL-012: double-click, Enter and o on a file download it, with no preview', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'open-file')
  const bytes = Api.bytes(3000, 3)
  await a.put(box.id, 'pic.png', bytes, 'image/png')
  await a.put(box.id, 'doc.pdf', bytes, 'application/pdf')
  const bad = watch(page)
  await openFiles(page, browserName, box.hash)
  const pages = page.context().pages().length
  const download = async (action: () => Promise<void>, filename: string) => {
    const [d] = await Promise.all([page.waitForEvent('download'), action()])
    expect(d.suggestedFilename()).toBe(filename)
    expect(
      createHash('sha256')
        .update(await readFile(await d.path()))
        .digest('hex'),
    ).toBe(createHash('sha256').update(bytes).digest('hex'))
  }
  await download(() => rowNamed(page, 'pic.png').dblclick(), 'pic.png')
  await rowNamed(page, 'doc.pdf').click()
  await download(() => page.keyboard.press('Enter'), 'doc.pdf')
  await download(() => page.keyboard.press('o'), 'doc.pdf')
  // the list stays: no viewer, no new tab, no image or frame of the file
  expect(page.context().pages().length).toBe(pages)
  await expect(page.locator('img[src*="/download/"], iframe, embed, object')).toHaveCount(0)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page).toHaveURL(new RegExp(`/folder/${box.id}$`))
  expect(bad.problems).toEqual([])
})

test('WM-FIL-013: / focuses the search box; it filters this folder only; Esc clears', async ({ page, browserName }) => {
  const a = await api()
  const box = await sandbox(a, 'search')
  await a.put(box.id, 'banana.txt', 'x')
  await a.put(box.id, 'apple.txt', 'x')
  const sub = await a.mkdir(box.id, 'Sub')
  await a.put(sub, 'banana-nested.txt', 'x')
  await openFiles(page, browserName, box.hash)
  await page.locator('.files-items').focus()
  await page.keyboard.press('/')
  const field = page.getByLabel('Search files')
  await expect(field).toBeFocused()
  await page.keyboard.type('nan')
  await expectNames(page, ['banana.txt'])
  await page.keyboard.press('Escape')
  await expect(field).toHaveValue('')
  await expect(rowsOf(page)).toHaveCount(3)
})

test('WM-FIL-014: an empty folder shows its hints; a folder you can only view shows no hints and no drop text', async ({
  page,
  browser,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'empty-hints')
  await openFiles(page, browserName, box.hash)
  await expect(page.getByText('This folder is empty')).toBeVisible()
  await expect(page.getByText('Drop files here')).toBeVisible()
  const hints = page.locator('.empty-hints')
  await expect(hints.locator('kbd')).toHaveText(['Shift+U', 'c', '?'])
  await expect(hints).toContainText('Upload')
  await expect(hints).toContainText('New folder')
  await expect(hints).toContainText('Shortcuts')

  test.skip(browserName !== 'chromium', 'two browser contexts')
  const share = await sharedWithBob('empty-readonly', READ)
  try {
    const bob = await bobPage(browser, browserName, share.hashForBob)
    await expect(bob.getByText('This folder is empty')).toBeVisible()
    await expect(bob.getByText('Drop files here')).toHaveCount(0)
    await expect(bob.locator('.empty-hints')).toHaveCount(0)
    await bob.context().close()
  } finally {
    await share.done()
  }
})

test('WM-FIL-016: a folder that fails to load says so with the reason, and Try again loads it', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'loadfail')
  const sub = await a.mkdir(box.id, 'Sub')
  await a.put(sub, 'inside.txt', 'x')
  await openFiles(page, browserName, box.hash)
  let failing = true
  await page.route('**/jmap/api', async (route) => {
    if (failing && (route.request().postData() ?? '').includes('FileNode/query'))
      return route.abort('connectionrefused')
    return route.fallback()
  })
  await rowNamed(page, 'Sub').dblclick()
  const alert = page.locator('.files-items').getByRole('alert')
  await expect(alert).toContainText('Could not load this folder: ')
  await expect(alert).toContainText('Cannot reach the server')
  failing = false
  await alert.getByRole('button', { name: 'Try again' }).click()
  await expect(rowNamed(page, 'inside.txt')).toBeVisible()
  await expect(page.locator('.files-items').getByRole('alert')).toHaveCount(0)
})

test('WM-FIL-018: while a folder loads the list shows twelve placeholder rows hidden from assistive technology', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'skeleton')
  const sub = await a.mkdir(box.id, 'Sub')
  await a.put(sub, 'inside.txt', 'x')
  await openFiles(page, browserName, box.hash)
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/jmap/api', async (route) => {
    if ((route.request().postData() ?? '').includes('FileNode/query')) await held
    return route.fallback()
  })
  await rowNamed(page, 'Sub').dblclick()
  const skeleton = page.locator('.files-skeleton')
  await expect(skeleton).toHaveAttribute('aria-hidden', 'true')
  await expect(skeleton.locator('.files-row.placeholder')).toHaveCount(12)
  await expect(page.locator('.files-list')).toHaveAttribute('data-status', 'loading')
  release()
  await expect(rowNamed(page, 'inside.txt')).toBeVisible()
  await expect(skeleton).toHaveCount(0)
})

test('WM-FIL-020: the round button of a row and the header checkbox select and clear', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'pick')
  for (const n of ['a', 'b', 'c']) await a.put(box.id, `${n}.txt`, n)
  await openFiles(page, browserName, box.hash)
  const pick = (name: string) => rowNamed(page, name).getByRole('button', { name: /^(Select|Deselect)$/ })
  const selected = () => page.locator('.files-row[aria-selected=true]')
  await expect(pick('a.txt')).toHaveAttribute('aria-label', 'Select')
  await pick('a.txt').click()
  await expect(selected()).toHaveCount(1)
  await expect(pick('a.txt')).toHaveText('✓')
  await expect(pick('a.txt')).toHaveAttribute('aria-label', 'Deselect')
  await pick('c.txt').click()
  await expect(page.locator('.sel-count')).toHaveText('2 selected')
  await pick('a.txt').click()
  await expect(selected()).toHaveCount(1)
  await expect(rowNamed(page, 'c.txt')).toHaveAttribute('aria-selected', 'true')
  const all = page.getByRole('checkbox', { name: 'Select all' })
  await expect(all).not.toBeChecked()
  await all.check()
  await expect(selected()).toHaveCount(3)
  await expect(all).toBeChecked()
  await expect(page.locator('.sel-count')).toHaveText('3 selected')
  await all.uncheck()
  await expect(selected()).toHaveCount(0)
  await expect(page.getByRole('toolbar', { name: 'Selection' })).toHaveCount(0)
})

test('WM-FIL-022: Space toggles the row that has the focus (x does it for the cursor row)', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'space')
  for (const n of ['a', 'b', 'c']) await a.put(box.id, `${n}.txt`, n)
  await openFiles(page, browserName, box.hash)
  const row = (name: string) => rowNamed(page, name)
  // the row has the focus after a click: it is selected, Space unselects it, Space again selects it
  await row('b.txt').click()
  await expect(row('b.txt')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Space')
  await expect(row('b.txt')).toHaveAttribute('aria-selected', 'false')
  await page.keyboard.press('Space')
  await expect(row('b.txt')).toHaveAttribute('aria-selected', 'true')
  // the list has the focus and the cursor moves with j: the key for the cursor row is x
  await page.keyboard.press('Escape')
  await page.locator('.files-items').focus()
  await page.keyboard.press('j')
  await expect(page.locator('.files-row.cursor .files-name')).toHaveText('c.txt')
  await page.keyboard.press('x')
  await expect(row('c.txt')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('x')
  await expect(row('c.txt')).toHaveAttribute('aria-selected', 'false')
})

test('WM-FIL-021: the selection bar counts, downloads one file, moves, copies, deletes and clears; Trash offers Restore and Delete forever', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'selbar')
  const dest = await a.mkdir(box.id, 'Dest')
  const bytes = Api.bytes(500, 9)
  await a.put(box.id, 'one.txt', bytes)
  await a.put(box.id, 'two.txt', 'two')
  await a.put(box.id, 'three.txt', 'three')
  await a.put(box.id, 'four.txt', 'four')
  await a.put(box.id, 'five.txt', 'five')
  const bad = watch(page)
  await openFiles(page, browserName, box.hash)
  const bar = page.getByRole('toolbar', { name: 'Selection' })
  const tool = (name: string) => bar.getByRole('button', { name, exact: true })

  await rowNamed(page, 'one.txt').click()
  await expect(bar.locator('.sel-count')).toHaveText('1 selected')
  const [download] = await Promise.all([page.waitForEvent('download'), tool('Download').click()])
  expect(download.suggestedFilename()).toBe('one.txt')
  expect(
    createHash('sha256')
      .update(await readFile(await download.path()))
      .digest('hex'),
  ).toBe(createHash('sha256').update(bytes).digest('hex'))

  await rowNamed(page, 'Dest').click()
  await expect(tool('Download')).toHaveCount(0)
  await rowNamed(page, 'two.txt').click({ modifiers: ['ControlOrMeta'] })
  await expect(bar.locator('.sel-count')).toHaveText('2 selected')
  await expect(tool('Download')).toHaveCount(0)

  await tool('Move').click()
  const moveDialog = page.getByRole('dialog', { name: 'Move 2 items to…' })
  await expect(moveDialog).toBeVisible()
  await moveDialog.getByRole('button', { name: 'Cancel' }).click()
  await tool('Copy').click()
  await expect(page.getByRole('dialog', { name: 'Copy 2 items to…' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await tool('Clear the selection').click()
  await expect(bar).toHaveCount(0)
  await expect(page.locator('.files-row[aria-selected=true]')).toHaveCount(0)

  await rowNamed(page, 'four.txt').click()
  await rowNamed(page, 'five.txt').click({ modifiers: ['ControlOrMeta'] })
  await tool('Move').click()
  const picker = page.getByRole('dialog', { name: 'Move 2 items to…' })
  await picker.getByRole('button', { name: /^Dest/ }).click()
  await picker.getByRole('button', { name: 'Move here' }).click()
  await expect(page.locator('.toast')).toContainText('Moved 2 items to “Dest”')
  await expect(rowNamed(page, 'four.txt')).toHaveCount(0)
  expect(await a.find(dest, 'four.txt')).toBeTruthy()
  expect(await a.find(dest, 'five.txt')).toBeTruthy()

  await rowNamed(page, 'two.txt').click()
  await rowNamed(page, 'three.txt').click({ modifiers: ['ControlOrMeta'] })
  await tool('Delete').click()
  await expect(page.locator('.toast')).toContainText('Deleted 2 items')
  await expect(rowNamed(page, 'two.txt')).toHaveCount(0)
  await expect(rowNamed(page, 'three.txt')).toHaveCount(0)
  expect(await a.find(box.id, 'two.txt')).toBeUndefined()

  await page.getByRole('navigation', { name: 'Files' }).getByRole('button', { name: 'Trash' }).click()
  await rowNamed(page, 'two.txt').click()
  await expect(tool('Restore')).toBeVisible()
  await expect(tool('Delete forever')).toBeVisible()
  await expect(tool('Move')).toHaveCount(0)
  await expect(tool('Copy')).toHaveCount(0)
  await tool('Restore').click()
  await expect(rowNamed(page, 'two.txt')).toHaveCount(0)
  expect(await a.find(box.id, 'two.txt')).toBeTruthy()
  await rowNamed(page, 'three.txt').click()
  await tool('Delete forever').click()
  const confirm = page.getByRole('dialog', { name: 'Delete “three.txt”?' })
  await expect(confirm).toContainText('It cannot be restored.')
  await confirm.getByRole('button', { name: 'Delete' }).click()
  await expect(rowNamed(page, 'three.txt')).toHaveCount(0)
  expect(bad.problems).toEqual([])
})

test('WM-FIL-021: with view-only rights the bar keeps Download and Copy and disables Move and Delete', async ({
  browser,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'two browser contexts')
  const share = await sharedWithBob('selbar-readonly', READ)
  try {
    await share.alice.put(share.box.id, 'plan.txt', 'the plan')
    const bob = await bobPage(browser, browserName, share.hashForBob)
    await rowNamed(bob, 'plan.txt').click()
    const bar = bob.getByRole('toolbar', { name: 'Selection' })
    await expect(bar.getByRole('button', { name: 'Download', exact: true })).toBeEnabled()
    await expect(bar.getByRole('button', { name: 'Copy', exact: true })).toBeEnabled()
    await expect(bar.getByRole('button', { name: 'Move', exact: true })).toBeDisabled()
    await expect(bar.getByRole('button', { name: 'Delete', exact: true })).toBeDisabled()
    await bob.context().close()
  } finally {
    await share.done()
  }
})
