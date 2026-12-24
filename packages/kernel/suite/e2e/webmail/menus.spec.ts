import { expect, type Page, test } from '@playwright/test'
import { answerConfirm, answerText } from './dialog.ts'
import { login, reset, rows, serverState } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

const menu = (page: Page) => page.getByRole('menu').first()
const item = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })

test('row menu shows the source of the right-clicked message', async ({ page }) => {
  await login(page)
  const subject = await rows(page).nth(2).locator('.subject').textContent()
  expect(subject).not.toBeNull()
  await page.getByRole('button', { name: 'Show the reading pane' }).click()
  await rows(page).nth(0).click()
  await rows(page).nth(2).click({ button: 'right' })
  await item(page, 'Show source').click()
  const dialog = page.getByRole('dialog', { name: 'Message source' })
  await expect(dialog.locator('.source-view')).toContainText(`Subject: ${subject}`)
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toHaveCount(0)

  for (const i of [0, 1]) await rows(page).nth(i).getByRole('button', { name: 'Select' }).click()
  await rows(page).nth(1).click({ button: 'right' })
  await expect(item(page, 'Show source')).toHaveCount(0)
})

test('row menu: right-click selects the row and acts on it; on a selected row it acts on the selection', async ({
  page,
  request,
}) => {
  await login(page)
  const subject = (await rows(page).nth(2).locator('.subject').textContent()) as string
  await rows(page).nth(2).click({ button: 'right' })
  await expect(menu(page)).toBeVisible()
  await expect(rows(page).nth(2)).toHaveClass(/cursor/)
  for (const name of ['Open', 'Reply', 'Forward', 'Archive', 'Delete', 'Move to', 'Report spam'])
    await expect(item(page, name)).toBeVisible()
  await item(page, 'Archive').click()
  await expect(menu(page)).toHaveCount(0)
  await expect(page.getByRole('status')).toContainText('Archived 1 conversation')
  await expect(page.locator('.row .subject', { hasText: subject })).toHaveCount(0)
  expect((await serverState(request)).emails.find((e) => e.subject === subject)?.mailboxes).toEqual(['Archive'])

  for (const i of [0, 1]) await rows(page).nth(i).getByRole('button', { name: 'Select' }).click()
  await rows(page).nth(1).click({ button: 'right' })
  await expect(page.locator('.sel-count')).toHaveText('2 selected')
  await item(page, 'Flag').click()
  await expect(page.getByRole('status')).toContainText('Flagged')
  await expect(rows(page).nth(0).locator('.flag')).toBeVisible()
  await expect(rows(page).nth(1).locator('.flag')).toBeVisible()
  // a row outside the selection replaces it
  await rows(page).nth(4).click({ button: 'right' })
  await expect(page.locator('.sel-count')).toHaveCount(0)
  await expect(rows(page).nth(4)).toHaveClass(/cursor/)
  await page.keyboard.press('Escape')
  await expect(menu(page)).toHaveCount(0)
})

test('Escape right after a right-click closes the menu, even before the menu takes focus', async ({ page }) => {
  // Frames that never come: effects then run on Preact's 100 ms fallback timer, after the next key press.
  await page.addInitScript(() => {
    window.requestAnimationFrame = () => 0
  })
  await login(page)
  await rows(page).nth(1).click({ button: 'right' })
  await page.keyboard.press('Escape')
  await expect(menu(page)).toHaveCount(0)
  await expect(rows(page).nth(1)).toHaveClass(/cursor/)
})

