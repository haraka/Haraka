import type { Page } from '@playwright/test'
import { reset } from '../../webmail/support.ts'
import { useFake } from './fake.ts'
import { deliver, listActions, rowOf, signIn, stored, subjects, toast } from './helpers.ts'
import { evidence, expect, fakeLogin, listRows, test } from './kit.ts'

useFake()

test.beforeEach(({ request }) => reset(request))

const bar = (page: Page) => page.getByRole('toolbar', { name: 'Actions' })
const item = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })

/** Four read conversations in the Inbox, newest first: Four, Three, Two, One. */
async function four(page: Page, request: Parameters<typeof deliver>[0], read = true): Promise<void> {
  await reset(request, 0)
  for (const [i, subject] of ['One', 'Two', 'Three', 'Four'].entries())
    await deliver(request, {
      subject,
      from: 'Ann A',
      fromEmail: 'ann@zoo.example',
      read,
      at: `2026-11-28T1${i}:00:00Z`,
    })
  await signIn(page)
  await expect(listRows(page)).toHaveCount(4)
}

test('WM-ACT-001: the list toolbar offers Archive, Delete, Spam, Move to, Flag and Mark read, with their keys in the titles', async ({
  page,
}) => {
  await fakeLogin(page)
  await listRows(page).first().getByRole('button', { name: 'Select' }).click()
  await expect(bar(page)).toBeVisible()
  const titles = async () =>
    bar(page)
      .locator('button.tool')
      .evaluateAll((els) => els.map((e) => (e as HTMLElement).title))
  expect(await titles()).toEqual([
    'Archive (e)',
    'Delete (#)',
    'Spam (!)',
    'Move to (m)',
    'Flag (s)',
    expect.stringMatching(/^Mark (read|unread) \(Shift\+[IU]\)$/),
    'More actions',
    'Mark all as read (Shift+C)',
  ])
  await expect(bar(page).getByRole('button', { name: 'Archive' })).toHaveAttribute('aria-keyshortcuts', 'e')
  // More actions is for phones: on a desktop it is not shown
  await expect(bar(page).getByRole('button', { name: 'More actions' })).toBeHidden()
  await page.locator('[data-role=archive] .folder-link').click()
  await expect(bar(page).getByRole('button', { name: 'Archive' })).toHaveCount(0)
  await expect(bar(page).getByRole('button', { name: 'Delete' })).toBeVisible()
})

test('WM-ACT-002: Archive by button, e and y moves the conversation to Archive with an Undo and moves the cursor on', async ({
  page,
  request,
}) => {
  await four(page, request)
  await page.keyboard.press('j')
  await page.keyboard.press('j')
  await expect(rowOf(page, 'Three')).toHaveClass(/cursor/)
  await page.keyboard.press('e')
  await expect(toast(page)).toContainText('Archived 1 conversation')
  await expect(rowOf(page, 'Three')).toHaveCount(0)
  await expect(rowOf(page, 'Two')).toHaveClass(/cursor/)
  await page.keyboard.press('y')
  await expect(toast(page)).toContainText('Archived 1 conversation')
  await expect(rowOf(page, 'Two')).toHaveCount(0)
  await rowOf(page, 'One').getByRole('button', { name: 'Select' }).click()
  await bar(page).getByRole('button', { name: 'Archive' }).click()
  await expect.poll(() => subjects(page)).toEqual(['Four'])
  await expect.poll(async () => (await stored(request)).filter((e) => e.mailboxes.includes('Archive')).length).toBe(3)
  await toast(page).getByRole('button', { name: 'Undo' }).click()
  await expect(toast(page)).toContainText('Undone')
  await expect.poll(() => subjects(page)).toEqual(['Four', 'One'])
})

test('WM-ACT-003: Delete moves to Trash with an Undo; in Trash it destroys for good, with no confirmation and no Undo', async ({
  page,
  request,
}) => {
  await four(page, request)
  await page.keyboard.press('j')
  await page.keyboard.press('#')
  await expect(toast(page)).toContainText('Deleted 1 conversation')
  await expect(toast(page)).not.toContainText('for good')
  await expect(toast(page).getByRole('button', { name: 'Undo' })).toBeVisible()
  expect((await stored(request)).find((e) => e.subject === 'Four')?.mailboxes).toEqual(['Trash'])
  await rowOf(page, 'Three').getByRole('button', { name: 'Select' }).click()
  await bar(page).getByRole('button', { name: 'Delete' }).click()
  await expect(toast(page)).toContainText('Deleted 1 conversation')

  await page.locator('[data-role=trash] .folder-link').click()
  await expect.poll(() => subjects(page)).toEqual(['Four', 'Three'])
  await page.keyboard.press('j')
  await page.keyboard.press('Delete')
  await expect(toast(page)).toContainText('Deleted 1 conversation for good')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(toast(page).getByRole('button', { name: 'Undo' })).toHaveCount(0)
  await expect.poll(async () => (await stored(request)).map((e) => e.subject).sort()).toEqual(['One', 'Three', 'Two'])
})

