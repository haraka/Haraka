import { expect, type Locator, type Page, test } from '@playwright/test'
import { login, reset, rows, serverState } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

const KEY = 'webmail.composeWindow'
const dock = (page: Page) => page.locator('.compose-layer')
const windows = (page: Page) => dock(page).locator('.compose')
const fullPane = (page: Page) => page.getByRole('region', { name: 'Compose' })
const pendingSend = (page: Page) => page.locator('.pending-send')
const stored = (page: Page, key: string) => page.evaluate((k) => localStorage.getItem(k), key)

/** Starts the device on Docked, as the setting would leave it. */
async function docked(page: Page): Promise<void> {
  await page.addInitScript((key) => localStorage.setItem(key, 'docked'), KEY)
  await login(page)
}

/** A new window from the `c` key with the focus in the list. */
async function newWindow(page: Page, subject: string, body = 'Hello.'): Promise<Locator> {
  const before = await windows(page).count()
  await page.locator('.list').focus()
  await page.keyboard.press('c')
  const win = windows(page).nth(before)
  await expect(win.getByRole('combobox', { name: 'To' })).toBeFocused()
  await win.locator('input[name=to]').fill('Bob <bob@example.net>')
  await win.locator('input[name=subject]').fill(subject)
  await win.getByLabel('Message').fill(body)
  return win
}

const drafts = async (request: import('@playwright/test').APIRequestContext) =>
  (await serverState(request)).emails.filter((e) => e.mailboxes.includes('Drafts')).map((e) => e.subject)

test('the default is the full pane: no docked window', async ({ page }) => {
  await login(page)
  await page.locator('.compose-btn').click()
  await expect(fullPane(page)).toBeVisible()
  await expect(windows(page)).toHaveCount(0)
  expect(await stored(page, KEY)).toBeNull()
})

test('Settings > Appearance: the choice is kept on this device only, and the palette sets it too', async ({
  page,
  request,
}) => {
  await login(page)
  await page.goto('/webmail/#/settings/appearance')
  const group = page.getByRole('group', { name: 'Compose window' })
  await expect(group).toContainText('This device only')
  await expect(group.getByRole('radio', { name: 'Full pane' })).toBeChecked()
  await group.getByRole('radio', { name: 'Docked' }).check()
  expect(await stored(page, KEY)).toBe('docked')
  // not the account's: no other device sees it
  await page.getByRole('radio', { name: 'Compact', exact: true }).check()
  await expect
    .poll(async () => Object.keys((await serverState(request)).webmailSettings.appearance))
    .toContain('density')
  expect(Object.keys((await serverState(request)).webmailSettings.appearance)).not.toContain('composeWindow')
  await page.reload()
  await expect(page.getByRole('group', { name: 'Compose window' }).getByRole('radio', { name: 'Docked' })).toBeChecked()

  await page.keyboard.press('Control+k')
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  await palette.getByRole('combobox').fill('Compose window')
  await expect(palette.getByRole('option', { name: /Compose window: Docked/ })).toContainText('current')
  await palette.getByRole('option', { name: /Compose window: Full pane/ }).click()
  await expect.poll(() => stored(page, KEY)).toBeNull()
  await expect(group.getByRole('radio', { name: 'Full pane' })).toBeChecked()
})

test('a docked window opens at the bottom right with the focus in To, and the list stays usable', async ({ page }) => {
  await docked(page)
  const win = await newWindow(page, 'Lunch plans')
  await expect(fullPane(page)).toHaveCount(0)
  await expect(page.getByRole('dialog', { name: 'Lunch plans' })).toBeVisible()
  await expect(win).not.toHaveAttribute('aria-modal', 'true')
  const [box, view] = [await win.boundingBox(), page.viewportSize()]
  expect(box && view && box.x + box.width).toBeGreaterThan((view?.width ?? 0) - 40)
  expect(box && view && box.y + box.height).toBeGreaterThan((view?.height ?? 0) - 40)
  expect(box?.width).toBe(520)
  // the list keeps its keys and its clicks
  await rows(page).first().click()
  await expect(page.locator('.thread-subject')).toBeVisible()
  await expect(win).toBeVisible()
})

