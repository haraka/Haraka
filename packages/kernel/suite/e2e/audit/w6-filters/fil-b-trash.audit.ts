import { expect, test } from '@playwright/test'
import { ALICE, Api, BOB, EDIT, openFiles, rowNamed, sandbox } from '../../webmail/files-support.ts'
import { evidence, freshUser, knownBug, toast, watch } from './fil-b-support.ts'

test.use({ serviceWorkers: 'block' })

const names = async (a: Api, parent: string | null) => (await a.children(parent)).map((n) => n.name).sort()
const countIn = async (a: Api, parent: string): Promise<number> =>
  (await a.call<{ total: number }>('FileNode/query', { filter: { parentId: parent }, calculateTotal: true, limit: 1 }))
    .total
const trashOf = async (a: Api) => (await a.children(null)).find((n) => n.name === 'Trash')?.id as string
const side = (page: import('@playwright/test').Page) => page.getByRole('navigation', { name: 'Files' })
const actions = (page: import('@playwright/test').Page) => page.getByRole('button', { name: 'Actions' })

test('WM-FIL-051: delete moves to Trash with an Undo toast: # key, Delete key, row button, selection bar, menu, details', async ({
  page,
  browserName,
}) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'delete')
  const files = ['k1.txt', 'k2.txt', 'k3.txt', 'k4.txt', 'k5.txt', 'k6.txt']
  for (const n of files) await a.put(box.id, n, n)
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)
  const deleted = async (name: string) => {
    await expect(rowNamed(page, name)).toHaveCount(0)
    await expect(toast(page)).toContainText(`Deleted “${name}”`)
    await expect(toast(page).getByRole('button', { name: 'Undo' })).toBeVisible()
    expect(await names(a, await trashOf(a))).toContain(name)
    expect(await names(a, box.id)).not.toContain(name)
  }

  await rowNamed(page, 'k1.txt').click()
  await page.keyboard.press('#')
  await deleted('k1.txt')
  await toast(page).getByRole('button', { name: 'Undo' }).click()
  await expect(rowNamed(page, 'k1.txt')).toBeVisible()
  expect(await names(a, box.id)).toContain('k1.txt')

  await rowNamed(page, 'k1.txt').click()
  await page.keyboard.press('Delete')
  await deleted('k1.txt')

  await rowNamed(page, 'k2.txt').hover()
  await rowNamed(page, 'k2.txt').getByRole('button', { name: 'Delete' }).click()
  await deleted('k2.txt')

  await rowNamed(page, 'k3.txt').click()
  await page.getByRole('toolbar', { name: 'Selection' }).getByRole('button', { name: 'Delete' }).click()
  await deleted('k3.txt')

  await rowNamed(page, 'k4.txt').click({ button: 'right' })
  await page.getByRole('menuitem', { name: /^Delete/ }).click()
  await deleted('k4.txt')

  await rowNamed(page, 'k5.txt').click()
  await page.keyboard.press('i')
  await page.locator('.files-details').getByRole('button', { name: 'Delete' }).click()
  await deleted('k5.txt')
  expect(found.problems).toEqual([])
})

