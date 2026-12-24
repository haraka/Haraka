import { type Browser, expect, type Page, test } from '@playwright/test'
import { Api, ALICE, BOB, EDIT, MANAGE, openFiles, READ, rowNamed, rowsOf, sandbox } from '../files-support.ts'

test.use({ serviceWorkers: 'block' })

const opened: Page[] = []

/** A second signed-in browser: bob next to alice. */
async function as(browser: Browser, browserName: string, who: typeof BOB, hash: string): Promise<Page> {
  const page = await (await browser.newContext({ serviceWorkers: 'block' })).newPage()
  opened.push(page)
  await openFiles(page, browserName, hash, who)
  return page
}

// a page left open keeps following pushes and uses the user's concurrent requests (4) in the tests that come after
test.afterEach(async () => {
  for (const page of opened.splice(0)) await page.context().close()
})

interface World {
  alice: Api
  bob: Api
  bobId: string
}

async function world(): Promise<World> {
  const [alice, bob] = await Promise.all([Api.as(ALICE), Api.as(BOB)])
  return { alice, bob, bobId: await alice.principalId('bob') }
}

/** alice's folder with a file in it, shared with bob at `rights`, in bob's lists. */
async function shared(w: World, label: string, rights: Record<string, boolean>) {
  const box = await sandbox(w.alice, label)
  await w.alice.put(box.id, 'plan.txt', 'the plan', 'text/plain')
  await w.alice.share(box.id, w.bobId, rights)
  await w.bob.subscribe(w.alice.accountId, box.id)
  return { ...box, hashForBob: `#/account/${w.alice.accountId}/files/folder/${box.id}` }
}

test.describe.configure({ mode: 'serial' })

test('alice shares a folder; bob is told, shows it, and opens it under Shared with me', async ({
  page,
  browser,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'two browser contexts')
  const w = await world()
  const box = await sandbox(w.alice, 'share ui')
  await w.alice.put(box.id, 'plan.txt', 'x')
  await openFiles(page, browserName, '#/files')
  await rowNamed(page, box.name).hover()
  await rowNamed(page, box.name).getByRole('button', { name: 'Share' }).click()
  const dialog = page.getByRole('dialog', { name: `Share folder “${box.name}”` })
  await expect(dialog).toContainText('Everything inside this folder gets the same access.')
  await expect(dialog.getByText('Only you.')).toBeVisible()
  await dialog.getByLabel('Access level').selectOption({ label: 'Can edit' })
  await dialog.getByLabel('Find people or groups').fill('bob')
  await dialog.getByRole('button', { name: BOB.username }).click()
  await expect(dialog.getByLabel(`Access for ${BOB.username}`)).toHaveValue('write')
  await dialog.getByLabel(`Access for ${BOB.username}`).selectOption({ label: 'Can view' })
  await expect(dialog.getByLabel(`Access for ${BOB.username}`)).toHaveValue('read')
  await dialog.getByRole('button', { name: 'Done' }).click()

  const bob = await as(browser, browserName, BOB, '#/files')
  await bob.getByRole('button', { name: /^Sharing notifications/ }).click()
  const notes = bob.getByRole('dialog', { name: 'Shared with you' })
  // alice first gave Can edit and then lowered it: bob is told of both
  await expect(notes).toContainText(`shared the folder ${box.name} with you (Can edit)`)
  await expect(notes).toContainText(`changed your access to the folder ${box.name} (Can view)`)
  await notes.locator('li').filter({ hasText: 'changed your access' }).getByRole('button', { name: 'Show it' }).click()
  await expect(bob.getByRole('navigation', { name: 'Breadcrumb' })).toContainText(box.name)
  await expect(rowNamed(bob, 'plan.txt')).toBeVisible()
  await bob.getByRole('navigation', { name: 'Files' }).getByRole('button', { name: 'Shared with me' }).click()
  await expect(bob.getByRole('heading', { name: 'Shared with me' })).toBeVisible()
  await expect(bob.locator('.files-shared-overview .folder-link', { hasText: box.name })).toBeVisible()
})

test('Can view: bob cannot upload, rename, move or delete, and the menu says nothing about them', async ({
  browser,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'two browser contexts')
  const w = await world()
  const box = await shared(w, 'read only', READ)
  const bob = await as(browser, browserName, BOB, box.hashForBob)
  await expect(rowNamed(bob, 'plan.txt')).toBeVisible()
  await expect(bob.getByRole('button', { name: 'Upload' })).toBeDisabled()
  await expect(bob.getByRole('button', { name: 'New folder' })).toBeDisabled()
  await expect(bob.getByRole('button', { name: 'Upload' })).toHaveAttribute('title', 'You can only view this folder')
  await rowNamed(bob, 'plan.txt').click({ button: 'right' })
  const menu = bob.getByRole('menu', { name: 'Files' })
  await expect(menu.getByRole('menuitem', { name: 'Download' })).toBeVisible()
  for (const hidden of ['Rename', 'Move to…', 'Delete'])
    await expect(menu.getByRole('menuitem', { name: hidden })).toHaveCount(0)
  await bob.keyboard.press('Escape')
  await rowNamed(bob, 'plan.txt').click()
  for (const key of ['F2', '#', 'm']) await bob.keyboard.press(key)
  await expect(bob.getByLabel('Name', { exact: true })).toHaveCount(0)
  await expect(bob.getByRole('dialog')).toHaveCount(0)
  expect(await w.alice.find(box.id, 'plan.txt')).toBeTruthy()
})

