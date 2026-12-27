import { expect, type Page, test } from '@playwright/test'
import {
  ALICE,
  Api,
  bobPage,
  expectNames,
  openFiles,
  READ,
  rowNamed,
  sandbox,
  sharedWithBob,
  watch,
} from './fil-a-support.ts'

test.use({ serviceWorkers: 'block' })

const api = () => Api.as(ALICE)
const alertIn = (page: Page) => page.locator('.files-rename [role=alert], .picker-new [role=alert]')

test('WM-FIL-040: New folder from the toolbar, the sidebar New menu, the list menu and c; the field starts as "Untitled folder" selected; Enter creates and selects', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'newfolder-entries')
  const bad = watch(page)
  await openFiles(page, browserName, box.hash)
  const field = page.getByLabel('Folder name')
  const create = async (open: () => Promise<void>, name: string) => {
    await open()
    await expect(field).toBeFocused()
    await expect(field).toHaveValue('Untitled folder')
    expect(
      await field.evaluate((el: HTMLInputElement) => el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0)),
    ).toBe('Untitled folder')
    await page.keyboard.type(name)
    await page.keyboard.press('Enter')
    await expect(rowNamed(page, name)).toHaveAttribute('aria-selected', 'true')
    await expect(field).toHaveCount(0)
    expect(await a.find(box.id, name)).toBeTruthy()
  }
  await expect(page.getByRole('button', { name: 'New folder', exact: true }).first()).toHaveAttribute(
    'title',
    'New folder (c)',
  )
  await create(() => page.locator('.files-toolbar').getByRole('button', { name: 'New folder' }).click(), 'by-button')
  await create(async () => {
    await page.getByRole('navigation', { name: 'Files' }).getByRole('button', { name: 'New', exact: true }).click()
    await page.getByRole('menuitem', { name: 'New folder' }).click()
  }, 'by-sidebar')
  await create(async () => {
    await page.locator('.files-items').click({ button: 'right', position: { x: 300, y: 500 } })
    await page.getByRole('menuitem', { name: 'New folder' }).click()
  }, 'by-menu')
  await create(async () => {
    await page.locator('.files-items').focus()
    await page.keyboard.press('c')
  }, 'by-key')
  // a left field is dropped: leaving it makes no folder
  await page.keyboard.press('Escape')
  await page.locator('.files-items').focus()
  await page.keyboard.press('c')
  await page.getByLabel('Search files').click()
  await expect(field).toHaveCount(0)
  await expectNames(page, ['by-button', 'by-key', 'by-menu', 'by-sidebar'])
  expect(bad.problems).toEqual([])
})

const INVALID: [label: string, name: string, message: string][] = [
  ['empty', '', 'A name cannot be empty.'],
  ['blank', '   ', 'A name cannot be empty.'],
  ['dot', '.', '“.” and “..” cannot be used as names.'],
  ['dot dot', '..', '“.” and “..” cannot be used as names.'],
  ['control character', 'tab\tname', 'A name cannot contain control characters.'],
  ['slash', 'a/b', 'A name cannot contain “/”.'],
  ['question mark', 'what?', 'A name cannot contain “?”.'],
  ['colon', 'a:b', 'A name cannot contain “:”.'],
  ['backslash', 'a\\b', 'A name cannot contain “\\”.'],
  ['trailing dot', 'ends.', 'A name cannot end with a dot or a space.'],
  ['too long', 'n'.repeat(256), 'That name is too long.'],
  ['too long in bytes', '日'.repeat(100), 'That name is too long.'],
]

test('WM-FIL-041: each invalid folder name gets its own message under the field and nothing is created', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'names')
  await openFiles(page, browserName, box.hash)
  const field = page.getByLabel('Folder name')
  await page.locator('.files-items').focus()
  await page.keyboard.press('c')
  for (const [label, name, message] of INVALID) {
    await field.fill(name)
    await page.keyboard.press('Enter')
    await expect(alertIn(page), label).toHaveText(message)
    await expect(field, label).toBeFocused()
  }
  // typing again clears the message
  await field.fill('fine')
  await expect(alertIn(page)).toHaveCount(0)
  await page.keyboard.press('Escape')
  expect(await a.children(box.id)).toEqual([])
})