test('WM-FIL-052: Undo from the toast, z and the Actions menu (delete, move, rename); the menu entry is enabled only when something can be undone', async ({
  page,
  browserName,
}) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'undo')
  const dest = await a.mkdir(box.id, 'Dest')
  await a.put(box.id, 'u1.txt', 'x')
  await a.put(box.id, 'u2.txt', 'x')
  await a.put(box.id, 'u3.txt', 'x')
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)
  const undoItem = async () => {
    await actions(page).click()
    return page.getByRole('menuitem', { name: /^Undo/ })
  }

  let item = await undoItem()
  await expect(item).toBeDisabled()
  await page.keyboard.press('Escape')

  await rowNamed(page, 'u1.txt').click()
  await page.keyboard.press('#')
  await expect(rowNamed(page, 'u1.txt')).toHaveCount(0)
  item = await undoItem()
  await expect(item).toBeEnabled()
  await item.click()
  await expect(rowNamed(page, 'u1.txt')).toBeVisible()
  // an undone change can itself be undone (the toast of "Moved back" offers Undo): the entry stays enabled
  item = await undoItem()
  await expect(item).toBeEnabled()
  await page.keyboard.press('Escape')

  await rowNamed(page, 'u2.txt').click()
  await page.keyboard.press('m')
  const picker = page.getByRole('dialog', { name: 'Move item to…' })
  await picker.getByRole('button', { name: /^Dest/ }).click()
  await picker.getByRole('button', { name: 'Move here' }).click()
  await expect(rowNamed(page, 'u2.txt')).toHaveCount(0)
  item = await undoItem()
  await expect(item).toBeEnabled()
  await item.click()
  await expect(rowNamed(page, 'u2.txt')).toBeVisible()
  expect(await names(a, dest)).toEqual([])

  await rowNamed(page, 'u3.txt').click()
  await page.keyboard.press('F2')
  await page.getByLabel('Name', { exact: true }).fill('renamed.txt')
  await page.keyboard.press('Enter')
  await expect(rowNamed(page, 'renamed.txt')).toBeVisible()
  await page.locator('.files-items').focus()
  await page.keyboard.press('z')
  await expect(rowNamed(page, 'u3.txt')).toBeVisible()
  await expect(rowNamed(page, 'renamed.txt')).toHaveCount(0)
  expect(await names(a, box.id)).toEqual(['Dest', 'u1.txt', 'u2.txt', 'u3.txt'])
  expect(found.problems).toEqual([])
})

test('WM-FIL-054: Trash has a sidebar entry, g t and a crumb; rows offer Delete forever; Up leads to My files; a shared account has no Trash', async ({
  page,
  browserName,
}) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'trashplace')
  const trash = await trashOf(a)
  await a.call('FileNode/set', { update: { [await a.put(box.id, 'bin.txt', 'x')]: { parentId: trash } } })
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)
  await side(page).getByRole('button', { name: 'Trash' }).click()
  await expect(page.locator('.files-crumbs [aria-current=page]')).toHaveText('Trash')
  await expect(rowNamed(page, 'bin.txt')).toBeVisible()
  await expect(side(page).getByRole('button', { name: 'Trash' })).toHaveAttribute('aria-current', 'page')
  await rowNamed(page, 'bin.txt').hover()
  await expect(rowNamed(page, 'bin.txt').getByRole('button', { name: 'Delete forever' })).toBeVisible()
  await expect(rowNamed(page, 'bin.txt').getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0)
  await rowNamed(page, 'bin.txt').click()
  await expect(
    page.getByRole('toolbar', { name: 'Selection' }).getByRole('button', { name: 'Delete forever' }),
  ).toBeVisible()
  await expect(page.getByRole('toolbar', { name: 'Selection' }).getByRole('button', { name: 'Restore' })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Up one folder' }).click()
  await expect(page.locator('.files-crumbs [aria-current=page]')).toHaveText('My files')

  await page.locator('.files-items').focus()
  await page.keyboard.press('g')
  await page.keyboard.press('t')
  await expect(page.locator('.files-crumbs [aria-current=page]')).toHaveText('Trash')
  expect(found.problems).toEqual([])
})

test('WM-FIL-054: a shared account shows no Trash entry', async ({ page, browserName }) => {
  const [alice, bob] = await Promise.all([Api.as(ALICE), Api.as(BOB)])
  const box = await sandbox(alice, 'sharedtrash')
  await alice.put(box.id, 'plan.txt', 'x')
  await alice.share(box.id, await alice.principalId('bob'), EDIT)
  await bob.subscribe(alice.accountId, box.id)
  const found = watch(page)
  await openFiles(page, browserName, `#/account/${alice.accountId}/files/folder/${box.id}`, BOB)
  await expect(rowNamed(page, 'plan.txt')).toBeVisible()
  await expect(side(page).getByRole('button', { name: 'Shared with me' })).toBeVisible()
  await expect(page.locator('.files-sidebar li[data-place=trash]')).toHaveCount(0)
  expect(found.problems).toEqual([])
})

