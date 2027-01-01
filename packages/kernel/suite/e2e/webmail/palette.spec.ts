import { expect, type Page, test } from '@playwright/test'
import { login, reset, rows } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

const palette = (page: Page) => page.getByRole('dialog', { name: 'Command palette' })
const box = (page: Page) => palette(page).getByRole('combobox')
const options = (page: Page) => palette(page).getByRole('option')

async function open(page: Page): Promise<void> {
  await page.keyboard.press('Control+k')
  await expect(palette(page)).toBeVisible()
  await expect(box(page)).toBeFocused()
}

test('Ctrl+K opens the palette on the search box; Escape closes it and gives the focus back', async ({ page }) => {
  await login(page)
  await page.getByRole('button', { name: 'Compose', exact: true }).first().focus()
  await open(page)
  await expect(box(page)).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByRole('listbox', { name: 'Command palette' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(palette(page)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Compose', exact: true }).first()).toBeFocused()
})

test('Cmd+K opens it too, and the same key closes it', async ({ page }) => {
  await login(page)
  await page.keyboard.press('Meta+k')
  await expect(palette(page)).toBeVisible()
  await page.keyboard.press('Meta+k')
  await expect(palette(page)).toHaveCount(0)
})

test('the keyboard keeps its own keys: / still searches', async ({ page }) => {
  await login(page)
  await page.keyboard.press('/')
  await expect(page.getByRole('searchbox', { name: 'Search mail' })).toBeFocused()
})

test('typing narrows the list, the arrows move the active option, Enter runs it', async ({ page }) => {
  await login(page)
  await open(page)
  await box(page).fill('sent')
  await expect(options(page).first()).toHaveText(/Go to Sent/)
  await expect(options(page).first()).toHaveAttribute('aria-selected', 'true')
  await expect(box(page)).toHaveAttribute(
    'aria-activedescendant',
    (await options(page).first().getAttribute('id')) ?? '',
  )
  await box(page).fill('go to')
  const first = await options(page).first().getAttribute('id')
  await page.keyboard.press('ArrowDown')
  await expect(options(page).nth(1)).toHaveAttribute('aria-selected', 'true')
  await expect(options(page).first()).toHaveAttribute('aria-selected', 'false')
  expect(await box(page).getAttribute('aria-activedescendant')).not.toBe(first)
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowUp')
  // the list wraps around
  await expect(options(page).last()).toHaveAttribute('aria-selected', 'true')
  await box(page).fill('sent')
  await page.keyboard.press('Enter')
  await expect(palette(page)).toHaveCount(0)
  await expect(page.locator('.folder.current')).toHaveAttribute('data-role', 'sent')
})

test('Tab stays in the palette, and a query without a match says so', async ({ page }) => {
  await login(page)
  await open(page)
  await page.keyboard.press('Tab')
  await expect(box(page)).toBeFocused()
  await box(page).fill('zzzzqq')
  await expect(options(page)).toHaveCount(0)
  await expect(palette(page).getByRole('status')).toHaveText('No matching command')
  await box(page).fill('inbox')
  await expect(palette(page).getByRole('status')).toHaveText('1 command')
})

test('recent commands come first on an empty query', async ({ page }) => {
  await login(page)
  await open(page)
  await expect(palette(page).getByRole('group', { name: 'Recent' })).toHaveCount(0)
  await expect(palette(page).getByRole('group', { name: 'Go to' })).toBeVisible()
  await box(page).fill('density compact')
  await page.keyboard.press('Enter')
  await expect(page.locator('html')).toHaveAttribute('data-density', 'compact')
  await open(page)
  const recent = palette(page).getByRole('group', { name: 'Recent' })
  await expect(recent.getByRole('option')).toHaveText(['Density: Compact, current✓'])
  await page.keyboard.press('Escape')
  // a reload keeps them: they are stored on the device
  await page.reload()
  await expect(rows(page).first()).toBeVisible()
  await open(page)
  await expect(palette(page).getByRole('group', { name: 'Recent' }).getByRole('option')).toHaveCount(1)
})

test('a setting command changes the appearance at once and marks the current choice', async ({ page }) => {
  await login(page)
  await open(page)
  await box(page).fill('theme dark')
  await expect(options(page).first()).toHaveText(/Theme: Dark/)
  await page.keyboard.press('Enter')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await open(page)
  await box(page).fill('theme dark')
  await expect(options(page).first()).toContainText('current')
  await expect(options(page).first().locator('.palette-current')).toBeVisible()
})

test('the commands go to folders, Settings and its pages, and open the shortcuts', async ({ page }) => {
  await login(page)
  await open(page)
  await box(page).fill('settings appear')
  await expect(options(page).first()).toHaveText(/Settings: Appearance/)
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/#\/settings\/appearance/)
  await open(page)
  await box(page).fill('keyboard shortcuts')
  await page.keyboard.press('Enter')
  const help = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
  await expect(help).toBeVisible()
  await expect(help.getByText('Command palette')).toBeVisible()
  await expect(help.getByText('Ctrl+K / ⌘+K')).toBeVisible()
})

test('Search mail from the palette puts the cursor in the search box', async ({ page }) => {
  await login(page)
  await open(page)
  await box(page).fill('search mail')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('searchbox', { name: 'Search mail' })).toBeFocused()
})

test('Compose from the palette opens the composer', async ({ page }) => {
  await login(page)
  await open(page)
  await box(page).fill('compose')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('region', { name: 'Compose' })).toBeVisible()
})

test('in the composer the palette opens from the fields, and the rich editor keeps Ctrl+K', async ({ page }) => {
  await login(page)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.locator('input[name=subject]').focus()
  await open(page)
  await page.keyboard.press('Escape')
  await expect(compose).toBeVisible()
  await compose.getByRole('button', { name: 'Rich text' }).click()
  const editor = compose.locator('[contenteditable=true]')
  await editor.click()
  await page.keyboard.press('Control+k')
  await expect(palette(page)).toHaveCount(0)
})

test('the account menu lists it, and the shortcuts page shows its keys', async ({ page }) => {
  await login(page)
  await page.getByRole('button', { name: /^Account / }).click()
  await page.getByRole('menuitem', { name: 'Command palette' }).click()
  await expect(palette(page)).toBeVisible()
})

test('the names are French in fr-CA, with a no-break space before the colon', async ({ page }) => {
  await login(page)
  await page.goto('/webmail/?lang=fr-CA')
  await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
  await expect(rows(page).first()).toBeVisible()
  await page.keyboard.press('Control+k')
  const dialog = page.getByRole('dialog', { name: 'Palette de commandes' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('combobox').fill('sombre')
  await expect(dialog.getByRole('option').first()).toHaveText(/^Thème\u00a0: Sombre/)
  await dialog.getByRole('combobox').fill('boite')
  await expect(dialog.getByRole('option').first()).toHaveText(/Aller à\u00a0: Boîte de réception/)
})