test('WM-ACT-008: after a delete for good z undoes the action before it, not the delete', async ({ page, request }) => {
  await four(page, request)
  await rowOf(page, 'Two').getByRole('button', { name: 'Select' }).click()
  await page.keyboard.press('#')
  await expect(toast(page)).toContainText('Deleted 1 conversation')
  await page.reload()
  await expect(listRows(page)).toHaveCount(3)
  await page.keyboard.press('j')
  await page.keyboard.press('s')
  await expect(rowOf(page, 'Four').locator('.flag')).toBeVisible()
  await page.locator('[data-role=trash] .folder-link').click()
  await expect(listRows(page)).toHaveCount(1)
  await page.keyboard.press('j')
  await page.keyboard.press('#')
  await expect(toast(page)).toContainText('Deleted 1 conversation for good')
  await expect(toast(page).getByRole('button', { name: 'Undo' })).toHaveCount(0)
  await page.keyboard.press('z')
  await expect(toast(page)).toContainText('Undone')
  await expect.poll(async () => (await stored(request)).length).toBe(3)
  expect((await stored(request)).find((e) => e.subject === 'Four')?.keywords).not.toHaveProperty('$flagged')
})

test('WM-ACT-003: Delete in Junk also destroys for good, without confirmation and without Undo', async ({
  page,
  request,
}) => {
  await four(page, request)
  await page.keyboard.press('j')
  await page.keyboard.press('!')
  await expect(toast(page)).toContainText('Marked 1 conversation as spam')
  await page.locator('[data-role=junk] .folder-link').click()
  await expect(listRows(page)).toHaveCount(1)
  await bar(page).getByRole('button', { name: 'Delete' }).click({ trial: true })
  await page.keyboard.press('j')
  await page.keyboard.press('#')
  await expect(toast(page)).toContainText('Deleted 1 conversation for good')
  await expect(toast(page).getByRole('button', { name: 'Undo' })).toHaveCount(0)
  await expect.poll(async () => (await stored(request)).length).toBe(3)
})

test('WM-ACT-003: in Junk the Delete that destroys for good is named as it is in Trash', async ({ page, request }) => {
  test.fail(
    true,
    'BUG w1-shell-60: in Junk, Delete destroys mail for good but is not labelled Delete forever, as in Trash',
  )
  await four(page, request)
  await page.keyboard.press('j')
  await page.keyboard.press('!')
  await page.locator('[data-role=junk] .folder-link').click()
  await expect(listRows(page)).toHaveCount(1)
  await listRows(page).first().click({ button: 'right' })
  await evidence(page, 'w1-shell-60')
  await expect(item(page, 'Delete forever')).toBeVisible()
})

test('WM-ACT-004: Spam by button and ! moves to Junk with an Undo; the Spam button is gone in Junk', async ({
  page,
  request,
}) => {
  await four(page, request)
  await rowOf(page, 'Four').getByRole('button', { name: 'Select' }).click()
  await bar(page).getByRole('button', { name: 'Spam' }).click()
  await expect(toast(page)).toContainText('Marked 1 conversation as spam')
  expect((await stored(request)).find((e) => e.subject === 'Four')?.mailboxes).toEqual(['Junk'])
  await page.keyboard.press('j')
  await page.keyboard.press('!')
  await expect(toast(page)).toContainText('Marked 1 conversation as spam')
  await toast(page).getByRole('button', { name: 'Undo' }).click()
  await expect(rowOf(page, 'Three')).toBeVisible()
  await page.locator('[data-role=junk] .folder-link').click()
  await expect(rowOf(page, 'Four')).toBeVisible()
  await rowOf(page, 'Four').getByRole('button', { name: 'Select' }).click()
  await expect(bar(page).getByRole('button', { name: 'Archive' })).toBeVisible()
  await expect(bar(page).getByRole('button', { name: 'Spam' })).toHaveCount(0)
  await page.keyboard.press('!')
  await expect(rowOf(page, 'Four')).toBeVisible()
})

