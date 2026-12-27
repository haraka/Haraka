import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, type Page, test } from '@playwright/test'
import { Api, EDIT, openFiles, READ, rowNamed, sandbox } from '../../webmail/files-support.ts'
import { evidence, freshUser, knownBug, toast, watch } from './fil-b-support.ts'

test.use({ serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'] })

const sha = (data: Uint8Array | Buffer): string => createHash('sha256').update(data).digest('hex')

/** The labels of the open menu, without the shortcut hints. */
const menuItems = async (page: Page): Promise<string[]> =>
  (await page.getByRole('menu', { name: 'Files' }).getByRole('menuitem').allInnerTexts()).map(
    (text) => text.split('\n')[0] as string,
  )

async function seedTrash(a: Api, trash: string, name: string): Promise<void> {
  await a.put(trash, name, 'x')
}

test('WM-FIL-063: every Download entry (row button, details, menu, d, selection bar) saves the same bytes under the same name', async ({
  page,
  browserName,
}) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'downloads')
  const bytes = Api.bytes(5000, 3)
  await a.put(box.id, 'data ünï.bin', bytes)
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)
  const row = rowNamed(page, 'data ünï.bin')
  const saved = async (start: () => Promise<unknown>): Promise<void> => {
    const [download] = await Promise.all([page.waitForEvent('download'), start()])
    expect(download.suggestedFilename()).toBe('data ünï.bin')
    expect(sha(await readFile(await download.path()))).toBe(sha(bytes))
  }

  await row.hover()
  await saved(() => row.getByRole('button', { name: 'Download' }).click())
  await row.click()
  await saved(() => page.getByRole('toolbar', { name: 'Selection' }).getByRole('button', { name: 'Download' }).click())
  await saved(() => page.keyboard.press('d'))
  await row.click({ button: 'right' })
  await saved(() => page.getByRole('menuitem', { name: /^Download/ }).click())
  await page.keyboard.press('i')
  await saved(() => page.locator('.files-details').getByRole('button', { name: 'Download' }).click())
  expect(found.problems).toEqual([])
})

test('WM-FIL-065: the hover actions sit in their own column and cover neither size nor date', async ({
  page,
  browserName,
}) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'hover')
  await a.put(box.id, 'wide-file-with-a-long-name.txt', 'x'.repeat(2000))
  await a.mkdir(box.id, 'Folder')
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)
  for (const [name, buttons] of [
    ['wide-file-with-a-long-name.txt', ['Download', 'Delete']],
    ['Folder', ['Share', 'Delete']],
  ] as const) {
    const row = rowNamed(page, name)
    await row.hover()
    const column = row.locator('.row-actions')
    await expect(column).toBeVisible()
    for (const button of buttons) await expect(column.getByRole('button', { name: button })).toBeVisible()
    const actions = (await column.boundingBox()) as { x: number }
    for (const cell of ['.files-size', '.files-mod']) {
      const at = (await row.locator(cell).boundingBox()) as { x: number; width: number }
      expect(at.x + at.width, `${name}: ${cell} is under the actions`).toBeLessThanOrEqual(actions.x)
    }
  }
  expect(found.problems).toEqual([])
})

test('WM-FIL-066: the row menu offers what the row, the selection and the place allow', async ({
  page,
  browserName,
}) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'menus')
  await a.put(box.id, 'f.txt', 'x')
  await a.put(box.id, 'g.txt', 'x')
  await a.mkdir(box.id, 'Dir')
  const trash = (await a.children(null)).find((n) => n.name === 'Trash')?.id as string
  await seedTrash(a, trash, 'old.txt')
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)

  await rowNamed(page, 'f.txt').click({ button: 'right' })
  expect(await menuItems(page)).toEqual([
    'Download',
    'Open in new tab',
    'Copy link',
    'Rename',
    'Move to…',
    'Copy to…',
    'Make a copy',
    'Share folder…',
    'Details',
    'Delete',
  ])
  await page.keyboard.press('Escape')

  await rowNamed(page, 'Dir').click({ button: 'right' })
  expect(await menuItems(page)).toEqual([
    'Open',
    'Open in new tab',
    'Copy link',
    'Rename',
    'Move to…',
    'Copy to…',
    'Make a copy',
    'Share…',
    'Details',
    'Delete',
  ])
  await page.keyboard.press('Escape')

  await rowNamed(page, 'f.txt').click()
  await rowNamed(page, 'g.txt').click({ modifiers: ['ControlOrMeta'] })
  await rowNamed(page, 'g.txt').click({ button: 'right' })
  expect(await menuItems(page)).toEqual(['Move to…', 'Copy to…', 'Make copies', 'Delete'])
  await page.keyboard.press('Escape')

  expect(found.problems).toEqual([])
})

test('WM-FIL-066: the Trash row menu offers Restore and Delete forever, and nothing that shares or changes the Trash', async ({
  page,
  browserName,
}) => {
  knownBug('B01', 'the menu of a trashed file offers "Share folder…" and opens the share dialog of the Trash')
  const user = await freshUser()
  const a = await Api.as(user)
  const trash = (await a.children(null)).find((n) => n.name === 'Trash')?.id as string
  await seedTrash(a, trash, 'old.txt')
  await openFiles(page, browserName, '#/files/trash', user)
  await rowNamed(page, 'old.txt').click({ button: 'right' })
  await evidence(page, 'w6-filters-B01')
  expect(await menuItems(page)).toEqual([
    'Download',
    'Open in new tab',
    'Copy link',
    'Details',
    'Restore',
    'Delete forever',
  ])
})

