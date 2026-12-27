import { expect, type Page, test } from '@playwright/test'
import { Api, openFiles, rowNamed, rowsOf, sandbox } from '../../webmail/files-support.ts'
import { dragRow, freshUser, reopen, toast, watch } from './fil-b-support.ts'

test.use({ serviceWorkers: 'block' })
test.skip(({ browserName }) => browserName !== 'chromium', 'drag events are synthesised in Chromium only')

const names = async (a: Api, parent: string | null) => (await a.children(parent)).map((n) => n.name).sort()

/** The page stops hearing pushes, so a change made behind its back is not in its list. */
async function deafen(page: Page): Promise<void> {
  const cycle = () =>
    page.evaluate(() => {
      dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
      dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    })
  await page.route('**/jmap/eventsource*', (route) => route.abort())
  const refused = page.waitForEvent('requestfailed', (r) => r.url().includes('/jmap/eventsource'))
  await cycle()
  await refused
}

test('WM-FIL-046: drag onto a folder row, a breadcrumb, My files and Trash moves the items; the target shows .drop', async ({
  page,
  browserName,
}) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'drag')
  const dest = await a.mkdir(box.id, 'Dest')
  const deep = await a.mkdir(box.id, 'Deep')
  await a.put(box.id, 'to-row.txt', 'x')
  await a.put(deep, 'to-crumb.txt', 'x')
  await a.put(deep, 'to-root.txt', 'x')
  await a.put(deep, 'to-trash.txt', 'x')
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)

  const target = rowNamed(page, 'Dest')
  await dragRow(page, 'to-row.txt', target, { drop: false })
  await expect(target).toHaveClass(/\bdrop\b/)
  await target.dispatchEvent('dragleave')
  await expect(target).not.toHaveClass(/\bdrop\b/)
  await dragRow(page, 'to-row.txt', target)
  await expect(rowNamed(page, 'to-row.txt')).toHaveCount(0)
  await expect(toast(page)).toContainText('Moved “to-row.txt” to “Dest”')
  expect(await names(a, dest)).toEqual(['to-row.txt'])

  // a navigation made while the answer to the move is still on its way can show the old breadcrumb (BUG B06)
  await reopen(page, `#/files/folder/${deep}`)
  await expect(rowNamed(page, 'to-crumb.txt')).toBeVisible()

  await test.step('onto a breadcrumb', async () => {
    await dragRow(
      page,
      'to-crumb.txt',
      page.locator('.files-crumbs .files-crumb', { has: page.getByRole('button', { name: box.name }) }),
    )
    await expect(rowNamed(page, 'to-crumb.txt')).toHaveCount(0)
    await expect(toast(page)).toContainText(`Moved “to-crumb.txt” to “${box.name}”`)
    expect(await names(a, box.id)).toContain('to-crumb.txt')
  })

  await test.step('onto My files in the sidebar', async () => {
    const mine = page.locator('.files-sidebar li[data-place=mine]')
    await dragRow(page, 'to-root.txt', mine, { drop: false })
    await expect(mine).toHaveClass(/\bdrop\b/)
    await dragRow(page, 'to-root.txt', mine)
    await expect(rowNamed(page, 'to-root.txt')).toHaveCount(0)
    await expect(mine).not.toHaveClass(/\bdrop\b/)
    expect(await names(a, null)).toContain('to-root.txt')
  })

  await test.step('onto Trash in the sidebar deletes', async () => {
    const trash = page.locator('.files-sidebar li[data-place=trash]')
    await dragRow(page, 'to-trash.txt', trash, { drop: false })
    await expect(trash).toHaveClass(/\bdrop\b/)
    await trash.dispatchEvent('dragleave')
    await expect(trash).not.toHaveClass(/\bdrop\b/)
    await dragRow(page, 'to-trash.txt', trash)
    await expect(rowNamed(page, 'to-trash.txt')).toHaveCount(0)
    await expect(toast(page)).toContainText('Deleted “to-trash.txt”')
    const trashId = (await a.children(null)).find((n) => n.name === 'Trash')?.id as string
    expect(await names(a, trashId)).toContain('to-trash.txt')
  })
  expect(found.problems).toEqual([])
})