test('WM-ACT-005: Move to lists the other folders, indented; a pick moves the selection with an Undo; Choose a folder… filters; m opens it', async ({
  page,
  request,
}) => {
  await four(page, request)
  await page.getByRole('button', { name: 'New folder' }).click()
  await page.getByRole('dialog').getByRole('textbox').fill('Clients')
  await page.getByRole('dialog').getByRole('button', { name: 'Create' }).click()
  await page.locator('[data-mailbox=Clients]').click({ button: 'right' })
  await item(page, 'New folder inside…').click()
  await page.getByRole('dialog').getByRole('textbox').fill('2027')
  await page.getByRole('dialog').getByRole('button', { name: 'Create' }).click()
  await expect(page.locator('[data-mailbox="2027"]')).toBeVisible()

  await rowOf(page, 'Four').getByRole('button', { name: 'Select' }).click()
  await rowOf(page, 'Three').getByRole('button', { name: 'Select' }).click()
  await bar(page).getByRole('button', { name: 'Move to' }).click()
  const menu = page.getByRole('menu', { name: 'Move to' })
  const labels = (await menu.getByRole('menuitem').allTextContents()).map((l) => l.replace(/\s+$/, ''))
  expect(labels).toEqual(['Drafts', 'Sent', 'Archive', 'Junk', 'Trash', 'Clients', '  2027', 'Choose a folder…m'])
  await expect(menu.getByRole('menuitem', { name: 'Inbox' })).toHaveCount(0)
  await menu.getByRole('menuitem', { name: '2027' }).click()
  await expect(toast(page)).toContainText('Moved 2 conversations to 2027')
  expect(
    (await stored(request))
      .filter((e) => e.mailboxes.includes('2027'))
      .map((e) => e.subject)
      .sort(),
  ).toEqual(['Four', 'Three'])
  await toast(page).getByRole('button', { name: 'Undo' }).click()
  await expect.poll(() => subjects(page)).toEqual(['Four', 'Three', 'Two', 'One'])

  await page.keyboard.press('j')
  const cursor = (await page.locator('.row.cursor .subject').textContent()) as string
  await page.keyboard.press('m')
  const dialog = page.getByRole('dialog', { name: 'Move to' })
  await expect(dialog.getByRole('searchbox', { name: 'Folder' })).toBeFocused()
  await expect(dialog.getByRole('button', { name: 'Inbox' })).toHaveCount(0)
  await dialog.getByRole('searchbox').fill('2027')
  await expect(dialog.getByRole('button')).toHaveText(['Clients/2027'])
  await dialog.getByRole('button', { name: 'Clients/2027' }).click()
  await expect(toast(page)).toContainText('Moved 1 conversation to 2027')
  await expect(rowOf(page, cursor)).toHaveCount(0)
  expect((await stored(request)).filter((e) => e.mailboxes.includes('2027')).map((e) => e.subject)).toEqual([cursor])
})

test('WM-ACT-005: a folder the server does not let the user add to is not offered', async ({ page }) => {
  await page.route('**/jmap/api', async (route) => {
    const response = await route.fetch()
    const body = await response.text()
    if (!body.includes('"Mailbox/get"')) return route.fulfill({ response, body })
    const edited = JSON.parse(body) as {
      methodResponses: [string, { list?: { name: string; myRights: object }[] }, string][]
    }
    for (const [name, result] of edited.methodResponses)
      if (name === 'Mailbox/get')
        for (const m of result.list ?? []) if (m.name === 'Junk') m.myRights = { ...m.myRights, mayAddItems: false }
    return route.fulfill({ response, body: JSON.stringify(edited) })
  })
  await fakeLogin(page)
  await listRows(page).first().getByRole('button', { name: 'Select' }).click()
  await bar(page).getByRole('button', { name: 'Move to' }).click()
  const menu = page.getByRole('menu', { name: 'Move to' })
  await expect(menu.getByRole('menuitem', { name: 'Archive' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'Junk' })).toHaveCount(0)
})