test('WM-FIL-041: a name is trimmed and stored in NFC; a name that cannot be stored as text is refused; Rename follows the same rules', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'names-nfc')
  await a.put(box.id, 'old.txt', 'x')
  await openFiles(page, browserName, box.hash)
  const field = page.getByLabel('Folder name')
  await page.locator('.files-items').focus()
  await page.keyboard.press('c')
  await field.fill('  Cafe\u0301 ')
  await page.keyboard.press('Enter')
  await expect(rowNamed(page, 'Café')).toBeVisible()
  const stored = (await a.children(box.id)).map((n) => n.name)
  expect(stored).toContain('Caf\u00e9')
  expect(stored).not.toContain('Cafe\u0301')

  await page.keyboard.press('c')
  await field.evaluate((el: HTMLInputElement) => {
    el.value = 'lone\ud800surrogate'
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await page.keyboard.press('Enter')
  await expect(alertIn(page)).toHaveText('The name has a character that cannot be stored.')
  await page.keyboard.press('Escape')

  await rowNamed(page, 'old.txt').click()
  await page.keyboard.press('F2')
  const rename = page.getByLabel('Name', { exact: true })
  for (const [label, name, message] of [
    ['empty', '', 'A name cannot be empty.'],
    ['slash', 'a/b.txt', 'A name cannot contain “/”.'],
    ['trailing dot', 'old.', 'A name cannot end with a dot or a space.'],
    ['forbidden', 'old|new.txt', 'A name cannot contain “|”.'],
  ] as const) {
    await rename.fill(name)
    await page.keyboard.press('Enter')
    await expect(alertIn(page), label).toHaveText(message)
  }
  await page.keyboard.press('Escape')
  await expect(rowNamed(page, 'old.txt')).toBeVisible()
  expect(await a.find(box.id, 'old.txt')).toBeTruthy()
})

test('WM-FIL-042: the top level refuses a folder named Trash or Shared with me, in any letter case, with the server\u2019s reason', async ({
  page,
  browserName,
}) => {
  const a = await api()
  await openFiles(page, browserName, '#/files')
  const field = page.getByLabel('Folder name')
  await page.locator('.files-items').focus()
  await page.keyboard.press('c')
  for (const name of ['Trash', 'trash', 'Shared with me', 'SHARED WITH ME']) {
    await field.fill(name)
    await page.keyboard.press('Enter')
    await expect(alertIn(page), name).toBeVisible()
    await expect(alertIn(page), name).not.toHaveText(/^$/)
    await expect(field).toBeFocused()
  }
  await page.keyboard.press('Escape')
  const top = (await a.children(null)).map((n) => n.name.toLowerCase())
  expect(top.filter((n) => n === 'shared with me')).toEqual([])
  expect(top.filter((n) => n === 'trash')).toHaveLength(1)
})

test('WM-FIL-043: Rename by r, the row menu and the details pane; a folder name is selected whole; leaving the field saves; a refused name stays in the field', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'rename-more')
  await a.put(box.id, 'by-key.txt', 'x')
  await a.put(box.id, 'by-menu.txt', 'x')
  await a.put(box.id, 'by-details.txt', 'x')
  await a.put(box.id, 'by-blur.txt', 'x')
  await a.put(box.id, 'taken.txt', 'x')
  await a.mkdir(box.id, 'Folder name')
  await openFiles(page, browserName, box.hash)
  const field = page.getByLabel('Name', { exact: true })

  await rowNamed(page, 'by-key.txt').click()
  await page.keyboard.press('r')
  await expect(field).toBeFocused()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('key-renamed.txt')
  await page.keyboard.press('Enter')
  await expect(rowNamed(page, 'key-renamed.txt')).toBeVisible()

  await rowNamed(page, 'by-menu.txt').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  await expect(field).toBeFocused()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('menu-renamed.txt')
  await page.keyboard.press('Enter')
  await expect(rowNamed(page, 'menu-renamed.txt')).toBeVisible()

  await rowNamed(page, 'by-details.txt').click()
  await page.keyboard.press('i')
  await page.locator('.files-details').getByRole('button', { name: 'Rename' }).click()
  await expect(field).toBeFocused()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('details-renamed.txt')
  await page.keyboard.press('Enter')
  await expect(rowNamed(page, 'details-renamed.txt')).toBeVisible()
  await page.keyboard.press('Escape')

  // a folder has no extension: its whole name is selected
  await rowNamed(page, 'Folder name').click()
  await page.keyboard.press('F2')
  await expect(field).toBeFocused()
  expect(
    await field.evaluate((el: HTMLInputElement) => el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0)),
  ).toBe('Folder name')
  await page.keyboard.press('Escape')

  // leaving the field saves the new name
  await rowNamed(page, 'by-blur.txt').click()
  await page.keyboard.press('F2')
  await expect(field).toBeFocused()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('blur-renamed.txt')
  await page.getByLabel('Search files').click()
  await expect(rowNamed(page, 'blur-renamed.txt')).toBeVisible()
  expect(await a.find(box.id, 'blur-renamed.txt')).toBeTruthy()

  // a refused name stays in the field with its reason; leaving then drops the edit
  await rowNamed(page, 'details-renamed.txt').click()
  await page.keyboard.press('F2')
  await expect(field).toBeFocused()
  await field.fill('taken.txt')
  await page.keyboard.press('Enter')
  await expect(alertIn(page)).toContainText('already exists here')
  await expect(field).toHaveValue('taken.txt')
  await page.getByLabel('Search files').click()
  await expect(field).toHaveCount(0)
  await expect(rowNamed(page, 'details-renamed.txt')).toBeVisible()
  expect(await a.find(box.id, 'details-renamed.txt')).toBeTruthy()
})

