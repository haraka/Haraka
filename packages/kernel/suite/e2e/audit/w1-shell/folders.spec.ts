import type { Page } from '@playwright/test'
import { answerConfirm, answerText } from '../../webmail/dialog.ts'
import { reset } from '../../webmail/support.ts'
import { useFake } from './fake.ts'
import { deliver, rowOf, signIn, stored, toast } from './helpers.ts'
import { evidence, expect, fakeLogin, listRows, test } from './kit.ts'

useFake()

test.beforeEach(({ request }) => reset(request))

const folder = (page: Page, name: string) => page.locator(`.folders [data-mailbox="${name}"]`)
const item = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })

async function newFolder(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'New folder' }).click()
  await answerText(page, name, 'Create')
  await expect(folder(page, name)).toBeVisible()
}

async function newFolderInside(page: Page, parent: string, name: string): Promise<void> {
  await folder(page, parent).click({ button: 'right' })
  await item(page, 'New folder inside…').click()
  await answerText(page, name, 'Create')
  await expect(folder(page, name)).toBeVisible()
}

const indent = (page: Page, name: string) =>
  folder(page, name).evaluate((el) => Number.parseFloat((el as HTMLElement).style.paddingLeft))

test('WM-FLD-001: the sidebar lists the role folders, nests children under their parent, and marks the open one as the current page', async ({
  page,
}) => {
  await fakeLogin(page)
  const names = () => page.locator('.folders .folder .name').allTextContents()
  expect(await names()).toEqual(['Inbox', 'Drafts', 'Sent', 'Archive', 'Junk', 'Trash'])
  for (const role of ['inbox', 'drafts', 'sent', 'archive', 'junk', 'trash'])
    await expect(page.locator(`.folders [data-role=${role}]`)).toHaveCount(1)
  await expect(page.locator('[data-role=inbox] .folder-link')).toHaveAttribute('aria-current', 'page')
  await expect(page.locator('[data-role=archive] .folder-link')).not.toHaveAttribute('aria-current', /.*/)

  await newFolder(page, 'Projects')
  await newFolderInside(page, 'Projects', '2027')
  expect(await names()).toEqual(['Inbox', 'Drafts', 'Sent', 'Archive', 'Junk', 'Trash', 'Projects', '2027'])
  expect(await indent(page, '2027')).toBeGreaterThan(await indent(page, 'Projects'))
  await expect(folder(page, 'Projects')).not.toHaveAttribute('data-role', /.*/)

  await folder(page, '2027').locator('.folder-link').click()
  await expect(page).toHaveURL(/#\/mailbox\//)
  await expect(folder(page, '2027').locator('.folder-link')).toHaveAttribute('aria-current', 'page')
  await expect(page.locator('[data-role=inbox] .folder-link')).not.toHaveAttribute('aria-current', /.*/)
})

test('WM-FLD-002: the folder counts are unread conversations; Drafts shows its total muted; a push and reading change them', async ({
  page,
  request,
}) => {
  await reset(request, 0)
  const root = await deliver(request, {
    subject: 'Thread',
    from: 'Ann A',
    fromEmail: 'ann@zoo.example',
    at: '2026-11-28T10:00:00Z',
  })
  const state = (await (await request.get('/__test/state')).json()) as { emails: { id: string; messageId: string }[] }
  await deliver(request, {
    subject: 'Re: Thread',
    from: 'Ann A',
    fromEmail: 'ann@zoo.example',
    at: '2026-11-28T10:05:00Z',
    inReplyTo: state.emails.find((e) => e.id === root)?.messageId,
  })
  await deliver(request, { subject: 'Another', from: 'Bo B', fromEmail: 'bo@zoo.example', at: '2026-11-28T10:10:00Z' })
  await signIn(page)
  const count = page.locator('[data-role=inbox] .count')
  await expect(count).toHaveText('2')
  await expect(count).toHaveAttribute('title', '2 unread')
  for (const role of ['sent', 'drafts', 'archive', 'junk', 'trash'])
    await expect(page.locator(`[data-role=${role}] .count`)).toHaveCount(0)

  await expect
    .poll(async () => ((await (await request.get('/__test/state')).json()) as { pushStreams: number }).pushStreams)
    .toBeGreaterThan(0)
  await deliver(request, { subject: 'Pushed', from: 'Cy C', fromEmail: 'cy@zoo.example' })
  await expect(count).toHaveText('3')
  await expect(count).toHaveAttribute('title', '3 unread')

  await rowOf(page, 'Another').click()
  await expect(count).toHaveText('2')
  await page.keyboard.press('u')

  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.locator('input[name=subject]').fill('Draft one')
  await compose.getByLabel('Message').fill('text')
  await expect(compose.locator('.save-state')).toHaveText('Draft saved', { timeout: 10_000 })
  await page.keyboard.press('Escape')
  const drafts = page.locator('[data-role=drafts] .count')
  await expect(drafts).toHaveText('1')
  await expect(drafts).toHaveClass(/muted/)
  await expect(drafts).not.toHaveAttribute('title', /unread/)
})

test('WM-FLD-003: opening a folder shows its mail at #/mailbox/<id> and clears the search', async ({
  page,
  request,
}) => {
  await fakeLogin(page)
  await page.getByLabel('Search mail').fill('from:carol')
  await expect(page).toHaveURL(/#\/search\//)
  await page.locator('[data-role=archive] .folder-link').click()
  await expect(page).toHaveURL(/#\/mailbox\/[^/]+$/)
  await expect(page.getByLabel('Search mail')).toHaveValue('')
  await expect(page.locator('[data-role=archive] .folder-link')).toHaveAttribute('aria-current', 'page')
  const inArchive = (await stored(request)).filter((e) => e.mailboxes.includes('Archive')).map((e) => e.subject)
  expect(inArchive.length).toBeGreaterThan(0)
  await expect(listRows(page).first()).toBeVisible()
  for (const subject of await listRows(page).locator('.subject').allTextContents()) expect(inArchive).toContain(subject)
})

test('WM-FLD-004: New folder asks for a name, refuses a blank one, trims it, can be cancelled, and a duplicate shows an error', async ({
  page,
}) => {
  await fakeLogin(page)
  await page.getByRole('button', { name: 'New folder' }).click()
  const dialog = page.getByRole('dialog', { name: 'New folder name' })
  await expect(dialog.getByRole('button', { name: 'Create' })).toBeDisabled()
  await dialog.getByRole('textbox').fill('   ')
  await expect(dialog.getByRole('button', { name: 'Create' })).toBeDisabled()
  await dialog.getByRole('textbox').fill('  Receipts  ')
  await expect(dialog.getByRole('button', { name: 'Create' })).toBeEnabled()
  await dialog.getByRole('button', { name: 'Create' }).click()
  await expect(folder(page, 'Receipts')).toBeVisible()
  await folder(page, 'Receipts').locator('.folder-link').click()
  await expect(folder(page, 'Receipts').locator('.folder-link')).toHaveAttribute('aria-current', 'page')

  await page.getByRole('button', { name: 'New folder' }).click()
  await dialog.getByRole('textbox').fill('Cancelled')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(folder(page, 'Cancelled')).toHaveCount(0)

  await page.getByRole('button', { name: 'New folder' }).click()
  await answerText(page, 'Receipts', 'Create')
  await expect(toast(page)).toHaveClass(/error/)
  await expect(page.locator('.folders [data-mailbox=Receipts]')).toHaveCount(1)
})

test('WM-FLD-005: New folder inside… makes a child, indented under its parent', async ({ page }) => {
  await fakeLogin(page)
  await newFolder(page, 'Clients')
  await newFolderInside(page, 'Clients', '2027')
  await newFolderInside(page, '2027', 'Q1')
  expect(await page.locator('.folders .folder .name').allTextContents()).toEqual([
    'Inbox',
    'Drafts',
    'Sent',
    'Archive',
    'Junk',
    'Trash',
    'Clients',
    '2027',
    'Q1',
  ])
  expect(await indent(page, 'Q1')).toBeGreaterThan(await indent(page, '2027'))
  expect(await indent(page, '2027')).toBeGreaterThan(await indent(page, 'Clients'))
})

test('WM-FLD-005: New folder inside… is left out of the menu of a folder the server does not let the user add to', async ({
  page,
}) => {
  await page.route('**/jmap/api', async (route) => {
    const response = await route.fetch()
    const body = await response.text()
    if (!body.includes('"Mailbox/get"')) return route.fulfill({ response, body })
    const edited = JSON.parse(body) as {
      methodResponses: [string, { list?: { name: string; myRights: object }[] }, string][]
    }
    for (const [name, result] of edited.methodResponses)
      if (name === 'Mailbox/get')
        for (const m of result.list ?? [])
          if (m.name === 'Archive') m.myRights = { ...m.myRights, mayCreateChild: false }
    return route.fulfill({ response, body: JSON.stringify(edited) })
  })
  await fakeLogin(page)
  await folder(page, 'Archive').click({ button: 'right' })
  await expect(item(page, 'Open')).toBeVisible()
  await expect(item(page, 'New folder inside…')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await folder(page, 'Junk').click({ button: 'right' })
  await expect(item(page, 'New folder inside…')).toBeVisible()
})

test('WM-FLD-006: rename in place: Enter saves, Escape cancels, blur saves; role folders cannot be renamed', async ({
  page,
}) => {
  await fakeLogin(page)
  await newFolder(page, 'Projects')
  const input = page.getByLabel('Folder name')
  await folder(page, 'Projects').locator('.folder-link').dblclick()
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('Projects')
  await input.fill('Escaped')
  await page.keyboard.press('Escape')
  await expect(input).toHaveCount(0)
  await expect(folder(page, 'Projects')).toBeVisible()

  await folder(page, 'Projects').locator('.folder-link').dblclick()
  await input.fill('Blurred')
  await page.locator('.list-head').click()
  await expect(input).toHaveCount(0)
  await expect(folder(page, 'Blurred')).toBeVisible()
  await expect(folder(page, 'Projects')).toHaveCount(0)
  await folder(page, 'Blurred').locator('.folder-link').dblclick()
  await input.fill('Projects')
  await page.keyboard.press('Enter')
  await expect(folder(page, 'Projects')).toBeVisible()

  await folder(page, 'Projects').locator('.folder-link').dblclick()
  await input.fill('Same')
  await input.fill('Projects')
  await page.keyboard.press('Enter')
  await expect(input).toHaveCount(0)
  await expect(folder(page, 'Projects')).toBeVisible()

  await folder(page, 'Projects').locator('.folder-link').dblclick()
  await input.fill('  Clients  ')
  await page.keyboard.press('Enter')
  await expect(folder(page, 'Clients')).toBeVisible()
  await expect(folder(page, 'Projects')).toHaveCount(0)

  await folder(page, 'Clients').locator('.folder-link').dblclick()
  await input.fill('')
  await page.keyboard.press('Enter')
  await expect(folder(page, 'Clients')).toBeVisible()

  await page.locator('[data-role=archive] .folder-link').dblclick()
  await expect(input).toHaveCount(0)
  await page.locator('[data-role=archive]').click({ button: 'right' })
  await expect(item(page, 'Rename…')).toHaveAttribute('aria-disabled', 'true')
})

test('WM-FLD-007: delete asks first, can be cancelled, removes an empty folder, refuses a non-empty one; role folders cannot be deleted', async ({
  page,
}) => {
  await fakeLogin(page)
  await newFolder(page, 'Empty')
  await newFolder(page, 'Full')
  await listRows(page).first().dragTo(folder(page, 'Full'))
  await expect(toast(page)).toContainText('to Full')

  await folder(page, 'Empty').hover()
  await page.getByRole('button', { name: 'Delete Empty' }).click()
  const dialog = page.getByRole('dialog', { name: 'Delete the folder “Empty”?' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(folder(page, 'Empty')).toBeVisible()

  await folder(page, 'Empty').hover()
  await page.getByRole('button', { name: 'Delete Empty' }).click()
  await answerConfirm(page, 'Delete')
  await expect(folder(page, 'Empty')).toHaveCount(0)

  await folder(page, 'Full').hover()
  await page.getByRole('button', { name: 'Delete Full' }).click()
  await answerConfirm(page, 'Delete')
  await expect(toast(page)).toHaveText(/The folder is not empty/)
  await expect(toast(page)).toHaveClass(/error/)
  await expect(folder(page, 'Full')).toBeVisible()

  for (const role of ['inbox', 'drafts', 'sent', 'archive', 'junk', 'trash']) {
    await expect(page.locator(`[data-role=${role}] .folder-delete`)).toHaveCount(0)
  }
  await page.locator('[data-role=trash]').click({ button: 'right' })
  await expect(item(page, 'Delete…')).toHaveAttribute('aria-disabled', 'true')
})

test('WM-FLD-007: deleting the open folder returns to the Inbox', async ({ page }) => {
  await fakeLogin(page)
  await newFolder(page, 'Temporary')
  await folder(page, 'Temporary').locator('.folder-link').click()
  await folder(page, 'Temporary').hover()
  await page.getByRole('button', { name: 'Delete Temporary' }).click()
  await answerConfirm(page, 'Delete')
  await expect(folder(page, 'Temporary')).toHaveCount(0)
  await expect(page.locator('[data-role=inbox] .folder-link')).toHaveAttribute('aria-current', 'page')
  await expect(listRows(page).first()).toBeVisible()
})

test('WM-FLD-008: dragging rows onto a folder moves them with an Undo, highlights the target, and moves the whole selection', async ({
  page,
  request,
}) => {
  await fakeLogin(page)
  await newFolder(page, 'Dropzone')
  const first = listRows(page).nth(0)
  const target = folder(page, 'Dropzone')
  // the highlight follows a drag over the folder and goes when the drag leaves
  const data = await page.evaluateHandle(() => new DataTransfer())
  await first.dispatchEvent('dragstart', { dataTransfer: data })
  await target.dispatchEvent('dragover', { dataTransfer: data })
  await expect(target).toHaveClass(/drop/)
  await target.dispatchEvent('dragleave', { dataTransfer: data })
  await expect(target).not.toHaveClass(/drop/)
  await first.dragTo(target)
  await expect(target).not.toHaveClass(/drop/)
  await expect(toast(page)).toContainText('Moved 1 conversation to Dropzone')
  await toast(page).getByRole('button', { name: 'Undo' }).click()
  await expect(toast(page)).toContainText('Undone')

  const picked: string[] = []
  for (const i of [0, 1, 2]) {
    await listRows(page).nth(i).getByRole('button', { name: 'Select' }).click()
    picked.push((await listRows(page).nth(i).locator('.subject').textContent()) as string)
  }
  await listRows(page).nth(1).dragTo(target)
  await expect(toast(page)).toContainText('Moved 3 conversations to Dropzone')
  for (const subject of picked) await expect(rowOf(page, subject)).toHaveCount(0)
  const state = await stored(request)
  for (const subject of picked) expect(state.find((e) => e.subject === subject)?.mailboxes).toContain('Dropzone')
  await expect(page.locator('.sel-count')).toHaveCount(0)
})

test('WM-FLD-009: dragging a folder onto another makes it a child; not onto itself or its own child; role folders do not drag', async ({
  page,
}) => {
  await fakeLogin(page)
  await newFolder(page, 'Alpha')
  await newFolder(page, 'Beta')
  for (const role of ['inbox', 'drafts', 'sent', 'archive', 'junk', 'trash'])
    await expect(page.locator(`[data-role=${role}]`)).toHaveAttribute('draggable', 'false')
  await expect(folder(page, 'Alpha')).toHaveAttribute('draggable', 'true')

  const order = () => page.locator('.folders .folder .name').allTextContents()
  await folder(page, 'Beta').locator('.folder-link').dragTo(folder(page, 'Alpha').locator('.folder-link'))
  await expect.poll(() => indent(page, 'Beta')).toBeGreaterThan(await indent(page, 'Alpha'))
  expect((await order()).slice(-2)).toEqual(['Alpha', 'Beta'])

  // a folder cannot go inside its own child
  await folder(page, 'Alpha').locator('.folder-link').dragTo(folder(page, 'Beta').locator('.folder-link'))
  await expect(toast(page)).toHaveCount(0)
  expect(await indent(page, 'Alpha')).toBeLessThan(await indent(page, 'Beta'))
  // nor inside itself
  await folder(page, 'Alpha').locator('.folder-link').dragTo(folder(page, 'Alpha').locator('.folder-link'))
  await expect(toast(page)).toHaveCount(0)
  expect(await order()).toEqual(['Inbox', 'Drafts', 'Sent', 'Archive', 'Junk', 'Trash', 'Alpha', 'Beta'])

  // a folder dropped on a role folder becomes its child
  await folder(page, 'Beta').locator('.folder-link').dragTo(page.locator('[data-role=archive] .folder-link'))
  await expect.poll(() => indent(page, 'Beta')).toBeGreaterThan(await indent(page, 'Alpha'))
  expect((await order()).indexOf('Beta')).toBe((await order()).indexOf('Archive') + 1)
})

test('WM-FLD-010: with more than eight folders a Find a folder box filters the tree by path, ignoring accents and case', async ({
  page,
}) => {
  await fakeLogin(page)
  const find = page.getByRole('searchbox', { name: 'Find a folder' })
  await expect(find).toHaveCount(0)
  await newFolder(page, 'Café')
  await newFolder(page, 'Clients')
  await newFolderInside(page, 'Clients', 'Zürich')
  await expect(find).toBeVisible()
  await find.fill('CAFE')
  await expect(page.locator('.folders .folder')).toHaveCount(1)
  await expect(folder(page, 'Café')).toBeVisible()
  await find.fill('zurich')
  await expect(page.locator('.folders .folder')).toHaveCount(1)
  await expect(folder(page, 'Zürich')).toBeVisible()
  await find.fill('clients/')
  await expect(page.locator('.folders .folder .name')).toHaveText(['Zürich'])
  await find.fill('nothing')
  await expect(page.locator('.folders .folder')).toHaveCount(0)
  await find.fill('')
  await expect(page.locator('.folders .folder')).toHaveCount(9)
})

test('WM-FLD-011: the folder menu lists Open, Open in new tab, Copy link, New folder inside, Rename, Mark all as read and Delete, named for the folder; Shift+F10 opens it', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await fakeLogin(page)
  await newFolder(page, 'Projects')
  await folder(page, 'Projects').click({ button: 'right' })
  const menu = page.getByRole('menu').first()
  await expect(menu).toHaveAccessibleName('Projects')
  expect(await menu.getByRole('menuitem').allTextContents()).toEqual(
    ['Open', 'Open in new tab', 'Copy link', 'New folder inside…', 'Rename…', 'Mark all as read', 'Delete…'].map((n) =>
      expect.stringContaining(n),
    ),
  )
  await expect(item(page, 'Mark all as read')).toHaveAttribute('aria-disabled', 'true')
  await item(page, 'Copy link').click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/\/webmail\/#\/mailbox\/[^/]+$/)
  await folder(page, 'Projects').click({ button: 'right' })
  const popup = page.waitForEvent('popup')
  await item(page, 'Open in new tab').click()
  const tab = await popup
  await expect(tab).toHaveURL(/#\/mailbox\/[^/]+$/)
  await tab.close()

  await page.locator('[data-role=inbox] .folder-link').focus()
  await page.keyboard.press('Shift+F10')
  await expect(page.getByRole('menu').first()).toHaveAccessibleName('Inbox')
  await expect(item(page, 'Mark all as read')).not.toHaveAttribute('aria-disabled', 'true')
  await page.keyboard.press('Escape')
})

test('WM-FLD-012: Shift+C in a folder with no unread mail says so; marking a long folder read reaches the messages not loaded yet', async ({
  page,
  request,
}) => {
  await reset(request, 0)
  await deliver(request, { subject: 'Already read', from: 'Ann A', fromEmail: 'ann@zoo.example', read: true })
  await signIn(page)
  await page.keyboard.press('Shift+C')
  await expect(toast(page)).toHaveText(/No unread messages in Inbox/)
  await page.locator('[data-role=inbox]').click({ button: 'right' })
  await expect(item(page, 'Mark all as read')).toHaveAttribute('aria-disabled', 'true')
  await page.keyboard.press('Escape')
  await expect(
    page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'Mark all as read' }),
  ).toHaveCount(0)

  const total = 60
  for (let i = 0; i < total; i++)
    await deliver(request, {
      subject: `Unread ${String(i).padStart(2, '0')}`,
      from: 'Bo B',
      fromEmail: `bo${i}@zoo.example`,
      at: `2026-11-27T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00Z`,
    })
  await page.reload()
  await expect(page.locator('[data-role=inbox] .count')).toHaveText(String(total))
  expect(await listRows(page).count()).toBeLessThan(total)
  await page.keyboard.press('Shift+C')
  await expect(toast(page)).toContainText(`Marked ${total} messages in Inbox read`)
  await expect(page.locator('[data-role=inbox] .count')).toHaveCount(0)
  await expect.poll(async () => (await stored(request)).filter((e) => !e.keywords.$seen).length).toBe(0)
  await toast(page).getByRole('button', { name: 'Undo' }).click()
  await expect.poll(async () => (await stored(request)).filter((e) => !e.keywords.$seen).length).toBe(total)
})

test('WM-FLD-014: a server that cannot hold mail for later shows no Scheduled link', async ({ page }) => {
  await fakeLogin(page)
  await expect(page.getByRole('button', { name: 'Scheduled' })).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Scheduled' })).toHaveCount(0)
  await page.goto('/webmail/#/scheduled')
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
})

test('WM-FLD-015: the storage meter says how much is used of the limit, and is a named meter with a value', async ({
  page,
}) => {
  await fakeLogin(page)
  const quota = page.locator('.sidebar .quota')
  await expect(quota).toContainText(/\d+(\.\d)? (KB|MB) of 1\.0 GB used/)
  const title = await quota.getAttribute('title')
  expect(title).toMatch(/^\d+(\.\d)? (KB|MB) of 1\.0 GB$/)
  const meter = quota.getByRole('meter', { name: 'Storage used' })
  await expect(meter).toHaveAttribute('aria-valuemax', String(2 ** 30))
  await expect(meter).toHaveAttribute('aria-valuetext', /^\d+(\.\d)? (KB|MB) of 1\.0 GB used$/)
  expect(Number(await meter.getAttribute('aria-valuenow'))).toBeLessThan(2 ** 30 * 0.8)
  await expect(quota).toHaveClass(/\bok\b/)
})

test('WM-FLD-015: the meter warns from 80 % of the limit and turns critical from 95 %', async ({ page }) => {
  const share = { value: 0.85 }
  await page.route('**/jmap/api', async (route) => {
    const response = await route.fetch()
    const body = await response.text()
    if (!body.includes('"Quota/get"')) return route.fulfill({ response, body })
    const edited = JSON.parse(body) as {
      methodResponses: [string, { list?: { id: string; used: number; hardLimit: number }[] }, string][]
    }
    for (const [name, result] of edited.methodResponses)
      if (name === 'Quota/get')
        for (const q of result.list ?? []) if (q.id === 'q1') q.used = Math.round(q.hardLimit * share.value)
    return route.fulfill({ response, body: JSON.stringify(edited) })
  })
  await fakeLogin(page)
  const quota = page.locator('.sidebar .quota')
  await expect(quota).toContainText('of 1.0 GB used')
  await expect(quota).toHaveClass(/\bwarn\b/)
  await expect(quota.getByRole('meter')).toHaveAttribute('aria-valuetext', /, filling up$/)
  share.value = 0.95
  await page.reload()
  await expect(quota).toHaveClass(/\bcritical\b/)
  await expect(quota).toContainText(/^(9[0-9][0-9]|1\.0) (MB|GB) of/)
  await expect(quota.getByRole('meter')).toHaveAttribute('aria-valuetext', /, almost full$/)
  await evidence(page, 'w1-shell-fld-015-high')
})

test('WM-FLD-015: a server without the Quota capability shows no storage meter', async ({ page }) => {
  await page.route(/\/(\.well-known\/jmap|jmap\/session)$/, async (route) => {
    const response = await route.fetch()
    const session = (await response.json()) as { capabilities: Record<string, unknown> }
    delete session.capabilities['urn:ietf:params:jmap:quota']
    return route.fulfill({ response, body: JSON.stringify(session) })
  })
  await fakeLogin(page)
  await expect(folder(page, 'Archive')).toBeVisible()
  await expect(page.locator('.sidebar .quota')).toHaveCount(0)
})

test('WM-FLD-016: in Trash and Junk Archive is still offered; Delete destroys for good there', async ({
  page,
  request,
}) => {
  await reset(request, 0)
  for (const subject of ['Bin one', 'Spam one'])
    await deliver(request, { subject, from: 'Ann A', fromEmail: 'ann@zoo.example', read: true })
  await signIn(page)
  await rowOf(page, 'Bin one').getByRole('button', { name: 'Select' }).click()
  await page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'Delete' }).click()
  await rowOf(page, 'Spam one').getByRole('button', { name: 'Select' }).click()
  await page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'Spam' }).click()
  await expect(listRows(page)).toHaveCount(0)

  await page.locator('[data-role=trash] .folder-link').click()
  await rowOf(page, 'Bin one').getByRole('button', { name: 'Select' }).click()
  const bar = page.getByRole('toolbar', { name: 'Actions' })
  await expect(bar.getByRole('button', { name: 'Archive' })).toBeVisible()
  await bar.getByRole('button', { name: 'Archive' }).click()
  await expect(toast(page)).toContainText('Archived 1 conversation')
  expect((await stored(request)).find((e) => e.subject === 'Bin one')?.mailboxes).toEqual(['Archive'])

  await page.locator('[data-role=junk] .folder-link').click()
  await rowOf(page, 'Spam one').getByRole('button', { name: 'Select' }).click()
  await expect(bar.getByRole('button', { name: 'Archive' })).toBeVisible()
  await expect(bar.getByRole('button', { name: 'Spam' })).toHaveCount(0)
  await bar.getByRole('button', { name: 'Delete' }).click()
  await expect(toast(page)).toContainText('Deleted 1 conversation for good')
  expect((await stored(request)).map((e) => e.subject)).toEqual(['Bin one'])
})