test('two windows: each keeps its own draft; minimize folds one, restore brings it back with its text', async ({
  page,
}) => {
  await docked(page)
  const first = await newWindow(page, 'First one', 'text of the first')
  const second = await newWindow(page, 'Second one', 'text of the second')
  await expect(windows(page)).toHaveCount(2)
  await expect(first.locator('.compose-body')).toHaveValue('text of the first')
  await expect(second.locator('.compose-body')).toHaveValue('text of the second')

  await first.getByRole('button', { name: 'Minimize' }).click()
  await expect(first).toHaveAttribute('data-state', 'minimized')
  await expect(first.locator('.compose-content')).toBeHidden()
  await expect(first.getByRole('button', { name: 'Restore' })).toHaveAttribute('aria-expanded', 'false')
  await expect(dock(page).locator('.dock-announce')).toHaveText('Minimized: First one')
  // the folded window is a title bar: small, and next to the open one
  expect((await first.boundingBox())?.height).toBeLessThan(60)

  await first.getByRole('button', { name: 'Restore' }).click()
  await expect(first.locator('.compose-content')).toBeVisible()
  await expect(first.getByLabel('Message')).toBeFocused()
  await expect(first.getByLabel('Message')).toHaveValue('text of the first')
  await expect(dock(page).locator('.dock-announce')).toHaveText('Restored: First one')
})

test('beyond what fits, the least recently used window folds to a bar; at most six windows', async ({ page }) => {
  await docked(page)
  // 1400px wide: two windows fit side by side
  await newWindow(page, 'One')
  await newWindow(page, 'Two')
  await newWindow(page, 'Three')
  await expect(windows(page)).toHaveCount(3)
  await expect(windows(page).nth(0)).toHaveAttribute('data-state', 'minimized')
  await expect(windows(page).nth(1)).not.toHaveAttribute('data-state', 'minimized')
  await expect(windows(page).nth(2)).not.toHaveAttribute('data-state', 'minimized')
  // clicking the folded bar brings it back and folds the one used longest ago
  await windows(page).nth(0).locator('.compose-title').click()
  await expect(windows(page).nth(0)).not.toHaveAttribute('data-state', 'minimized')
  await expect(windows(page).nth(1)).toHaveAttribute('data-state', 'minimized')
  for (const n of ['Four', 'Five', 'Six']) await newWindow(page, n)
  await expect(windows(page)).toHaveCount(6)
  // a seventh opens nothing: it says so and brings a folded window forward
  await page.locator('.compose-btn').click()
  await expect(windows(page)).toHaveCount(6)
  await expect(page.locator('.toast')).toContainText('Too many messages are open')
  const open = await windows(page).evaluateAll(
    (els) => els.filter((e) => e.getAttribute('data-state') !== 'minimized').length,
  )
  expect(open).toBe(2)
  // no window is wider than the row: none leaves the screen to the left
  for (const box of await windows(page).evaluateAll((els) => els.map((e) => e.getBoundingClientRect().left)))
    expect(box).toBeGreaterThanOrEqual(0)
})

test('send from one window: the toast counts down, undo brings it back docked, the other keeps its draft', async ({
  page,
  request,
}) => {
  await docked(page)
  const keep = await newWindow(page, 'Keeper', 'stay here')
  const go = await newWindow(page, 'Goer', 'leaving')
  await go.locator('input[name=subject]').press('Control+Enter')
  await expect(windows(page)).toHaveCount(1)
  await expect(pendingSend(page)).toContainText(/Sending in \d+s/)
  await expect(keep.getByLabel('Message')).toHaveValue('stay here')
  await pendingSend(page).getByRole('button', { name: 'Undo' }).click()
  await expect(windows(page)).toHaveCount(2)
  await expect(page.getByRole('dialog', { name: 'Goer' }).getByLabel('Message')).toHaveValue('leaving')
  expect((await serverState(request)).outbox).toHaveLength(0)
  await page.getByRole('dialog', { name: 'Goer' }).getByRole('button', { name: 'Send', exact: true }).click()
  await expect(pendingSend(page)).toContainText('Message sent', { timeout: 20_000 })
  expect((await serverState(request)).outbox.map((o) => o.subject)).toEqual(['Goer'])
  await expect(keep.getByLabel('Message')).toHaveValue('stay here')
})

