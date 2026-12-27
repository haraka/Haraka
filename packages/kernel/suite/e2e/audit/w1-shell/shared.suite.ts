import type { Page } from '@playwright/test'
import { subjects } from './helpers.ts'
import { expect, listRows, suiteSignIn, test } from './kit.ts'
import { serverMail } from './seed.ts'
import { BOB, useSuite } from './suite.ts'

const suite = useSuite({
  prepare: async (s) => {
    await s.mailbox('Team notes')
    await s.mail([
      { subject: 'Quarterly plan', box: 'Team notes', at: '2026-11-01T10:00:00Z', seen: false },
      { subject: 'Second plan', box: 'Team notes', at: '2026-11-02T10:00:00Z', seen: false },
      { subject: 'Own inbox mail', at: '2026-11-03T10:00:00Z' },
    ])
  },
})

const folder = (page: Page, name: string) => page.locator(`.folders [data-mailbox="${name}"]`)

/** alice gives bob read-only access to Team notes, through the Share dialog. */
async function shareWithBob(page: Page): Promise<void> {
  await suiteSignIn(page)
  await folder(page, 'Team notes').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Share…', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Share folder “Team notes”' })
  await dialog.getByLabel('Access level').selectOption({ label: 'Can view' })
  await dialog.getByLabel('Find people or groups').fill('bob')
  await dialog.getByRole('button', { name: BOB.username }).click()
  await expect(dialog.getByLabel(`Access for ${BOB.username}`)).toHaveValue('read')
  await dialog.getByRole('button', { name: 'Done' }).click()
}

test('WM-FLD-011: the menu of an own folder offers Share…, which opens the Share dialog of that folder', async ({
  page,
}) => {
  await suiteSignIn(page)
  await folder(page, 'Team notes').click({ button: 'right' })
  const menu = page.getByRole('menu').first()
  await expect(menu).toHaveAccessibleName('Team notes')
  expect(await menu.getByRole('menuitem').allTextContents()).toEqual(
    [
      'Open',
      'Open in new tab',
      'Copy link',
      'New folder inside…',
      'Rename…',
      'Share…',
      'Mark all as read',
      'Delete…',
    ].map((n) => expect.stringContaining(n)),
  )
  await page.getByRole('menuitem', { name: 'Share…', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Share folder “Team notes”' })).toBeVisible()
})

test('WM-FLD-004: the real server refuses a folder name that is taken, and the toast says so', async ({ page }) => {
  await suiteSignIn(page)
  await page.getByRole('button', { name: 'New folder' }).click()
  await page.getByRole('dialog').getByRole('textbox').fill('Team notes')
  await page.getByRole('dialog').getByRole('button', { name: 'Create' }).click()
  const toast = page.getByRole('status')
  await expect(toast).toHaveClass(/error/)
  await expect(toast).not.toContainText(/alreadyExists|invalidProperties/)
  test.info().annotations.push({ type: 'toast', description: (await toast.textContent()) ?? '' })
  await expect(folder(page, 'Team notes')).toHaveCount(1)
})

test('WM-FLD-015: the suite has no mail quota, so the sidebar shows no storage meter', async ({ page }) => {
  await suiteSignIn(page)
  await expect(folder(page, 'Team notes')).toBeVisible()
  await expect(page.locator('.sidebar .quota')).toHaveCount(0)
})

test('WM-ACT-001: in a folder shared read-only the toolbar offers no action; WM-ACT-010: single-key shortcuts do nothing there, global ones work', async ({
  page,
  browser,
}) => {
  await shareWithBob(page)
  const context = await browser.newContext({ baseURL: suite.base })
  try {
    const bob = await context.newPage()
    await suiteSignIn(bob, BOB)
    const group = bob.getByRole('region', { name: 'alice@suite.test' })
    await group.locator('[data-shared="Team notes"] .folder-link').click()
    await expect(listRows(bob)).toHaveCount(2)
    await test.step('WM-ACT-001: no toolbar button for a folder the owner shares read-only', async () => {
      await listRows(bob).first().getByRole('button', { name: 'Select' }).click()
      const bar = bob.getByRole('toolbar', { name: 'Actions' })
      await expect(bar.locator('.sel-count')).toHaveText('1 selected')
      for (const name of ['Archive', 'Delete', 'Spam', 'Move to', 'Flag'])
        await expect(bar.getByRole('button', { name })).toHaveCount(0)
      // the Can view level includes the right to set seen (IMAP rights lrs), so reading state stays in reach
      await expect(bar.getByRole('button', { name: /^Mark (read|unread)/ })).toBeVisible()
      await expect(bar.getByRole('button', { name: 'Mark all as read' }).first()).toBeVisible()
      await expect(bar.getByRole('button', { name: 'Clear' })).toBeVisible()
      await listRows(bob).first().hover()
      await expect(listRows(bob).first().locator('.row-act')).toHaveAttribute('aria-label', /^Mark (read|unread)$/)
      await expect(listRows(bob).first().locator('.row-act')).toHaveCount(1)
      await bob.keyboard.press('Escape')
    })
    await test.step('WM-ACT-010: e, y, #, Delete, s, !, m, Shift+I, Shift+U change nothing', async () => {
      await bob.keyboard.press('j')
      await expect(listRows(bob).first()).toHaveClass(/cursor/)
      for (const key of ['e', 'y', '#', 'Delete', 's', '!', 'Shift+I', 'Shift+U', 'z']) await bob.keyboard.press(key)
      await bob.keyboard.press('m')
      await expect(bob.getByRole('dialog')).toHaveCount(0)
      await expect(bob.getByRole('status')).toHaveCount(0)
      await expect(listRows(bob)).toHaveCount(2)
      const mail = await serverMail(suite)
      expect(mail['Quarterly plan']).toEqual({ boxes: ['Team notes'], keywords: [] })
      expect(mail['Second plan']).toEqual({ boxes: ['Team notes'], keywords: [] })
    })
    await test.step('WM-ACT-010: Shift+C marks the shared folder read, as the owner allows', async () => {
      await bob.keyboard.press('Shift+C')
      await expect(bob.getByRole('status')).toContainText('Marked 2 messages in Team notes read')
      await bob.reload()
      await expect(listRows(bob).first()).toBeVisible()
      await expect(bob.locator('.row.unread')).toHaveCount(0)
      // the seen state of a shared folder is bob's own: alice's copy stays unread
      expect((await serverMail(suite))['Quarterly plan']?.keywords).toEqual([])
    })
    await test.step('WM-ACT-010: the global shortcuts still work in a shared account', async () => {
      await bob.keyboard.press('?')
      await expect(bob.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible()
      await bob.keyboard.press('Escape')
      await bob.keyboard.press('/')
      await expect(bob.getByLabel('Search mail')).toBeFocused()
      await bob.keyboard.press('Escape')
      await bob.getByLabel('Search mail').blur()
      await bob.keyboard.press('g')
      await bob.keyboard.press('i')
      await expect(bob).toHaveURL(/#\/mailbox\/[^/]+$/)
      await expect(bob).not.toHaveURL(/#\/account\//)
      expect(await subjects(bob)).toEqual([])
    })
  } finally {
    await context.close()
  }
})