test('WM-FIL-055: Restore (bar, menu, Shift+R) goes to the original folder, else to the top level and says so', async ({
  page,
  browserName,
}) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'restore')
  const kept = await a.mkdir(box.id, 'Kept')
  const doomed = await a.mkdir(box.id, 'Doomed')
  const trash = await trashOf(a)
  const toTrash = (id: string) => a.call('FileNode/set', { update: { [id]: { parentId: trash } } })
  const ids: Record<string, string> = {}
  for (const n of ['bar.txt', 'menu.txt', 'key.txt']) ids[n] = await a.put(kept, n, n)
  ids['orphan.txt'] = await a.put(doomed, 'orphan.txt', 'x')
  for (const id of Object.values(ids)) await toTrash(id)
  // the folder it came from is deleted for good
  await a.call('FileNode/set', { destroy: [doomed] })
  const found = watch(page)
  await openFiles(page, browserName, '#/files/trash', user)
  await expect(rowNamed(page, 'bar.txt')).toBeVisible()

  await rowNamed(page, 'bar.txt').click()
  await page.getByRole('toolbar', { name: 'Selection' }).getByRole('button', { name: 'Restore' }).click()
  await expect(toast(page)).toContainText('Restored “bar.txt”')
  await expect(toast(page)).not.toContainText('My files')
  await expect(rowNamed(page, 'bar.txt')).toHaveCount(0)
  expect(await a.find(kept, 'bar.txt')).toBe(ids['bar.txt'])

  await rowNamed(page, 'menu.txt').click({ button: 'right' })
  await page.getByRole('menuitem', { name: /^Restore/ }).click()
  await expect(rowNamed(page, 'menu.txt')).toHaveCount(0)
  expect(await a.find(kept, 'menu.txt')).toBe(ids['menu.txt'])

  await rowNamed(page, 'key.txt').click()
  await page.keyboard.press('Shift+R')
  await expect(rowNamed(page, 'key.txt')).toHaveCount(0)
  expect(await a.find(kept, 'key.txt')).toBe(ids['key.txt'])

  await rowNamed(page, 'orphan.txt').click()
  await page.keyboard.press('Shift+R')
  await expect(toast(page)).toContainText('Restored “orphan.txt” to My files')
  await expect(rowNamed(page, 'orphan.txt')).toHaveCount(0)
  expect(await a.find(null, 'orphan.txt')).toBe(ids['orphan.txt'])
  expect(found.problems).toEqual([])
})