test('WM-ACT-006: Flag by button and s flags a conversation, and again unflags it; the Flagged tab and the message card show it', async ({
  page,
  request,
}) => {
  await four(page, request)
  await page.keyboard.press('j')
  await page.keyboard.press('s')
  await expect(toast(page)).toContainText('Flagged 1 conversation')
  await expect(rowOf(page, 'Four').locator('.flag')).toBeVisible()
  await page.getByRole('tab', { name: 'Flagged' }).click()
  await expect.poll(() => subjects(page)).toEqual(['Four'])
  await page.getByRole('tab', { name: 'All' }).click()
  await rowOf(page, 'Four').getByRole('button', { name: 'Select' }).click()
  await expect(bar(page).getByRole('button', { name: /^Flag/ })).toBeVisible()
  await bar(page).getByRole('button', { name: /^Flag/ }).click()
  await expect(toast(page)).toContainText('Unflagged 1 conversation')
  await expect(rowOf(page, 'Four').locator('.flag')).toHaveCount(0)
  expect((await stored(request)).find((e) => e.subject === 'Four')?.keywords).not.toHaveProperty('$flagged')

  await rowOf(page, 'Three').click()
  await page.locator('.message.expanded').last().locator('button[title="Flag this message"]').click()
  await expect(page.locator('.message.expanded').last().locator('button[title="Unflag this message"]')).toBeVisible()
  await expect
    .poll(async () => (await stored(request)).find((e) => e.subject === 'Three')?.keywords)
    .toHaveProperty('$flagged')
  await page.keyboard.press('u')
  await expect(rowOf(page, 'Three').locator('.flag')).toBeVisible()
})

test('WM-ACT-007: Mark read and Mark unread by button, Shift+I and Shift+U change the row, the folder count and the toast', async ({
  page,
  request,
}) => {
  await four(page, request, false)
  const count = page.locator('[data-role=inbox] .count')
  await expect(count).toHaveText('4')
  await rowOf(page, 'Four').getByRole('button', { name: 'Select' }).click()
  await expect(bar(page).getByRole('button', { name: /^Mark read/ })).toHaveAttribute('title', 'Mark read (Shift+I)')
  await bar(page)
    .getByRole('button', { name: /^Mark read/ })
    .click()
  await expect(toast(page)).toContainText('Marked read 1 conversation')
  await expect(rowOf(page, 'Four')).not.toHaveClass(/unread/)
  await expect(count).toHaveText('3')
  await expect(bar(page).getByRole('button', { name: /^Mark unread/ })).toHaveAttribute(
    'title',
    'Mark unread (Shift+U)',
  )
  await bar(page)
    .getByRole('button', { name: /^Mark unread/ })
    .click()
  await expect(toast(page)).toContainText('Marked unread 1 conversation')
  await expect(rowOf(page, 'Four')).toHaveClass(/unread/)
  await expect(count).toHaveText('4')

  await page.keyboard.press('Escape')
  await page.keyboard.press('j')
  await page.keyboard.press('Shift+I')
  await expect(toast(page)).toContainText('Marked read 1 conversation')
  await expect(rowOf(page, 'Three')).not.toHaveClass(/unread/)
  await expect(count).toHaveText('3')
  await page.keyboard.press('Shift+U')
  await expect(toast(page)).toContainText('Marked unread 1 conversation')
  await expect(rowOf(page, 'Three')).toHaveClass(/unread/)
  await expect(count).toHaveText('4')
  await expect.poll(async () => (await stored(request)).filter((e) => !e.keywords.$seen).length).toBe(4)
})

test('WM-ACT-008: z, the Undo in the toast and Actions then Undo each undo the last change once, and say Undone', async ({
  page,
  request,
}) => {
  await four(page, request)
  await page.keyboard.press('j')
  await page.keyboard.press('e')
  await expect(rowOf(page, 'Four')).toHaveCount(0)
  await expect(toast(page)).toContainText('Archived 1 conversation')
  await page.keyboard.press('z')
  await expect(toast(page)).toHaveText(/Undone/)
  await expect(rowOf(page, 'Four')).toHaveCount(1)
  // one level only: a second z has nothing left to undo
  await page.keyboard.press('z')
  await expect(rowOf(page, 'Four')).toHaveCount(1)
  await listActions(page).click()
  await expect(item(page, 'Undo')).toHaveAttribute('aria-disabled', 'true')
  await page.keyboard.press('Escape')

  await page.keyboard.press('s')
  await expect(toast(page)).toContainText('Flagged 1 conversation')
  await toast(page).getByRole('button', { name: 'Undo' }).click()
  await expect(toast(page)).toContainText('Undone')
  await expect(rowOf(page, 'Four').locator('.flag')).toHaveCount(0)

  await page.keyboard.press('s')
  await listActions(page).click()
  await item(page, 'Undo').click()
  await expect(toast(page)).toContainText('Undone')
  await expect(rowOf(page, 'Four').locator('.flag')).toHaveCount(0)
  expect((await stored(request)).find((e) => e.subject === 'Four')?.keywords).not.toHaveProperty('$flagged')
})