test('Can edit: bob uploads and deletes; the delete says only the owner may get it back', async ({
  browser,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'two browser contexts')
  const w = await world()
  const box = await shared(w, 'edit', EDIT)
  const bob = await as(browser, browserName, BOB, box.hashForBob)
  await bob
    .locator('.files-list input[type=file]')
    .setInputFiles({ name: 'from-bob.txt', mimeType: 'text/plain', buffer: Buffer.from('bob was here') })
  await expect(rowNamed(bob, 'from-bob.txt')).toBeVisible()
  expect(await w.alice.find(box.id, 'from-bob.txt')).toBeTruthy()
  await rowNamed(bob, 'plan.txt').click()
  await bob.keyboard.press('#')
  const dialog = bob.getByRole('dialog', { name: 'Delete “plan.txt”?' })
  await expect(dialog).toContainText('Only the owner may be able to get it back.')
  await dialog.getByRole('button', { name: 'Delete' }).click()
  await expect(rowNamed(bob, 'plan.txt')).toHaveCount(0)
  expect(await w.alice.find(box.id, 'plan.txt')).toBeUndefined()
  await expect(bob.locator('.toast')).toContainText('Deleted')
})

test('path-only ancestors: bob sees folder names without sizes and opens through them', async ({
  browser,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'two browser contexts')
  const w = await world()
  const top = await sandbox(w.alice, 'pathonly')
  const middle = await w.alice.mkdir(top.id, 'Middle')
  const leaf = await w.alice.mkdir(middle, 'Leaf')
  await w.alice.put(leaf, 'deep.txt', 'x')
  await w.alice.share(leaf, w.bobId, READ)
  await w.bob.subscribe(w.alice.accountId, leaf)
  const bob = await as(browser, browserName, BOB, `#/account/${w.alice.accountId}/files/folder/${top.id}`)
  await expect(rowNamed(bob, 'Middle')).toHaveClass(/path-only/)
  await expect(rowNamed(bob, 'Middle')).toHaveAttribute('aria-label', /you can open folders inside/)
  await expect(rowNamed(bob, 'Middle')).toHaveAttribute('title', 'Only items shared with you are listed inside')
  await expect(rowNamed(bob, 'Middle').locator('.files-size')).toHaveText('—')
  await rowNamed(bob, 'Middle').dblclick()
  await rowNamed(bob, 'Leaf').dblclick()
  await expect(rowNamed(bob, 'deep.txt')).toBeVisible()
  await expect(bob.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('Middle')
})

test('alice stops sharing: bob’s open folder becomes not available after the notice, and after a reconnect without a push', async ({
  browser,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'two browser contexts')
  const w = await world()
  const one = await shared(w, 'stop one', READ)
  const bob = await as(browser, browserName, BOB, one.hashForBob)
  await expect(rowNamed(bob, 'plan.txt')).toBeVisible()
  await w.alice.share(one.id, w.bobId, null)
  await expect(bob.getByText('This folder is not available.')).toBeVisible()

  const two = await shared(w, 'stop two', READ)
  await bob.goto(`/webmail/${two.hashForBob}`)
  await expect(rowNamed(bob, 'plan.txt')).toBeVisible()
  const cycle = () =>
    bob.evaluate(() => {
      dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
      dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    })
  await bob.route('**/jmap/eventsource*', (route) => route.abort())
  await cycle()
  await w.alice.share(two.id, w.bobId, null)
  await bob.unroute('**/jmap/eventsource*')
  await cycle()
  await expect(bob.getByText('This folder is not available.')).toBeVisible()
})

test('Hide and Manage in Shared with me', async ({ browser, browserName }) => {
  test.skip(browserName !== 'chromium', 'two browser contexts')
  const w = await world()
  const box = await shared(w, 'hideme', READ)
  const bob = await as(browser, browserName, BOB, '#/files/shared')
  const row = bob.locator('.files-shared-overview .folder', { hasText: box.name })
  await row.click({ button: 'right' })
  await bob.getByRole('menuitem', { name: 'Hide' }).click()
  await expect(row).toHaveCount(0)
  const side = bob.getByRole('navigation', { name: 'Files' })
  await side
    .getByRole('button', { name: /^Manage/ })
    .first()
    .click()
  await side.getByLabel(`Show ${box.name}`).check()
  await expect(side.locator('.folder', { hasText: box.name })).toBeVisible()
})

test('removing your own access asks first', async ({ page, browser, browserName }) => {
  test.skip(browserName !== 'chromium', 'two browser contexts')
  const w = await world()
  const box = await shared(w, 'own access', MANAGE)
  const bob = await as(browser, browserName, BOB, box.hashForBob)
  await rowNamed(bob, 'plan.txt').click({ button: 'right' })
  await bob.getByRole('menuitem', { name: 'Share folder…' }).click()
  const dialog = bob.getByRole('dialog', { name: /^Share folder/ })
  await dialog.getByRole('button', { name: `Remove ${BOB.username}` }).click()
  const ask = bob.getByRole('dialog', { name: /your own access/ })
  await expect(ask).toContainText('You may not be able to change it back.')
  await ask.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(ask).toHaveCount(0)
  expect(await w.bob.call('FileNode/get', { ids: [box.id], properties: ['name'] }, w.alice.accountId)).toMatchObject({
    list: [{ id: box.id }],
  })
  void page
  void rowsOf
})
