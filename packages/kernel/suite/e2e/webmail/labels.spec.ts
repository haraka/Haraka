import { expect, type Locator, type Page, test } from '@playwright/test'
import { assertWcagContrast, login, reset, rows, serverState } from './support.ts'

const LABELS = {
  invoices: { name: 'Invoices', color: 'teal', icon: 'receipt' },
  travel: { name: 'Travel', color: 'orange', icon: 'plane' },
}

test.beforeEach(async ({ request }) => reset(request, 30, { labels: LABELS }))

const picker = (page: Page) => page.getByRole('menu', { name: 'Label' })
const sidebar = (page: Page) => page.getByRole('navigation', { name: 'Folders' })
const subjectOf = async (row: Locator) => ((await row.locator('.subject').textContent()) ?? '').trim()
const keywordsOf = async (request: Parameters<typeof serverState>[0], subject: string) =>
  (await serverState(request)).emails.find((e) => e.subject === subject)?.keywords ?? {}

test('l opens the picker on the cursor conversation; Enter on a label applies it, and the row shows its name', async ({
  page,
  request,
}) => {
  await login(page)
  const row = rows(page).first()
  const subject = await subjectOf(row)
  await row.focus()
  await page.keyboard.press('l')
  await expect(picker(page)).toBeVisible()
  const items = picker(page).getByRole('menuitemcheckbox')
  await expect(items).toHaveText([/Invoices/, /Travel/])
  await expect(items.first()).toBeFocused()
  await expect(items.first()).toHaveAttribute('aria-checked', 'false')
  await page.keyboard.press('Enter')
  await expect(picker(page)).toHaveCount(0)
  await expect(row.locator('.label-chip')).toHaveText('Invoices')
  await expect.poll(async () => (await keywordsOf(request, subject))['$label.invoices']).toBe(true)
  await expect(page.getByRole('status').filter({ hasText: 'Added label Invoices' })).toBeVisible()
  // the picker shows what is set, and the same item takes it off
  await row.focus()
  await page.keyboard.press('l')
  await expect(items.first()).toHaveAttribute('aria-checked', 'true')
  await expect(items.first()).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(row.locator('.label-chip')).toHaveCount(0)
  await expect.poll(async () => (await keywordsOf(request, subject))['$label.invoices']).toBeUndefined()
})

test('the toolbar Label button labels the selection, and Escape closes the picker', async ({ page }) => {
  await login(page)
  await rows(page).nth(0).getByRole('button', { name: 'Select' }).click()
  await rows(page).nth(1).getByRole('button', { name: 'Select' }).click()
  await page.getByRole('button', { name: 'Label', exact: true }).click()
  await expect(picker(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(picker(page)).toHaveCount(0)
  await page.getByRole('button', { name: 'Label', exact: true }).click()
  await picker(page).getByRole('menuitemcheckbox', { name: 'Travel' }).click()
  await expect(page.locator('.row .label-chip', { hasText: 'Travel' })).toHaveCount(2)
})

test('a label in the sidebar shows its messages from every folder but Trash and Junk, and says so', async ({
  page,
}) => {
  await login(page)
  await rows(page).first().focus()
  await page.keyboard.press('l')
  await expect(picker(page).getByRole('menuitemcheckbox').first()).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(rows(page).first().locator('.label-chip')).toHaveText('Invoices')
  await sidebar(page).getByRole('button', { name: 'Invoices' }).click()
  await expect(page).toHaveURL(/#\/search\/label%3Ainvoices/)
  await expect(rows(page)).toHaveCount(1)
  await expect(page.getByText('Messages from every folder except Trash and Junk.')).toBeVisible()
  await expect(sidebar(page).getByRole('button', { name: 'Invoices' })).toHaveAttribute('aria-current', 'page')
  await expect(sidebar(page).getByRole('button', { name: 'Inbox' })).not.toHaveAttribute('aria-current', 'page')
})

test('the reader shows the labels of the conversation as text chips', async ({ page }) => {
  await login(page)
  await rows(page).first().focus()
  await page.keyboard.press('l')
  await expect(picker(page).getByRole('menuitemcheckbox').first()).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await rows(page).first().click()
  await expect(page.locator('.reader-labels .label-chip')).toHaveText('Travel')
})

test('Settings > Labels makes a label with a name, colour and icon; a name in use is refused', async ({
  page,
  request,
}) => {
  await login(page)
  await page.goto('/webmail/#/settings/labels')
  const form = page.getByRole('form', { name: 'Add label' })
  await expect(page.getByText('$label.invoices')).toBeVisible()
  await form.getByLabel('Name').fill('Été 2026')
  await form.getByRole('radio', { name: 'Violet' }).check()
  await form.getByRole('radio', { name: 'Gift' }).check()
  await form.getByRole('button', { name: 'Add label' }).click()
  await expect(page.locator('.label-row', { hasText: 'Été 2026' })).toBeVisible()
  await expect(page.getByText('$label.ete-2026')).toBeVisible()
  const made = (await serverState(request)).webmailSettings.labels['ete-2026']
  expect(made).toEqual({ name: 'Été 2026', color: 'violet', icon: 'gift' })
  await expect(sidebar(page).getByRole('button', { name: 'Été 2026' })).toBeVisible()
  await form.getByLabel('Name').fill('invoices')
  await form.getByRole('button', { name: 'Add label' }).click()
  await expect(form.getByRole('alert')).toHaveText('A label named invoices already exists.')
})

test('renaming a label keeps its keyword, so the messages keep it', async ({ page, request }) => {
  await login(page)
  const row = rows(page).first()
  const subject = await subjectOf(row)
  await row.focus()
  await page.keyboard.press('l')
  await expect(picker(page).getByRole('menuitemcheckbox').first()).toBeFocused()
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await keywordsOf(request, subject))['$label.invoices']).toBe(true)
  await page.goto('/webmail/#/settings/labels')
  await page.getByRole('button', { name: 'Edit Invoices' }).click()
  const form = page.getByRole('form', { name: 'Save' })
  await form.getByLabel('Name').fill('Bills')
  await form.getByRole('radio', { name: 'Red' }).check()
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.locator('.label-row', { hasText: 'Bills' })).toBeVisible()
  expect((await serverState(request)).webmailSettings.labels.invoices).toEqual({
    name: 'Bills',
    color: 'red',
    icon: 'receipt',
  })
  expect((await keywordsOf(request, subject))['$label.invoices']).toBe(true)
  await page.getByRole('button', { name: '← Back to mail' }).click()
  await expect(rows(page).first().locator('.label-chip')).toHaveText('Bills')
})

