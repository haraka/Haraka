import type { Page } from '@playwright/test'
import { test } from '../w5-contacts/shr-support.ts'
import { expect, Jmap, newUser, unique } from '../w5-contacts/support.ts'

const rowNamed = (page: Page, name: string) => page.locator(`.files-row[aria-label^="${name},"]`)

async function ownedFolder(j: Jmap, name: string): Promise<{ id: string; account: string; trash: string }> {
  const account = j.accounts['urn:ietf:params:jmap:filenode'] as string
  const id = (
    await j.set('FileNode/set', { accountId: account, create: { d: { '@type': 'Directory', parentId: null, name } } })
  ).d as string
  const trash = (await j.call('FileNode/query', { accountId: account, filter: { role: 'trash' } })).ids[0] as string
  return { id, account, trash }
}

test('g2-webui-f6: a trashed folder offers no Share: row icon, menu, s key, details', async ({ page, signIn }) => {
  const owner = await newUser('f6trash')
  const j = await Jmap.as(owner)
  const name = unique('Gone ')
  const folder = await ownedFolder(j, name)
  const dialog = page.getByRole('dialog', { name: `Share folder “${name}”` })

  await signIn(owner, '#/files')
  await expect(page.locator('.files-list[data-status=ready]')).toBeVisible()
  await rowNamed(page, name).hover()
  await expect(rowNamed(page, name).getByRole('button', { name: 'Share' })).toBeVisible()

  await j.call('FileNode/set', { accountId: folder.account, update: { [folder.id]: { parentId: folder.trash } } })
  await page.goto('/webmail/#/files/trash')
  const row = rowNamed(page, name)
  await expect(row).toBeVisible()
  await row.hover()
  await expect(row.getByRole('button', { name: 'Share' })).toHaveCount(0)
  await row.click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: 'Delete forever' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: /^Share/ })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await row.click()
  await page.keyboard.press('s')
  await expect(dialog).toHaveCount(0)
  await page.getByRole('button', { name: 'Show the details' }).click()
  await expect(page.locator('.files-detail')).toContainText(name)
  await expect(page.locator('.files-detail').getByRole('button', { name: 'Share…' })).toHaveCount(0)
})

test('g2-webui-f5: the Share dialog says "Only you." for a folder nobody has access to and says so when the list is hidden', async ({
  page,
  signIn,
}) => {
  const owner = await newUser('f5hidden')
  const j = await Jmap.as(owner)
  const name = unique('Quiet ')
  await ownedFolder(j, name)
  const dialog = page.getByRole('dialog', { name: `Share folder “${name}”` })
  const open = async () => {
    await page.reload()
    const row = rowNamed(page, name)
    await row.hover()
    await row.getByRole('button', { name: 'Share' }).click()
  }

  await signIn(owner, '#/files')
  await expect(page.locator('.files-list[data-status=ready]')).toBeVisible()
  await open()
  await expect(dialog.getByText('Only you.')).toBeVisible()

  // what the server answers to a person who may not read the list (R16a of test/jmap/files/rights.test.ts)
  await page.route('**/jmap/api', async (route) => {
    const body = route.request().postData() ?? ''
    if (!body.includes('"properties":["shareWith"]')) return route.fallback()
    const res = await route.fetch()
    const text = (await res.text()).replaceAll('"shareWith":{}', '"shareWith":null')
    return route.fulfill({ response: res, body: text })
  })
  await open()
  await expect(dialog.getByText('You cannot see who has access.')).toBeVisible()
  await expect(dialog.getByText('Only you.')).toHaveCount(0)
})