test('WM-FIL-056: Delete forever asks first (row, menu, # in Trash); Empty Trash asks, then shows progress for a large Trash', async ({
  page,
  browserName,
}) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const trash = await trashOf(a)
  for (const n of ['row.txt', 'menu.txt', 'key.txt', 'cancel.txt']) await a.put(trash, n, n)
  const found = watch(page)
  await openFiles(page, browserName, '#/files/trash', user)
  const ask = (name: string) => page.getByRole('dialog', { name: `Delete “${name}”?` })

  await rowNamed(page, 'cancel.txt').hover()
  await rowNamed(page, 'cancel.txt').getByRole('button', { name: 'Delete forever' }).click()
  await expect(ask('cancel.txt')).toContainText('It cannot be restored.')
  await ask('cancel.txt').getByRole('button', { name: 'Cancel' }).click()
  await expect(rowNamed(page, 'cancel.txt')).toBeVisible()
  expect(await names(a, trash)).toContain('cancel.txt')

  await rowNamed(page, 'row.txt').hover()
  await rowNamed(page, 'row.txt').getByRole('button', { name: 'Delete forever' }).click()
  await ask('row.txt').getByRole('button', { name: 'Delete' }).click()
  await expect(toast(page)).toContainText('Deleted “row.txt” for good')
  await expect(rowNamed(page, 'row.txt')).toHaveCount(0)

  await rowNamed(page, 'menu.txt').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Delete forever' }).click()
  await ask('menu.txt').getByRole('button', { name: 'Delete' }).click()
  await expect(rowNamed(page, 'menu.txt')).toHaveCount(0)

  await rowNamed(page, 'key.txt').click()
  await page.keyboard.press('#')
  await ask('key.txt').getByRole('button', { name: 'Delete' }).click()
  await expect(rowNamed(page, 'key.txt')).toHaveCount(0)
  expect(await names(a, trash)).toEqual(['cancel.txt'])

  // Empty Trash: Cancel keeps, confirm empties; a Trash larger than one request shows how far it is
  const max = await page.evaluate(async () => {
    const session = (await (await fetch('/.well-known/jmap')).json()) as {
      capabilities: Record<string, { maxObjectsInSet?: number }>
    }
    return session.capabilities['urn:ietf:params:jmap:core']?.maxObjectsInSet ?? 500
  })
  const blob = await a.upload('x')
  const total = max + 5
  for (let from = 0; from < total; from += 100) {
    const create: Record<string, unknown> = {}
    for (let i = from; i < Math.min(total, from + 100); i++)
      create[`n${i}`] = {
        '@type': 'File',
        parentId: trash,
        name: `bulk-${String(i).padStart(5, '0')}.txt`,
        blobId: blob,
      }
    await a.call('FileNode/set', { create })
  }
  await page.reload()
  await expect(page.locator('.files-list[data-status=ready]')).toBeVisible()
  await actions(page).click()
  await page.getByRole('menuitem', { name: 'Empty Trash' }).click()
  const dialog = page.getByRole('dialog', { name: 'Empty the Trash?' })
  await expect(dialog).toContainText(`Delete the ${total + 1} items in the Trash for good? It cannot be restored.`)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(await countIn(a, trash)).toBe(total + 1)

  let queries = 0
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  // the second page of the Trash waits, so the progress toast of the first can be read
  await page.route('**/jmap/api', async (route) => {
    const body = route.request().postData() ?? ''
    if (body.includes('FileNode/query') && body.includes('calculateTotal') && ++queries === 2) await held
    await route.fallback()
  })
  await actions(page).click()
  await page.getByRole('menuitem', { name: 'Empty Trash' }).click()
  await page.getByRole('dialog', { name: 'Empty the Trash?' }).getByRole('button', { name: 'Empty the Trash' }).click()
  await expect(toast(page)).toContainText(`Deleting… ${max} of ${total + 1}`)
  release()
  await expect(toast(page)).toContainText('Trash emptied')
  await expect(page.getByText('Trash is empty')).toBeVisible()
  await page.unroute('**/jmap/api')
  expect(await countIn(a, trash)).toBe(0)
  expect(found.problems).toEqual([])
})

test('WM-FIL-054: opening the Trash right after a delete shows the Trash, whenever the server answers', async ({
  page,
  browserName,
}) => {
  knownBug('B06', 'the list changes of an earlier delete put the old folder back in the breadcrumb of the Trash')
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'trashrace')
  await a.put(box.id, 'bin.txt', 'x')
  await openFiles(page, browserName, box.hash, user)
  // the push of the delete asks what changed; the answer is slow, as on a slow connection
  const isChanges = (body: string | null) => (body ?? '').includes('FileNode/changes')
  await page.route('**/jmap/api', async (route) => {
    if (isChanges(route.request().postData())) await new Promise((resolve) => setTimeout(resolve, 1000))
    await route.fallback()
  })
  const answered = page.waitForResponse((r) => r.url().includes('/jmap/api') && isChanges(r.request().postData()))
  await rowNamed(page, 'bin.txt').click()
  await page.keyboard.press('#')
  await expect(rowNamed(page, 'bin.txt')).toHaveCount(0)
  await side(page).getByRole('button', { name: 'Trash' }).click()
  await expect(page.locator('.files-crumbs [aria-current=page]')).toHaveText('Trash')
  await answered
  await page.unroute('**/jmap/api')
  await evidence(page, 'w6-filters-B06')
  await expect(page.locator('.files-crumbs [aria-current=page]')).toHaveText('Trash', { timeout: 2000 })
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).not.toContainText(box.name)
})