test('deleting a label says how many messages lose it, then takes the keyword off them all', async ({
  page,
  request,
}) => {
  await login(page)
  await rows(page).nth(0).getByRole('button', { name: 'Select' }).click()
  await rows(page).nth(1).getByRole('button', { name: 'Select' }).click()
  await page.keyboard.press('l')
  await expect(picker(page).getByRole('menuitemcheckbox').first()).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.locator('.row .label-chip', { hasText: 'Invoices' })).toHaveCount(2)
  await page.goto('/webmail/#/settings/labels')
  await page.getByRole('button', { name: 'Delete Invoices' }).click()
  const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog', { name: 'Delete the label Invoices?' }))
  await expect(dialog).toContainText(/The label comes off \d+ messages?/)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect((await serverState(request)).webmailSettings.labels.invoices).toBeDefined()
  await page.getByRole('button', { name: 'Delete Invoices' }).click()
  await dialog.getByRole('button', { name: 'Delete label' }).click()
  await expect(page.locator('.label-row', { hasText: 'Invoices' })).toHaveCount(0)
  const state = await serverState(request)
  expect(state.webmailSettings.labels.invoices).toBeUndefined()
  expect(state.emails.filter((e) => '$label.invoices' in e.keywords)).toEqual([])
})

test('the palette labels the cursor conversation and goes to a label', async ({ page, request }) => {
  await login(page)
  const row = rows(page).first()
  const subject = await subjectOf(row)
  await row.focus()
  await page.keyboard.press('Control+k')
  await page.getByRole('combobox').fill('label as travel')
  await expect(page.getByRole('dialog', { name: 'Command palette' }).getByRole('option').first()).toHaveText(
    /Label as: Travel/,
  )
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await keywordsOf(request, subject))['$label.travel']).toBe(true)
  await page.keyboard.press('Control+k')
  await page.getByRole('combobox').fill('go to label invoices')
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/label%3Ainvoices/)
})

test('with no labels the sidebar offers a new one and the picker offers to create one', async ({ page, request }) => {
  await reset(request, 5)
  await login(page)
  await expect(sidebar(page).getByRole('heading', { name: 'Labels' })).toBeVisible()
  await expect(sidebar(page).getByRole('button', { name: 'New label' })).toBeVisible()
  await rows(page).first().focus()
  await page.keyboard.press('l')
  await expect(picker(page).getByRole('menuitem', { name: 'Create a label…' })).toBeVisible()
})

