import type { Locator, Page } from '@playwright/test'
import { ALICE, expect, signIn, test } from './support.ts'

test.use({ serviceWorkers: 'block' })

type Rows = [keys: string, label: string][]

const MAIL: Rows = [
  ['j', 'Next conversation'],
  ['k', 'Previous conversation'],
  ['o / Enter', 'Open conversation'],
  ['u / Esc', 'Back to the list'],
  ['r', 'Reply'],
  ['a', 'Reply all'],
  ['f', 'Forward'],
  ['e / y', 'Archive'],
  ['#', 'Delete'],
  ['s', 'Flag or unflag'],
  ['Shift+I', 'Mark read'],
  ['Shift+U', 'Mark unread'],
  ['Shift+C', 'Mark all in the folder as read'],
  ['!', 'Report spam'],
  ['x', 'Select conversation'],
  ['* a', 'Select all'],
  ['Shift+↓ / Shift+↑', 'Extend the selection'],
  ['m', 'Move to folder'],
  ['z', 'Undo'],
  ['/', 'Search'],
  ['c', 'Compose'],
  ['Ctrl+Enter', 'Send (in compose)'],
  ['g i / g d / g s / g a / g t', 'Go to Inbox, Drafts, Sent, Archive, Trash'],
  ['g c / g p / g f', 'Go to Calendar, Contacts, Files'],
  ['?', 'Show shortcuts'],
]
const CALENDAR: Rows = [
  ['t', 'Today'],
  ['n / j / →', 'Next day, week or month'],
  ['p / k / ←', 'Previous day, week or month'],
  ['d / 1', 'Day view'],
  ['w / 2', 'Week view'],
  ['m / 3', 'Month view'],
  ['a / 4', 'Agenda'],
  ['c', 'New event'],
  ['/', 'Search calendar'],
  ['Esc', 'Close the open event'],
]
const CONTACTS: Rows = [
  ['c', 'New contact'],
  ['/', 'Search contacts'],
  ['Esc', 'Close the open contact'],
]
const FILES: Rows = [
  ['j / ↓, k / ↑', 'Move down, up'],
  ['Shift+↓ / Shift+↑', 'Extend the selection'],
  ['x', 'Select the item'],
  ['* a / Ctrl+A', 'Select all'],
  ['o / Enter', 'Open a folder, download a file'],
  ['u', 'Up one folder'],
  ['Esc', 'Clear the selection, close the details'],
  ['i', 'Show or hide the details'],
  ['d', 'Download'],
  ['r / F2', 'Rename'],
  ['m', 'Move to…'],
  ['Shift+C', 'Copy to…'],
  ['c', 'New folder'],
  ['Shift+U', 'Upload files'],
  ['s', 'Share the folder'],
  ['# / Delete', 'Delete'],
  ['Shift+R', 'Restore from Trash'],
  ['z', 'Undo'],
  ['/', 'Filter this folder'],
  ['g t', 'Go to Trash'],
  ['?', 'Show shortcuts'],
]

const table = (page: Page) => page.locator('.settings-body table.shortcuts')

async function group(root: Locator, name: string): Promise<Rows> {
  const body = root.locator('tbody').filter({ has: root.page().getByRole('columnheader', { name, exact: true }) })
  return body
    .locator('tr:has(kbd)')
    .evaluateAll(
      (trs) =>
        trs.map((tr) => [
          (tr.querySelector('kbd')?.textContent ?? '').trim(),
          (tr.querySelectorAll('td')[1]?.textContent ?? '').trim(),
        ]) as Rows,
    )
}