test('row menu by keyboard: Shift+F10 and the context-menu key, arrows, a submenu, Enter, Escape', async ({
  page,
  request,
}) => {
  await login(page)
  await page.keyboard.press('j')
  await page.keyboard.press('Shift+F10')
  await expect(menu(page)).toBeVisible()
  await expect(item(page, 'Open')).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(item(page, 'Download as .eml file')).toBeFocused()
  // app shortcuts do not run underneath an open menu
  await page.keyboard.press('e')
  await expect(page.getByRole('status')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(menu(page)).toHaveCount(0)

  const subject = (await rows(page).nth(0).locator('.subject').textContent()) as string
  await page.keyboard.press('ContextMenu')
  await expect(item(page, 'Open')).toBeFocused()
  await page.keyboard.press('m')
  await expect(item(page, 'Move to')).toBeFocused()
  await expect(item(page, 'Move to')).toHaveAttribute('aria-haspopup', 'menu')
  await page.keyboard.press('ArrowRight')
  const sub = page.getByRole('menu', { name: 'Move to' })
  await expect(sub).toBeVisible()
  await expect(sub.getByRole('menuitem').first()).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(sub).toHaveCount(0)
  await expect(item(page, 'Move to')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(sub.getByRole('menuitem').first()).toBeFocused()
  // type-ahead
  await page.keyboard.press('j')
  await expect(sub.getByRole('menuitem', { name: 'Junk' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('status')).toContainText('to Junk')
  expect((await serverState(request)).emails.find((e) => e.subject === subject)?.mailboxes).toEqual(['Junk'])
})

test('menus stay inside the viewport; text fields keep the browser menu', async ({ page }) => {
  await login(page)
  const vp = page.viewportSize() as { width: number; height: number }
  type Box = { x: number; y: number; width: number; height: number }
  const inside = async (): Promise<Box> => {
    const m = (await menu(page).boundingBox()) as Box
    expect(m.x).toBeGreaterThanOrEqual(0)
    expect(m.y).toBeGreaterThanOrEqual(0)
    expect(m.x + m.width).toBeLessThanOrEqual(vp.width)
    expect(m.y + m.height).toBeLessThanOrEqual(vp.height)
    return m
  }
  // the bottom of the list pushes the menu up
  const list = (await page.locator('.list').boundingBox()) as Box
  await page.mouse.click(list.x + list.width - 8, list.y + list.height - 4, { button: 'right' })
  const m = await inside()
  expect(m.y + m.height).toBeGreaterThan(vp.height - 40)
  await item(page, 'Move to').hover()
  const s = (await page.getByRole('menu', { name: 'Move to' }).boundingBox()) as Box
  expect(s.x + s.width).toBeLessThanOrEqual(vp.width)
  expect(s.y + s.height).toBeLessThanOrEqual(vp.height)
  await page.keyboard.press('Escape')
  // the right edge pushes it left
  await rows(page).nth(0).click()
  const head = (await page.locator('.message-head').last().boundingBox()) as Box
  await page.mouse.click(head.x + head.width - 4, head.y + 10, { button: 'right' })
  const r = await inside()
  expect(r.x).toBeLessThan(head.x + head.width - 4)
  await page.keyboard.press('Escape')
  await expect(menu(page)).toHaveCount(0)
  await page.keyboard.press('Escape')
  // the search box: our menu stays shut and the browser's is not prevented
  const prevented = await page.getByLabel('Search mail').evaluate((el) => {
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    el.dispatchEvent(ev)
    return ev.defaultPrevented
  })
  expect(prevented).toBe(false)
  await expect(menu(page)).toHaveCount(0)
})

test('reply and find from the row menu; the sender and recipients have their own menu', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await login(page)
  const subject = (await rows(page).nth(0).locator('.subject').textContent()) as string
  await rows(page).nth(0).click({ button: 'right' })
  await item(page, 'Reply').click()
  await expect(page.getByRole('region', { name: 'Compose' }).locator('input[name=subject]')).toHaveValue(
    `Re: ${subject}`,
  )
  await page.keyboard.press('Escape')
  await rows(page).nth(0).click()
  const message = page.locator('.message.expanded').last()
  const sender = (await message.locator('.sender').textContent()) as string
  await message.locator('.message-head').click({ button: 'right' })
  await expect(menu(page)).toHaveAccessibleName(sender)
  await item(page, 'Copy address').click()
  await expect(page.getByRole('status')).toContainText('Address copied')
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/@/)
  // a recipient opens its menu by click or keyboard
  const to = message.locator('.recipients .person').first()
  await to.focus()
  await page.keyboard.press('Enter')
  await expect(item(page, 'Write to')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('region', { name: 'Compose' }).locator('input[name=to]')).toHaveValue(
    /alice@example\.com/,
  )
})

test('mark all as read: the folder menu, the toolbar and Shift+C mark the whole folder; Undo unmarks', async ({
  page,
  request,
}) => {
  await login(page)
  const unreadInbox = async () =>
    (await serverState(request)).emails
      .filter((e) => e.mailboxes.includes('Inbox') && !e.keywords.$seen)
      .map((e) => e.id)
      .sort()
  const before = await unreadInbox()
  expect(before.length).toBeGreaterThan(0)
  const count = page.locator('[data-role=inbox] .count')
  await expect(count).toBeVisible()

  await page.locator('[data-role=inbox]').click({ button: 'right' })
  await item(page, 'Mark all as read').click()
  await expect(count).toHaveCount(0)
  await expect(page.getByRole('status')).toContainText(`Marked ${before.length} messages in Inbox read`)
  await expect(page.locator('.row.unread')).toHaveCount(0)
  await expect.poll(unreadInbox).toEqual([])
  await page.getByRole('status').getByRole('button', { name: 'Undo' }).click()
  await expect.poll(unreadInbox).toEqual(before)
  await expect(count).toBeVisible()

  await page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'Mark all as read' }).click()
  await expect.poll(unreadInbox).toEqual([])
  await expect(page.getByRole('button', { name: 'Mark all as read' })).toHaveCount(0)
  await page.keyboard.press('z')
  await expect.poll(unreadInbox).toEqual(before)

  await page.keyboard.press('Shift+C')
  await expect.poll(unreadInbox).toEqual([])
})

test('folder and app switcher menus', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await login(page)
  await page.locator('[data-role=inbox]').click({ button: 'right' })
  await expect(item(page, 'Rename…')).toHaveAttribute('aria-disabled', 'true')
  await expect(item(page, 'Delete…')).toHaveAttribute('aria-disabled', 'true')
  await item(page, 'Copy link').click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/#\/mailbox\//)
  await page.getByRole('button', { name: 'New folder' }).click()
  await answerText(page, 'Projects', 'Create')
  const folder = page.locator('[data-mailbox=Projects]')
  await folder.click({ button: 'right' })
  await item(page, 'Rename…').click()
  await page.getByLabel('Folder name').fill('Clients')
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-mailbox=Clients]')).toBeVisible()
  await page.locator('[data-mailbox=Clients]').click({ button: 'right' })
  await item(page, 'New folder inside…').click()
  await answerText(page, '2027', 'Create')
  await expect(page.locator('[data-mailbox="2027"]')).toBeVisible()
  await page.locator('[data-mailbox="2027"]').click({ button: 'right' })
  await item(page, 'Delete…').click()
  await answerConfirm(page, 'Delete')
  await expect(page.locator('[data-mailbox="2027"]')).toHaveCount(0)
  // the app switcher
  await page.getByRole('tab', { name: 'Contacts' }).focus()
  await page.keyboard.press('Shift+F10')
  await expect(item(page, 'Open Contacts')).toBeFocused()
  const popup = page.waitForEvent('popup')
  await item(page, 'Open in new tab').click()
  await expect(await popup).toHaveURL(/#\/contacts$/)
})