test('WM-FIL-067: the background menu has Upload files…, New folder and Select all, and only Select all without add rights', async ({
  page,
  browserName,
  browser,
}) => {
  const owner = await freshUser()
  const reader = await freshUser()
  const [o, r] = await Promise.all([Api.as(owner), Api.as(reader)])
  const box = await sandbox(o, 'background')
  await o.put(box.id, 'f.txt', 'x')
  await o.share(box.id, await o.principalId(reader.username), READ)
  await r.subscribe(o.accountId, box.id)
  const found = watch(page)
  await openFiles(page, browserName, box.hash, owner)
  const background = page.locator('.files-items')
  await background.click({ button: 'right', position: { x: 400, y: 400 } })
  expect(await menuItems(page)).toEqual(['Upload files…', 'New folder', 'Select all'])
  await page.getByRole('menuitem', { name: /^Select all/ }).click()
  await expect(page.locator('.sel-count')).toHaveText('1 selected')

  const context = await browser.newContext({ serviceWorkers: 'block' })
  const other = await context.newPage()
  try {
    await openFiles(other, browserName, `#/account/${o.accountId}/files/folder/${box.id}`, reader)
    await expect(rowNamed(other, 'f.txt')).toBeVisible()
    await other.locator('.files-items').click({ button: 'right', position: { x: 400, y: 400 } })
    expect(await menuItems(other)).toEqual(['Select all'])
  } finally {
    await context.close()
  }
  expect(found.problems).toEqual([])
})

test('WM-FIL-069: Open in new tab opens the route in a new tab and Copy link puts the same address on the clipboard', async ({
  page,
  browserName,
  context,
}) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'links')
  const dir = await a.mkdir(box.id, 'Dir')
  const file = await a.put(box.id, 'f.txt', 'x')
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)
  const base = new URL(page.url())
  const link = (hash: string) => `${base.origin}${base.pathname}${hash}`

  const popped = async (open: () => Promise<unknown>): Promise<Page> => {
    const [popup] = await Promise.all([context.waitForEvent('page'), open()])
    return popup
  }
  await rowNamed(page, 'Dir').click({ button: 'right' })
  let popup = await popped(() => page.getByRole('menuitem', { name: 'Open in new tab' }).click())
  await popup.waitForLoadState()
  expect(popup.url()).toBe(link(`#/files/folder/${dir}`))
  await popup.close()

  await rowNamed(page, 'f.txt').click({ button: 'right' })
  popup = await popped(() => page.getByRole('menuitem', { name: 'Open in new tab' }).click())
  await popup.waitForLoadState()
  expect(popup.url()).toBe(link(`#/files/folder/${box.id}/node/${file}`))
  await popup.close()

  await rowNamed(page, 'f.txt').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Copy link' }).click()
  await expect(toast(page)).toContainText('Link copied')
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link(`#/files/folder/${box.id}/node/${file}`))
  await rowNamed(page, 'Dir').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Copy link' }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(link(`#/files/folder/${dir}`))
  expect(found.problems).toEqual([])
})

test('WM-FIL-070: Share opens the dialog from the row icon, s, the menu and the details; a person without the right has none of them', async ({
  page,
  browserName,
  browser,
}) => {
  const owner = await freshUser()
  const editor = await freshUser()
  const [o, e] = await Promise.all([Api.as(owner), Api.as(editor)])
  const box = await sandbox(o, 'share entries')
  const sub = await o.mkdir(box.id, 'Sub')
  await o.put(box.id, 'f.txt', 'x')
  await o.put(sub, 'inside.txt', 'x')
  const found = watch(page)
  await openFiles(page, browserName, box.hash, owner)
  const dialog = (name: string) => page.getByRole('dialog', { name: `Share folder “${name}”` })
  const closeDialog = async (name: string) => {
    await expect(dialog(name)).toBeVisible()
    await dialog(name).getByRole('button', { name: 'Done' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
  }

  await rowNamed(page, 'Sub').hover()
  await rowNamed(page, 'Sub').getByRole('button', { name: 'Share' }).click()
  await closeDialog('Sub')
  await rowNamed(page, 'Sub').click()
  await page.keyboard.press('s')
  await closeDialog('Sub')
  await rowNamed(page, 'f.txt').click()
  await page.keyboard.press('s')
  await closeDialog(box.name)
  await rowNamed(page, 'Sub').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Share…' }).click()
  await closeDialog('Sub')
  await page.keyboard.press('i')
  await rowNamed(page, 'Sub').click()
  await page.locator('.files-details').getByRole('button', { name: 'Share…' }).click()
  await closeDialog('Sub')

  // a person who may edit but not share
  await o.share(box.id, await o.principalId(editor.username), EDIT)
  await e.subscribe(o.accountId, box.id)
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const other = await context.newPage()
  try {
    const seen = watch(other)
    await openFiles(other, browserName, `#/account/${o.accountId}/files/folder/${box.id}`, editor)
    await expect(rowNamed(other, 'Sub')).toBeVisible()
    await rowNamed(other, 'Sub').hover()
    await expect(rowNamed(other, 'Sub').getByRole('button', { name: 'Share' })).toHaveCount(0)
    await rowNamed(other, 'Sub').click()
    await other.keyboard.press('s')
    await other.keyboard.press('i')
    await expect(other.locator('.files-details')).toContainText('Sub')
    await expect(other.getByRole('dialog')).toHaveCount(0)
    await expect(other.locator('.files-details').getByRole('button', { name: 'Share…' })).toHaveCount(0)
    await rowNamed(other, 'Sub').click({ button: 'right' })
    expect(await menuItems(other)).not.toContain('Share…')
    await other.keyboard.press('Escape')
    await rowNamed(other, 'f.txt').click({ button: 'right' })
    expect(await menuItems(other)).not.toContain('Share folder…')
    expect(seen.problems).toEqual([])
  } finally {
    await context.close()
  }
  expect(found.problems).toEqual([])
})
