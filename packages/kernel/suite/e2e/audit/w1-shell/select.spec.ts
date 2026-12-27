import type { Page } from '@playwright/test'
import { reset } from '../../webmail/support.ts'
import { useFake } from './fake.ts'
import { deliver, listActions, rowOf, signIn, stored, subjects, toast } from './helpers.ts'
import { evidence, expect, fakeLogin, listRows, test } from './kit.ts'

useFake()

test.beforeEach(({ request }) => reset(request))

const selected = (page: Page) => page.locator('.row.selected .subject').allTextContents()

test('WM-SEL-001: a click puts the cursor on that conversation, and j and k move it from there', async ({ page }) => {
  await fakeLogin(page)
  await page.getByRole('button', { name: 'Show the reading pane' }).click()
  const all = await subjects(page)
  await listRows(page).nth(3).click()
  await expect(listRows(page).nth(3)).toHaveClass(/cursor/)
  await expect(page.locator('.row.cursor')).toHaveCount(1)
  await expect(page.locator('.thread-subject')).toHaveText(all[3] as string)
  // a plain click leaves nothing selected: the click is the cursor, and the open conversation is its target
  await expect(page.locator('.row.selected')).toHaveCount(0)
  await page.keyboard.press('j')
  await expect(listRows(page).nth(4)).toHaveClass(/cursor/)
  await expect(page.locator('.thread-subject')).toHaveText(all[4] as string)
  await page.keyboard.press('k')
  await page.keyboard.press('k')
  await expect(listRows(page).nth(2)).toHaveClass(/cursor/)
  await expect(page.locator('.row.cursor')).toHaveCount(1)
  await listRows(page).nth(7).click()
  await expect(page.locator('.row.cursor')).toHaveCount(1)
  await expect(listRows(page).nth(7)).toHaveClass(/cursor/)
})

test('WM-SEL-002: the toolbar counts the selection and offers Clear; Escape clears; actions act on the selection, else on the open conversation or the cursor', async ({
  page,
  request,
}) => {
  await fakeLogin(page)
  const bar = page.getByRole('toolbar', { name: 'Actions' })
  await expect(page.locator('.sel-count')).toHaveCount(0)
  await expect(bar.getByRole('button', { name: 'Clear' })).toHaveCount(0)
  const all = await subjects(page)
  for (const i of [1, 2]) await listRows(page).nth(i).getByRole('button', { name: 'Select' }).click()
  await expect(page.locator('.sel-count')).toHaveText('2 selected')
  // the cursor is on a third row: the action still takes the two selected
  await page.keyboard.press('j')
  await page.keyboard.press('j')
  await page.keyboard.press('j')
  await bar.getByRole('button', { name: /^Flag/ }).click()
  await expect(toast(page)).toContainText('Flagged 2 conversations')
  await expect.poll(async () => (await selected(page)).sort()).toEqual([all[1], all[2]].sort())
  await bar.getByRole('button', { name: 'Clear' }).click()
  await expect(page.locator('.sel-count')).toHaveCount(0)
  await expect(page.locator('.row.selected')).toHaveCount(0)

  await listRows(page).nth(4).getByRole('button', { name: 'Select' }).click()
  await page.keyboard.press('Escape')
  await expect(page.locator('.sel-count')).toHaveCount(0)

  // nothing selected: the action takes the open conversation
  await listRows(page).nth(5).click()
  await expect(page.locator('.thread-subject')).toHaveText(all[5] as string)
  await page.getByRole('toolbar', { name: 'Conversation actions' }).getByRole('button', { name: 'Archive' }).click()
  await expect(toast(page)).toContainText('Archived 1 conversation')
  expect((await stored(request)).find((e) => e.subject === all[5])?.mailboxes).toContain('Archive')
})