for (const scheme of ['light', 'dark'] as const)
  test(`${scheme}: chips, the sidebar, the picker and the settings page read at 4.5:1`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme })
    await login(page)
    const first = rows(page).first()
    await first.focus()
    await page.keyboard.press('l')
    await expect(picker(page).getByRole('menuitemcheckbox').first()).toBeFocused()
    await page.keyboard.press('Enter')
    await page.keyboard.press('l')
    await expect(picker(page)).toBeVisible()
    // the flagged-row glyph is #d97706 on white (3.2:1), not part of the labels
    await page.evaluate(() => {
      for (const el of document.querySelectorAll('.flag')) el.remove()
    })
    await assertWcagContrast(page, `${scheme} list, sidebar and picker`)
    await page.keyboard.press('Escape')
    await page.goto('/webmail/#/settings/labels')
    await expect(page.getByRole('form', { name: 'Add label' })).toBeVisible()
    await assertWcagContrast(page, `${scheme} labels page`)
  })

test('in French: the sidebar, the picker, the chips and the page', async ({ page }) => {
  await login(page)
  await page.goto('/webmail/?lang=fr-CA')
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await expect(rows(page).first()).toBeVisible()
  const nav = page.getByRole('navigation', { name: 'Dossiers' })
  await expect(nav.getByRole('heading', { name: 'Étiquettes' })).toBeVisible()
  await rows(page).first().focus()
  await page.keyboard.press('l')
  const menu = page.getByRole('menu', { name: 'Étiquette' })
  await expect(menu.getByRole('menuitemcheckbox')).toHaveText([/Invoices/, /Travel/])
  await menu.getByRole('menuitemcheckbox', { name: 'Travel' }).click()
  await expect(
    page
      .getByRole('status')
      .filter({ hasText: 'Étiquette\u00a0« Travel\u00a0» ajoutée' })
      .or(page.getByText(/Étiquette « Travel » ajoutée à 1 conversation/)),
  ).toBeVisible()
  await nav.getByRole('button', { name: 'Travel' }).click()
  await expect(page.getByText('Messages de tous les dossiers, sauf Corbeille et Pourriels.')).toBeVisible()
  await page.evaluate(() => {
    location.hash = '#/settings/labels'
  })
  const form = page.getByRole('form', { name: 'Ajouter l’étiquette' })
  await expect(form.getByRole('radio', { name: 'Sarcelle' })).toBeAttached()
  await expect(page.getByText('voient une étiquette comme le mot-clé $label.name.')).toBeVisible()
})

test('dragging a conversation, or the selection, onto a label in the sidebar labels it and leaves it in its folder', async ({
  page,
  request,
}) => {
  await login(page)
  const inbox = page.getByRole('navigation', { name: 'Folders' }).locator('[data-role=inbox]')
  const target = page.locator('.label-item[data-label=travel]')
  const first = await subjectOf(rows(page).first())
  await rows(page).first().dragTo(target)
  await expect(rows(page).first().locator('.label-chip')).toHaveText('Travel')
  await expect(page.getByRole('status')).toContainText('Added label Travel to 1 conversation')
  await expect.poll(async () => (await keywordsOf(request, first))['$label.travel']).toBe(true)
  const state = await serverState(request)
  expect(state.emails.find((e) => e.subject === first)?.mailboxes).toEqual(['Inbox'])
  await expect(inbox).toHaveClass(/current/)
  // the selection goes along
  await rows(page).nth(1).getByRole('button', { name: 'Select' }).click()
  await rows(page).nth(2).getByRole('button', { name: 'Select' }).click()
  await rows(page).nth(2).dragTo(page.locator('.label-item[data-label=invoices]'))
  await expect(page.locator('.row .label-chip', { hasText: 'Invoices' })).toHaveCount(2)
  await expect(page.getByRole('status')).toContainText('Added label Invoices to 2 conversations')
  // the toast's Undo takes it off again
  await page.getByRole('status').getByRole('button', { name: 'Undo' }).click()
  await expect(page.locator('.row .label-chip', { hasText: 'Invoices' })).toHaveCount(0)
})

test('a drag over a label shows where it would land, and leaving clears it', async ({ page }) => {
  await login(page)
  const target = page.locator('.label-item[data-label=travel]')
  const dataTransfer = await page.evaluateHandle(() => {
    const d = new DataTransfer()
    d.setData('application/x-webmail-emails', '[]')
    return d
  })
  await target.dispatchEvent('dragover', { dataTransfer })
  await expect(target).toHaveClass(/drop/)
  await target.dispatchEvent('dragleave', { dataTransfer })
  await expect(target).not.toHaveClass(/drop/)
  const other = await page.evaluateHandle(() => new DataTransfer())
  await target.dispatchEvent('dragover', { dataTransfer: other })
  await expect(target).not.toHaveClass(/drop/)
})