test('WM-FIL-044: the move and copy picker marks folders you cannot add to with a lock and refuses them as a destination', async ({
  page,
  browser,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'two browser contexts')
  const a = await api()
  const box = await sandbox(a, 'picker-own')
  await a.mkdir(box.id, 'Open')
  await a.put(box.id, 'f.txt', 'x')
  await openFiles(page, browserName, box.hash)
  await rowNamed(page, 'f.txt').click()
  await page.keyboard.press('m')
  const own = page.getByRole('dialog', { name: 'Move item to…' })
  await expect(own.getByRole('button', { name: /^Open/ })).toBeEnabled()
  await expect(own.getByRole('img', { name: 'You cannot add here' })).toHaveCount(0)
  await own.getByRole('button', { name: 'Cancel' }).click()

  const share = await sharedWithBob('picker-readonly', READ)
  try {
    await share.alice.mkdir(share.box.id, 'Inside')
    await share.alice.put(share.box.id, 'plan.txt', 'x')
    const bob = await bobPage(browser, browserName, share.hashForBob)
    await rowNamed(bob, 'plan.txt').click()
    await bob.keyboard.press('Shift+C')
    const dialog = bob.getByRole('dialog', { name: 'Copy item to…' })
    await expect(dialog.getByRole('button', { name: /^Inside/ })).toBeVisible()
    await expect(
      dialog.getByRole('button', { name: /^Inside/ }).getByRole('img', { name: 'You cannot add here' }),
    ).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Copy here' })).toBeDisabled()
    await expect(dialog.getByRole('button', { name: 'Copy here' })).toHaveAttribute(
      'title',
      'You cannot add items here',
    )
    await expect(dialog.getByRole('button', { name: 'New folder' })).toBeDisabled()
    await dialog.getByRole('button', { name: /^Inside/ }).click()
    await expect(dialog.getByRole('navigation', { name: 'Location' })).toContainText('Inside')
    await expect(dialog.getByRole('button', { name: 'Copy here' })).toBeDisabled()
    await bob.context().close()
  } finally {
    await share.done()
  }
})

test('WM-FIL-045: New folder inside the picker makes the folder in the place shown, refuses bad names with the reason, and the folder can be used', async ({
  page,
  browserName,
}) => {
  const a = await api()
  const box = await sandbox(a, 'picker-new')
  await a.mkdir(box.id, 'Existing')
  await a.put(box.id, 'f.txt', 'x')
  await openFiles(page, browserName, box.hash)
  await rowNamed(page, 'f.txt').click()
  await page.keyboard.press('m')
  const dialog = page.getByRole('dialog', { name: 'Move item to…' })
  await dialog.getByRole('button', { name: /^Existing/ }).click()
  await dialog.getByRole('button', { name: 'New folder' }).click()
  const field = dialog.getByLabel('New folder name')
  await expect(field).toBeFocused()
  await expect(field).toHaveValue('Untitled folder')
  for (const [name, message] of [
    ['', 'A name cannot be empty.'],
    ['a/b', 'A name cannot contain “/”.'],
  ] as const) {
    await field.fill(name)
    await dialog.getByRole('button', { name: 'Create' }).click()
    await expect(dialog.getByRole('alert')).toHaveText(message)
  }
  await field.fill('Fresh')
  await dialog.getByRole('button', { name: 'Create' }).click()
  await expect(dialog.getByRole('button', { name: /^Fresh/ })).toBeVisible()
  await expect(field).toHaveCount(0)
  const existing = (await a.find(box.id, 'Existing')) as string
  expect(await a.find(existing, 'Fresh')).toBeTruthy()
  // taken now
  await dialog.getByRole('button', { name: 'New folder' }).click()
  await field.fill('fresh')
  await dialog.getByRole('button', { name: 'Create' }).click()
  await expect(dialog.getByRole('alert')).toContainText('already exists here')
  await field.fill('Another')
  await dialog.getByRole('button', { name: 'Create' }).click()
  await expect(dialog.getByRole('button', { name: /^Another/ })).toBeVisible()
  await dialog.getByRole('button', { name: /^Fresh/ }).click()
  await expect(dialog.getByRole('navigation', { name: 'Location' })).toContainText('Fresh')
  await dialog.getByRole('button', { name: 'Move here' }).click()
  await expect(page.locator('.toast')).toContainText('Moved “f.txt” to “Fresh”')
  expect(await a.find((await a.find(existing, 'Fresh')) as string, 'f.txt')).toBeTruthy()
})