test('WM-SET-017: the Keyboard shortcuts tab is a table of four groups, the same from any screen', async ({ page }) => {
  await signIn(page, ALICE, '#/calendar')
  await page.goto('/webmail/#/settings/shortcuts')
  await expect(table(page)).toBeVisible()
  await expect(table(page).locator('tbody')).toHaveCount(4)
  expect(await table(page).locator('tbody th').allInnerTexts()).toEqual(['MAIL', 'CALENDAR', 'CONTACTS', 'FILES'])
  expect(
    await table(page)
      .locator('tbody th')
      .evaluateAll((e) => e.map((t) => t.textContent)),
  ).toEqual(['Mail', 'Calendar', 'Contacts', 'Files'])
  for (const row of await table(page).locator('tr:has(kbd)').all()) {
    await expect(row.locator('kbd')).toHaveCount(1)
    await expect(row.locator('td').nth(1)).not.toHaveText('')
  }
})

test('WM-SET-018: the Mail group lists the 25 mail shortcuts', async ({ page }) => {
  await signIn(page, ALICE, '#/settings/shortcuts')
  expect(await group(table(page), 'Mail')).toEqual(MAIL)
})

test('WM-SET-019: the Calendar group lists the 10 calendar shortcuts', async ({ page }) => {
  await signIn(page, ALICE, '#/settings/shortcuts')
  expect(await group(table(page), 'Calendar')).toEqual(CALENDAR)
})

test('WM-SET-020: the Contacts group lists the 3 contact shortcuts', async ({ page }) => {
  await signIn(page, ALICE, '#/settings/shortcuts')
  expect(await group(table(page), 'Contacts')).toEqual(CONTACTS)
})

test('WM-SET-021: the Files group lists the 21 files shortcuts', async ({ page }) => {
  await signIn(page, ALICE, '#/settings/shortcuts')
  const files = await group(table(page), 'Files')
  expect(files).toEqual(FILES)
  expect(files.map((r) => r[0]).join(' ')).toMatch(/F2.*Ctrl\+A|Ctrl\+A.*F2/)
})

const dialog = (page: Page) => page.getByRole('dialog', { name: 'Keyboard shortcuts' })

test('WM-SET-022: the ? key opens the shortcuts dialog with the same table and Escape closes it', async ({ page }) => {
  await signIn(page, ALICE)
  await page.keyboard.press('?')
  await expect(dialog(page)).toBeVisible()
  const shown = dialog(page).locator('table.shortcuts')
  expect(await group(shown, 'Mail')).toEqual(MAIL)
  expect(await group(shown, 'Calendar')).toEqual(CALENDAR)
  expect(await group(shown, 'Contacts')).toEqual(CONTACTS)
  expect(await group(shown, 'Files')).toEqual(FILES)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('WM-SET-023: the top-bar help button opens the same dialog', async ({ page }) => {
  await signIn(page, ALICE)
  await page.getByRole('button', { name: 'Keyboard shortcuts', description: 'Keyboard shortcuts (?)' }).click()
  await expect(dialog(page)).toBeVisible()
  expect(await group(dialog(page).locator('table.shortcuts'), 'Mail')).toEqual(MAIL)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('WM-SET-024: the account menu entry Keyboard shortcuts (hint ?) opens the same dialog', async ({ page }) => {
  await signIn(page, ALICE)
  await page.getByRole('button', { name: `Account ${ALICE.username}` }).click()
  const item = page.getByRole('menuitem', { name: /^Keyboard shortcuts/ })
  await expect(item).toContainText('?')
  await item.click()
  await expect(dialog(page)).toBeVisible()
  expect(await group(dialog(page).locator('table.shortcuts'), 'Files')).toEqual(FILES)
})

test('WM-SET-025: in French the tab names the keys as the French keyboard shows them', async ({ page }) => {
  await signIn(page, ALICE, '?lang=fr-CA#/settings/shortcuts')
  const keys = (await table(page).locator('kbd').allInnerTexts()).join(' | ')
  for (const french of ['Échap', 'Entrée', 'Maj+I', 'Ctrl+Entrée']) expect(keys).toContain(french)
  for (const english of ['Enter', 'Esc', 'Shift']) expect(keys).not.toContain(english)
  const mail = await group(table(page), 'Courriel')
  expect(mail[0]?.[0]).toBe('j')
  expect(mail[0]?.[1]).not.toBe('Next conversation')
})