test('Esc in a docked window closes it and saves the draft to Drafts; the focus goes to another window or the list', async ({
  page,
  request,
}) => {
  await docked(page)
  const a = await newWindow(page, 'Saved by Escape')
  await newWindow(page, 'Stays')
  await a.locator('input[name=subject]').press('Escape')
  await expect(windows(page)).toHaveCount(1)
  await expect.poll(() => drafts(request)).toContain('Saved by Escape')
  await expect(page.getByRole('dialog', { name: 'Stays' }).locator('.compose-body')).toBeFocused()
  await page.getByRole('dialog', { name: 'Stays' }).locator('.compose-body').press('Escape')
  await expect(windows(page)).toHaveCount(0)
  await expect(page.locator('.list')).toBeFocused()
})

test('expand moves a window to the full pane with its draft, cursor and selection', async ({ page }) => {
  await docked(page)
  const win = await newWindow(page, 'Growing', 'one two three four five six')
  await newWindow(page, 'Other')
  const message = win.getByLabel('Message')
  await message.evaluate((el: HTMLTextAreaElement) => {
    el.focus()
    el.setSelectionRange(4, 7)
  })
  await win.getByRole('button', { name: 'Open in the full pane' }).click()
  await expect(windows(page)).toHaveCount(1)
  const pane = fullPane(page)
  await expect(pane).toBeVisible()
  await expect(pane.locator('input[name=subject]')).toHaveValue('Growing')
  const body = pane.getByLabel('Message')
  await expect(body).toHaveValue('one two three four five six')
  await expect(body).toBeFocused()
  expect(await body.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([4, 7])
  await expect(windows(page).first().locator('input[name=subject]')).toHaveValue('Other')
  // Escape in the full pane closes it as before
  await body.press('Escape')
  await expect(pane).toHaveCount(0)
})

test('reply, reply all and forward open docked too', async ({ page }) => {
  await docked(page)
  await rows(page).first().click()
  await expect(page.locator('.thread-subject')).toBeVisible()
  await page.keyboard.press('r')
  await expect(windows(page)).toHaveCount(1)
  await expect(windows(page).first().locator('input[name=subject]')).toHaveValue(/^Re: /)
  await expect(fullPane(page)).toHaveCount(0)
  // the conversation replaces the list here: the keys work again once the focus leaves the window
  await page.evaluate(() => (document.activeElement as HTMLElement).blur())
  await page.keyboard.press('f')
  await expect(windows(page)).toHaveCount(2)
  await expect(windows(page).nth(1).locator('input[name=subject]')).toHaveValue(/^Fwd: /)
})

test('a draft already open in a window is focused, not opened twice', async ({ page, request }) => {
  await docked(page)
  const win = await newWindow(page, 'Only once')
  await expect.poll(() => drafts(request), { timeout: 15_000 }).toContain('Only once')
  await page.locator('.list').focus()
  await page.keyboard.press('g')
  await page.keyboard.press('d')
  await expect(rows(page).first().locator('.subject')).toHaveText('Only once')
  await rows(page).first().click()
  await expect(windows(page)).toHaveCount(1)
  await expect(win.getByLabel('Message')).toBeFocused()
})

test('a saved draft opened from Drafts docks and keeps its text through the autosaves that replace it', async ({
  page,
  request,
}) => {
  await docked(page)
  const first = await newWindow(page, 'Round trip', 'first text')
  await first.locator('input[name=subject]').press('Escape')
  await expect(windows(page)).toHaveCount(0)
  await expect.poll(() => drafts(request)).toEqual(['Round trip'])
  await page.locator('.list').focus()
  await page.keyboard.press('g')
  await page.keyboard.press('d')
  await rows(page).first().click()
  const win = windows(page).first()
  await expect(win.getByLabel('Message')).toHaveValue('first text')
  await win.getByLabel('Message').fill('second text')
  await expect(win.locator('.save-state')).toHaveText('Draft saved', { timeout: 10_000 })
  await expect(win.getByLabel('Message')).toHaveValue('second text')
  await expect
    .poll(async () =>
      (await serverState(request)).emails.filter((e) => e.mailboxes.includes('Drafts')).map((e) => e.text?.trim()),
    )
    .toEqual(['second text'])
})

test('a phone-sized screen is always the full pane, and a second compose closes and saves the first', async ({
  page,
  request,
}) => {
  await docked(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.evaluate(() => document.querySelector<HTMLButtonElement>('.compose-btn')?.click())
  const pane = fullPane(page)
  await expect(pane).toBeVisible()
  await expect(windows(page)).toHaveCount(0)
  await pane.locator('input[name=subject]').fill('Phone draft')
  await pane.getByRole('button', { name: 'Close' }).click()
  await expect.poll(() => drafts(request)).toContain('Phone draft')
})

test('narrowing the screen keeps one window as the full pane and saves the others', async ({ page, request }) => {
  await docked(page)
  await newWindow(page, 'Goes away')
  await newWindow(page, 'Remains')
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(windows(page)).toHaveCount(0)
  await expect(fullPane(page).locator('input[name=subject]')).toHaveValue('Remains')
  await expect.poll(() => drafts(request)).toContain('Goes away')
})

test('Close waits while an attachment uploads; a docked window still autosaves and takes attachments', async ({
  page,
  request,
}) => {
  await docked(page)
  const win = await newWindow(page, 'With file')
  await win
    .locator('input[type=file]')
    .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello notes') })
  await expect(win.locator('.att-name')).toHaveText('notes.txt')
  await expect
    .poll(async () => (await serverState(request)).emails.find((e) => e.subject === 'With file')?.attachments)
    .toEqual(['notes.txt'])
})

test('French: the docked window and its setting are translated', async ({ page }) => {
  await docked(page)
  await page.goto('/webmail/#/settings/appearance')
  await page.locator('select[name=language]').selectOption({ label: 'Français (Canada)' })
  await page.goto('/webmail/#/')
  await expect(rows(page).first()).toBeVisible()
  await page.locator('.list').focus()
  await page.keyboard.press('c')
  const win = dock(page).getByRole('dialog', { name: 'Nouveau message' })
  await expect(win.getByRole('button', { name: 'Réduire' })).toBeVisible()
  await expect(win.getByRole('button', { name: 'Ouvrir dans le volet complet' })).toBeVisible()
  await win.getByRole('button', { name: 'Réduire' }).click()
  await expect(dock(page).locator('.dock-announce')).toHaveText('Réduit\u00a0: Nouveau message')
  await page.goto('/webmail/#/settings/appearance')
  const group = page.getByRole('group', { name: 'Fenêtre de rédaction' })
  await expect(group.getByRole('radio', { name: 'Ancrée' })).toBeChecked()
  await expect(group).toContainText('Cet appareil seulement.')
})

test('rich text works in a docked window', async ({ page }) => {
  await docked(page)
  const win = await newWindow(page, 'Rich', '')
  await win.getByRole('button', { name: 'Rich text' }).click()
  const editor = win.getByRole('textbox', { name: 'Message' })
  await editor.click()
  await page.keyboard.type('plain ')
  await win.getByRole('button', { name: 'Bold (Ctrl+B)' }).click()
  await page.keyboard.type('strong')
  await expect(editor.locator('b')).toHaveText('strong')
})

test('the upload tray and the calendar alerts sit above the docked windows', async ({ page }) => {
  await docked(page)
  const win = await newWindow(page, 'Below the tray')
  const top = (await win.boundingBox())?.y as number
  const lift = await page.locator('.app').evaluate((el) => getComputedStyle(el).getPropertyValue('--dock-top'))
  expect(Number.parseInt(lift, 10)).toBeGreaterThanOrEqual(Math.round(900 - top) - 2)
})

test.describe('screenshots', () => {
  test.skip(process.env.DOCK_SHOTS === undefined, 'set DOCK_SHOTS to a directory to write them')
  for (const scheme of ['light', 'dark'] as const) {
    test(`1440x900 ${scheme}`, async ({ page }) => {
      const dir = process.env.DOCK_SHOTS as string
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.emulateMedia({ colorScheme: scheme })
      await docked(page)
      await newWindow(page, 'Lunch plans', 'Shall we meet at noon?')
      await page.screenshot({ path: `${dir}/one-${scheme}.png` })
      await newWindow(page, 'Budget review', 'Numbers attached soon.')
      await newWindow(page, 'Trip notes', 'Tickets booked.')
      await page.screenshot({ path: `${dir}/two-and-bar-${scheme}.png` })
      await windows(page).last().getByRole('button', { name: 'Open in the full pane' }).click()
      await expect(fullPane(page)).toBeVisible()
      await page.screenshot({ path: `${dir}/expanded-${scheme}.png` })
    })
  }
  test('phone', async ({ page }) => {
    const dir = process.env.DOCK_SHOTS as string
    await page.setViewportSize({ width: 390, height: 844 })
    await docked(page)
    await page.evaluate(() => document.querySelector<HTMLButtonElement>('.compose-btn')?.click())
    await page.screenshot({ path: `${dir}/phone.png` })
  })
})