test('WM-FIL-047: Alt-drag copies instead of moving', async ({ page, browserName }) => {
  const user = await freshUser()
  const mine = await Api.as(user)
  const box = await sandbox(mine, 'altdrag')
  const dest = await mine.mkdir(box.id, 'Dest')
  await mine.put(box.id, 'orig.txt', 'content')
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)
  await dragRow(page, 'orig.txt', rowNamed(page, 'Dest'), { alt: true })
  await expect(toast(page)).toContainText('Copied “orig.txt” to “Dest”')
  await expect(rowNamed(page, 'orig.txt')).toBeVisible()
  expect(await names(mine, dest)).toEqual(['orig.txt'])
  expect(await names(mine, box.id)).toEqual(['Dest', 'orig.txt'])
  expect(found.problems).toEqual([])
})

test('WM-FIL-048: a name taken in the target asks: Keep both, Replace, Skip, and do for all', async ({
  page,
  browserName,
}) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'moveclash')
  const dest = await a.mkdir(box.id, 'Dest')
  const ids: Record<string, string> = {}
  for (const n of ['a', 'b', 'c', 'd']) {
    await a.put(dest, `${n}.txt`, `old ${n}`)
    ids[n] = await a.put(box.id, `${n}.txt`, `new ${n}`)
  }
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)
  await rowNamed(page, 'a.txt').click()
  await rowNamed(page, 'd.txt').click({ modifiers: ['Shift'] })
  await page.keyboard.press('m')
  const picker = page.getByRole('dialog', { name: 'Move 4 items to…' })
  await picker.getByRole('button', { name: /^Dest/ }).click()
  await picker.getByRole('button', { name: 'Move here' }).click()

  const first = page.getByRole('dialog', { name: 'A file named “a.txt” already exists' })
  await expect(first).toBeVisible()
  await expect(first).toContainText('Existing:')
  await expect(first).toContainText('New:')
  await expect(first.getByLabel('Do this for the next 3 conflicts')).toBeVisible()
  await first.getByLabel('Keep both').check()
  await first.getByRole('button', { name: 'Continue' }).click()

  const second = page.getByRole('dialog', { name: 'A file named “b.txt” already exists' })
  await expect(second).toBeVisible()
  await second.getByLabel('Replace').check()
  await expect(second).toContainText('The old item goes to the Trash.')
  await second.getByRole('button', { name: 'Continue' }).click()

  const third = page.getByRole('dialog', { name: 'A file named “c.txt” already exists' })
  await expect(third).toBeVisible()
  await expect(third.getByLabel('Do this for the next 1 conflict')).toBeVisible()
  await third.getByLabel('Skip').check()
  await third.getByLabel('Do this for the next 1 conflict').check()
  await third.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await expect(rowsOf(page).locator('.files-name')).toHaveText(['Dest', 'c.txt', 'd.txt'])
  expect(await names(a, dest)).toEqual(['a (2).txt', 'a.txt', 'b.txt', 'c.txt', 'd.txt'])
  const inDest = await a.children(dest)
  expect(inDest.find((n) => n.name === 'a (2).txt')?.id).toBe(ids.a)
  expect(inDest.find((n) => n.name === 'b.txt')?.id).toBe(ids.b)
  expect(inDest.find((n) => n.name === 'c.txt')?.id).not.toBe(ids.c)
  const trashId = (await a.children(null)).find((n) => n.name === 'Trash')?.id as string
  expect(await names(a, trashId)).toContain('b.txt')
  expect(found.problems).toEqual([])
})

test('WM-FIL-049: Copy to… (Shift+C) and Make a copy say what they did', async ({ page, browserName }) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'copy')
  const dest = await a.mkdir(box.id, 'Dest')
  await a.put(box.id, 'orig.txt', 'content')
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)
  await rowNamed(page, 'orig.txt').click()
  await page.keyboard.press('Shift+C')
  const dialog = page.getByRole('dialog', { name: 'Copy item to…' })
  await dialog.getByRole('button', { name: /^Dest/ }).click()
  await dialog.getByRole('button', { name: 'Copy here' }).click()
  await expect(toast(page)).toHaveText(/^Copied “orig\.txt” to “Dest”/)
  expect(await names(a, dest)).toEqual(['orig.txt'])
  await rowNamed(page, 'orig.txt').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Make a copy' }).click()
  await expect(rowNamed(page, 'orig (2).txt')).toBeVisible()
  await expect(toast(page)).toHaveText(/^Copied “orig\.txt”/)
  expect(await names(a, box.id)).toEqual(['Dest', 'orig (2).txt', 'orig.txt'])
  expect(found.problems).toEqual([])
})

