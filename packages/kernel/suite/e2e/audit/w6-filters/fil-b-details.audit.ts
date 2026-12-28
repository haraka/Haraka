import { expect, test } from '@playwright/test'
import { Api, EDIT, openFiles, rowNamed, sandbox } from '../../webmail/files-support.ts'
import { freshUser, watch } from './fil-b-support.ts'

test.use({ serviceWorkers: 'block' })

const pane = (page: import('@playwright/test').Page) => page.locator('.files-details')

test('WM-FIL-060: the details pane (i, info button, Actions item) shows kind, size, place and dates, closes with Esc and is remembered', async ({
  page,
  browserName,
}) => {
  const user = await freshUser()
  const a = await Api.as(user)
  const box = await sandbox(a, 'details')
  const id = await a.put(box.id, 'report.pdf', Api.bytes(2048), 'application/pdf')
  await a.mkdir(box.id, 'Folder')
  const times = (
    await a.call<{ list: { created: string; modified: string }[] }>('FileNode/get', {
      ids: [id],
      properties: ['created', 'modified'],
    })
  ).list[0] as { created: string; modified: string }
  const found = watch(page)
  await openFiles(page, browserName, box.hash, user)
  await expect(pane(page)).toHaveClass(/hidden/)

  // the key
  await rowNamed(page, 'report.pdf').click()
  await page.keyboard.press('i')
  await expect(pane(page)).not.toHaveClass(/hidden/)
  await expect(pane(page).locator('h2')).toHaveText('report.pdf')
  await expect(pane(page)).toContainText('PDF document')
  const field = (name: string) => pane(page).locator('dt', { hasText: name }).locator('xpath=following-sibling::dd[1]')
  await expect(field('Size')).toHaveText('2.0 KB (2,048 bytes)')
  await expect(field('Where')).toHaveText(`My files › ${box.name}`)
  const year = String(new Date(times.created).getFullYear())
  await expect(field('Created')).toContainText(year)
  await expect(field('Modified')).toContainText(year)
  await expect(field('Created')).not.toHaveText('—')
  await expect(pane(page).getByRole('button', { name: 'Download' })).toBeVisible()

  // the info button and the Actions item show the same state
  const info = page.getByRole('button', { name: 'Hide the details' })
  // the label says the state: aria-pressed on top of it would be read twice
  await expect(info).not.toHaveAttribute('aria-pressed')
  await actionsMenuItemState(page, true)
  await info.click()
  await expect(pane(page)).toHaveClass(/hidden/)
  await expect(page.getByRole('button', { name: 'Show the details' })).not.toHaveAttribute('aria-pressed')
  await actionsMenuItemState(page, false)
  await page.getByRole('button', { name: 'Actions' }).click()
  await page.getByRole('menuitemcheckbox', { name: 'Details pane' }).click()
  await expect(pane(page)).not.toHaveClass(/hidden/)

  // a folder has no size
  await rowNamed(page, 'Folder').click()
  await expect(pane(page).locator('h2')).toHaveText('Folder')
  await expect(pane(page).locator('dt', { hasText: 'Size' })).toHaveCount(0)

  // remembered across a reload
  await page.reload()
  await expect(page.locator('.files-list[data-status=ready]')).toBeVisible()
  await expect(pane(page)).not.toHaveClass(/hidden/)
  await page.locator('.files-items').focus()
  await page.keyboard.press('Escape')
  await expect(pane(page)).toHaveClass(/hidden/)
  await page.reload()
  await expect(page.locator('.files-list[data-status=ready]')).toBeVisible()
  await expect(pane(page)).toHaveClass(/hidden/)
  expect(found.problems).toEqual([])
})

async function actionsMenuItemState(page: import('@playwright/test').Page, checked: boolean): Promise<void> {
  await page.getByRole('button', { name: 'Actions' }).click()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Details pane' })).toHaveAttribute(
    'aria-checked',
    String(checked),
  )
  await page.keyboard.press('Escape')
}

test('WM-FIL-061: details of several items, of nothing, of a shared folder, and the access level of a sharee', async ({
  page,
  browserName,
  browser,
}) => {
  const owner = await freshUser()
  const reader = await freshUser()
  const [o, r] = await Promise.all([Api.as(owner), Api.as(reader)])
  const box = await sandbox(o, 'variants')
  const shared = await o.mkdir(box.id, 'Handed out')
  await o.put(box.id, 'one.bin', Api.bytes(1024))
  await o.put(box.id, 'two.bin', Api.bytes(3072))
  await o.mkdir(shared, 'Inner')
  const found = watch(page)
  await openFiles(page, browserName, box.hash, owner)
  await page.keyboard.press('i')
  await expect(pane(page)).toContainText('Select an item to see its details.')

  await rowNamed(page, 'one.bin').click()
  await rowNamed(page, 'two.bin').click({ modifiers: ['ControlOrMeta'] })
  await expect(pane(page).locator('h2')).toHaveText('2 items')
  await expect(pane(page)).toContainText('4.0 KB in the files loaded')

  await rowNamed(page, 'Handed out').click()
  const sharedWith = pane(page).locator('dt', { hasText: 'Shared with' }).locator('xpath=following-sibling::dd[1]')
  await expect(sharedWith).toHaveText('Only you')
  await o.share(shared, await o.principalId(reader.username), EDIT)
  await page.reload()
  await expect(page.locator('.files-list[data-status=ready]')).toBeVisible()
  await rowNamed(page, 'Handed out').click()
  await expect(sharedWith).toHaveText('1 person')
  expect(found.problems).toEqual([])

  // the sharee sees the access level of a folder inside
  await r.subscribe(o.accountId, shared)
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const bobPage = await context.newPage()
  try {
    const seen = watch(bobPage)
    await openFiles(bobPage, browserName, `#/account/${o.accountId}/files/folder/${shared}`, reader)
    await bobPage.keyboard.press('i')
    await rowNamed(bobPage, 'Inner').click()
    const access = pane(bobPage).locator('dt', { hasText: 'Access' }).locator('xpath=following-sibling::dd[1]')
    await expect(access).toHaveText('Can edit')
    await expect(pane(bobPage).locator('dt', { hasText: 'Shared with' })).toHaveCount(0)
    expect(seen.problems).toEqual([])
  } finally {
    await context.close()
  }
})