test('WM-SEL-004: x toggles the cursor row, * then a selects every loaded row, Shift+Down and Shift+Up extend from the cursor', async ({
  page,
}) => {
  await fakeLogin(page)
  const all = await subjects(page)
  await page.keyboard.press('j')
  await page.keyboard.press('j')
  await page.keyboard.press('x')
  await expect(page.locator('.sel-count')).toHaveText('1 selected')
  await expect.poll(() => selected(page)).toEqual([all[1]])
  await page.keyboard.press('x')
  await expect(page.locator('.sel-count')).toHaveCount(0)

  await page.keyboard.press('Escape')
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Shift+ArrowDown')
  await expect(page.locator('.sel-count')).toHaveText('3 selected')
  await expect.poll(() => selected(page)).toEqual([all[1], all[2], all[3]])
  await page.keyboard.press('Shift+ArrowUp')
  await expect(page.locator('.sel-count')).toHaveText('2 selected')
  await page.keyboard.press('Escape')

  await page.keyboard.press('*')
  await page.keyboard.press('a')
  const total = ((await page.locator('.count-pill').textContent()) as string).split(' of ')[1]
  await expect(page.locator('.sel-count')).toHaveText(`${total} selected`)
  await page.keyboard.press('Escape')
  await expect(page.locator('.sel-count')).toHaveCount(0)
  // the * waits for an a: another key drops it, and the a that follows is Reply all
  await page.keyboard.press('*')
  await page.keyboard.press('j')
  await page.keyboard.press('a')
  await expect(page.locator('.sel-count')).toHaveCount(0)
  // that a was the Reply all key, not the second half of * a
  await expect(page.getByRole('region', { name: 'Compose' }).locator('input[name=subject]')).toHaveValue(/^Re: /)
})

async function threeSelected(page: Page, request: Parameters<typeof deliver>[0]): Promise<void> {
  await reset(request, 0)
  for (const [i, subject] of ['One', 'Two', 'Three', 'Four'].entries())
    await deliver(request, {
      subject,
      from: 'Ann A',
      fromEmail: 'ann@zoo.example',
      read: true,
      at: `2026-11-28T1${i}:00:00Z`,
    })
  await signIn(page)
  await expect
    .poll(async () => ((await (await request.get('/__test/state')).json()) as { pushStreams: number }).pushStreams)
    .toBeGreaterThan(0)
  for (const s of ['Three', 'Two', 'One']) await rowOf(page, s).getByRole('button', { name: 'Select' }).click()
  await expect(page.locator('.sel-count')).toHaveText('3 selected')
}

test('WM-SEL-006: a delivery leaves the selection alone, a row button drops its row from it, and a new view clears it', async ({
  page,
  request,
}) => {
  await threeSelected(page, request)
  await deliver(request, { subject: 'Newcomer', from: 'Bo B', fromEmail: 'bo@zoo.example' })
  await expect(listRows(page).first().locator('.subject')).toHaveText('Newcomer')
  await expect(page.locator('.sel-count')).toHaveText('3 selected')
  await expect.poll(() => selected(page)).toEqual(['Three', 'Two', 'One'])

  await rowOf(page, 'Three').hover()
  await rowOf(page, 'Three').getByRole('button', { name: 'Delete' }).click()
  await expect(page.locator('.sel-count')).toHaveText('2 selected')
  await expect.poll(() => selected(page)).toEqual(['Two', 'One'])

  await page.getByRole('tab', { name: 'Unread' }).click()
  await expect(page.locator('.sel-count')).toHaveCount(0)
  await page.getByRole('tab', { name: 'All' }).click()
  await rowOf(page, 'One').getByRole('button', { name: 'Select' }).click()
  await listActions(page).click()
  await page.getByRole('menuitem', { name: 'Sort' }).click()
  await page.getByRole('menuitemcheckbox', { name: 'Oldest first' }).click()
  await expect(page.locator('.sel-count')).toHaveCount(0)
})

test('WM-SEL-006: a selected conversation that another window archives is dropped from the selection', async ({
  page,
  request,
  context,
}) => {
  test.fail(true, 'BUG w1-shell-61: a conversation that leaves the list by a push stays counted in the selection')
  await threeSelected(page, request)
  const other = await context.newPage()
  await other.goto('/webmail/')
  await expect(other.locator('.app[data-status=ready]')).toBeAttached()
  await rowOf(other, 'Two').click({ button: 'right' })
  await other.getByRole('menuitem', { name: 'Archive', exact: true }).click()
  await expect(rowOf(page, 'Two')).toHaveCount(0)
  await evidence(page, 'w1-shell-61')
  await expect(page.locator('.sel-count')).toHaveText('2 selected')
  await expect.poll(() => selected(page)).toEqual(['Three', 'One'])
})