test('WM-FIL-050: a refusal on some items says how many went and why', async ({ page, browserName }) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'partial')
  const dest = await a.mkdir(box.id, 'Dest')
  const seed = async (prefix: string) => {
    const ids = [await a.put(box.id, `${prefix}1.txt`, 'x'), await a.put(box.id, `${prefix}2.txt`, 'x')]
    ids.push(await a.put(box.id, `${prefix}3.txt`, 'x'))
    return ids
  }
  const move = await seed('m')
  const del = await seed('d')
  const copy = await seed('c')
  // the blocked push stream is this test's own doing
  const found = watch(page, [/eventsource/, /ERR_FAILED/])
  await openFiles(page, browserName, box.hash, user)
  await deafen(page)
  // the second item of a set is deleted behind the page's back just before its action: the server refuses it.
  // (each action refreshes the list, which would show an earlier deletion)
  const gone = (id: string | undefined) => a.call('FileNode/set', { destroy: [id as string] })

  const selectSet = async (prefix: string) => {
    await rowNamed(page, `${prefix}1.txt`).click()
    await rowNamed(page, `${prefix}3.txt`).click({ modifiers: ['Shift'] })
    await expect(page.locator('.sel-count')).toHaveText('3 selected')
  }

  await gone(move[1])
  await selectSet('m')
  await page.keyboard.press('m')
  const mover = page.getByRole('dialog', { name: 'Move 3 items to…' })
  await mover.getByRole('button', { name: /^Dest/ }).click()
  await mover.getByRole('button', { name: 'Move here' }).click()
  await expect(toast(page)).toHaveText(/^Moved 2 of 3 to “Dest”\. 1 not moved: “m2\.txt” no longer exists\./)
  expect(await names(a, dest)).toEqual(['m1.txt', 'm3.txt'])

  await gone(del[1])
  await selectSet('d')
  await page.keyboard.press('#')
  await expect(toast(page)).toHaveText(/^Deleted 2 of 3\. 1 not deleted: “d2\.txt” no longer exists\./)

  await gone(copy[1])
  await selectSet('c')
  await page.keyboard.press('Shift+C')
  const copier = page.getByRole('dialog', { name: 'Copy 3 items to…' })
  await copier.getByRole('button', { name: /^Dest/ }).click()
  await copier.getByRole('button', { name: 'Copy here' }).click()
  await expect(toast(page)).toHaveText(/^Copied 2 of 3\. 1 not copied: “c2\.txt” no longer exists\./)

  // Trash: restore and delete forever, each with one item gone behind the page's back
  const trashId = (await a.children(null)).find((n) => n.name === 'Trash')?.id as string
  const ghosts = [
    await a.put(trashId, 'r1.txt', 'x'),
    await a.put(trashId, 'r2.txt', 'x'),
    await a.put(trashId, 'r3.txt', 'x'),
  ]
  const doomed = [
    await a.put(trashId, 'x1.txt', 'x'),
    await a.put(trashId, 'x2.txt', 'x'),
    await a.put(trashId, 'x3.txt', 'x'),
  ]
  await page.unroute('**/jmap/eventsource*')
  await page.getByRole('navigation', { name: 'Files' }).getByRole('button', { name: 'Trash' }).click()
  await expect(rowNamed(page, 'r1.txt')).toBeVisible()
  await deafen(page)
  await gone(ghosts[1])
  await rowNamed(page, 'r1.txt').click()
  await rowNamed(page, 'r3.txt').click({ modifiers: ['ControlOrMeta'] })
  await rowNamed(page, 'r2.txt').click({ modifiers: ['ControlOrMeta'] })
  await page.keyboard.press('Shift+R')
  await expect(toast(page)).toHaveText(/^Restored 2 of 3 to My files\. 1 not restored: /)

  await gone(doomed[1])
  await rowNamed(page, 'x1.txt').click()
  await rowNamed(page, 'x3.txt').click({ modifiers: ['ControlOrMeta'] })
  await rowNamed(page, 'x2.txt').click({ modifiers: ['ControlOrMeta'] })
  await page.keyboard.press('#')
  await page.getByRole('dialog', { name: 'Delete 3 items?' }).getByRole('button', { name: 'Delete' }).click()
  await expect(toast(page)).toHaveText(/^Deleted 2 of 3\. 1 not deleted: “x2\.txt” no longer exists\./)
  expect(await names(a, trashId)).not.toContain('x1.txt')
  expect(await names(a, trashId)).not.toContain('x3.txt')
  expect(found.problems).toEqual([])
})