test('WM-ACT-009: when the server refuses some of a batch the toast says how many were not updated, as an error, and the list shows what is true', async ({
  page,
  request,
}) => {
  await four(page, request)
  let spoiled = false
  await page.route('**/jmap/api', (route) => {
    const body = route.request().postData() ?? ''
    if (spoiled || !body.includes('"Email/set"')) return route.continue()
    spoiled = true
    const call = JSON.parse(body) as { methodCalls: [string, { update: Record<string, object> }, string][] }
    const update = call.methodCalls[0]?.[1].update as Record<string, object>
    const [first] = Object.keys(update)
    update[first as string] = { 'refused/path': true }
    return route.continue({ postData: JSON.stringify(call) })
  })
  for (const s of ['Four', 'Three', 'Two']) await rowOf(page, s).getByRole('button', { name: 'Select' }).click()
  await bar(page).getByRole('button', { name: 'Archive' }).click()
  await expect(toast(page)).toHaveText(/Archived 3 conversations; 1 not updated/)
  await expect(toast(page)).toHaveClass(/error/)
  await expect.poll(async () => (await stored(request)).filter((e) => e.mailboxes.includes('Archive')).length).toBe(2)
  await expect.poll(async () => (await subjects(page)).length).toBe(2)
  const inInbox = (await stored(request))
    .filter((e) => e.mailboxes.includes('Inbox'))
    .map((e) => e.subject)
    .sort()
  expect([...(await subjects(page))].sort()).toEqual(inInbox)
})

test('WM-ACT-002: with no Archive folder Archive says so; with no Junk folder Spam says so', async ({ page }) => {
  await page.route('**/jmap/api', async (route) => {
    const response = await route.fetch()
    const body = await response.text()
    if (!body.includes('"Mailbox/get"')) return route.fulfill({ response, body })
    const edited = JSON.parse(body) as { methodResponses: [string, { list?: { role: string | null }[] }, string][] }
    for (const [name, result] of edited.methodResponses)
      if (name === 'Mailbox/get')
        result.list = (result.list ?? []).filter((m) => m.role !== 'archive' && m.role !== 'junk')
    return route.fulfill({ response, body: JSON.stringify(edited) })
  })
  await fakeLogin(page)
  await expect(page.locator('[data-role=archive]')).toHaveCount(0)
  await page.keyboard.press('j')
  await page.keyboard.press('e')
  await expect(toast(page)).toContainText('There is no Archive folder')
  await expect(toast(page)).toHaveClass(/error/)
  await page.keyboard.press('!')
  await expect(toast(page)).toContainText('There is no Junk folder')
  await expect(toast(page)).toHaveClass(/error/)
})

test('WM-ACT-008: with no Undo toast on screen z undoes a send still in its window before an older action', async ({
  page,
  request,
}) => {
  await four(page, request)
  await page.keyboard.press('j')
  await page.keyboard.press('e')
  await expect(rowOf(page, 'Four')).toHaveCount(0)
  await toast(page).getByRole('button', { name: 'Dismiss' }).click()
  await expect(toast(page)).toHaveCount(0)

  await page.keyboard.press('c')
  const pane = page.getByRole('region', { name: 'Compose' })
  await pane.locator('input[name=to]').fill('Bob <bob@example.net>')
  await pane.locator('input[name=subject]').fill('Held back')
  await pane.getByLabel('Message').fill('Hello.')
  await pane.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(pane).toHaveCount(0)
  await expect(page.locator('.pending-send')).toContainText(/Sending in \d+s/)

  await page.keyboard.press('z')
  await expect(pane.locator('input[name=subject]')).toHaveValue('Held back')
  await expect(rowOf(page, 'Four')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(pane).toHaveCount(0)
  await page.keyboard.press('z')
  await expect(rowOf(page, 'Four')).toHaveCount(1)
})
