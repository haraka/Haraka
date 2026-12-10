import { expect, type Page, test } from '@playwright/test'
import { ALICE } from '../suite/global-setup.ts'

test.describe.configure({ mode: 'serial' })

const OUT = new URL('../../test-results/shots/', import.meta.url).pathname
const shot = (page: Page, name: string) => page.screenshot({ path: `${OUT}${name}.png` })

async function login(page: Page, hash = ''): Promise<void> {
  await page.goto(`/webmail/${hash}`)
  await page.getByLabel('Email address').fill(ALICE.username)
  await page.getByLabel('Password').fill(ALICE.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

test('context menus', async ({ page }) => {
  await login(page)
  await expect(page.locator('.row:not(.placeholder)').first()).toBeVisible()
  const row = page.locator('.row', { hasText: 'Suite message 27' })
  const box = (await row.boundingBox()) as { x: number; y: number }
  await page.mouse.click(box.x + 180, box.y + 30, { button: 'right' })
  await page.getByRole('menuitem', { name: 'Move to', exact: true }).hover()
  await shot(page, 'step1-row-menu')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await row.click()
  await page
    .locator('.message-head')
    .last()
    .click({ button: 'right', position: { x: 90, y: 16 } })
  await shot(page, 'step1-sender-menu')
  await page.keyboard.press('Escape')
  await page.goto('/webmail/#/calendar/week/2026-12-14')
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  await page.locator('.cal-item').first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Colour', exact: true }).hover()
  await shot(page, 'step1-calendar-menu')
})

test('app shell', async ({ page }) => {
  await login(page)
  await expect(page.locator('.row:not(.placeholder)').first()).toBeVisible()
  await shot(page, 'step2-mail')
  await page.getByRole('button', { name: /^Account / }).click()
  await page.getByRole('menuitem', { name: 'Appearance' }).hover()
  await shot(page, 'step2-account-menu')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await page.getByRole('tab', { name: 'Contacts' }).click()
  await expect(page.getByLabel('Search contacts')).toBeVisible()
  await shot(page, 'step2-contacts')
  await page.setViewportSize({ width: 900, height: 800 })
  await page.getByRole('tab', { name: 'Mail' }).click({ force: true })
  await page.goto('/webmail/#/')
  await expect(page.locator('.row:not(.placeholder)').first()).toBeVisible()
  await shot(page, 'step2-narrow')
})

test('mail', async ({ page }) => {
  await login(page)
  await expect(page.locator('.row:not(.placeholder)').first()).toBeVisible()
  await shot(page, 'step3-list')
  await page.locator('.row', { hasText: 'Suite message 27' }).click()
  await page.locator('.message.expanded').getByRole('button', { name: 'Details' }).click()
  await shot(page, 'step3-reading')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Sort' }).hover()
  await shot(page, 'step3-actions-menu')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await page.keyboard.press('c')
  await expect(page.getByRole('region', { name: 'Compose' })).toBeVisible()
  await page.getByRole('button', { name: 'Send later' }).click()
  await shot(page, 'step3-compose')
  await page.keyboard.press('Escape')
})

test('calendar', async ({ page }) => {
  await login(page, '#/calendar')
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  for (const [title, hour] of [
    ['Design review', '10:00'],
    ['Lunch with Carol', '12:30'],
  ] as const) {
    await page.getByRole('button', { name: 'New event' }).click()
    const dialog = page.getByRole('dialog', { name: 'New event' })
    await dialog.getByLabel('Title').fill(title)
    await dialog.getByLabel('Start time').fill(hour)
    await dialog.getByLabel('End time').fill(hour.replace(/^(\d+)/, (h) => String(Number(h) + 1)))
    await dialog.getByLabel('Location').fill('Room 4')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toBeHidden()
  }
  await shot(page, 'step4-week')
  await page.locator('.event-box[data-event="Design review"]').click()
  await shot(page, 'step4-popover')
  await page.keyboard.press('Escape')
  await page.keyboard.press('m')
  await shot(page, 'step4-month')
})

test('contacts', async ({ page }) => {
  await login(page, '#/contacts')
  await expect(page.locator('.contacts-list[data-status=ready]')).toBeVisible()
  for (const [given, surname, email, phone] of [
    ['Bob', 'Builder', 'bob@suite.test', '+44 20 7946 0001'],
    ['Carol', 'Danvers', 'carol@example.org', '+44 20 7946 0002'],
    ['Dave', 'Lister', 'dave@example.net', ''],
    ['Ann', 'Archer', 'ann@example.org', ''],
  ] as const) {
    await page.keyboard.press('c')
    const form = page.getByRole('form', { name: 'Edit contact' })
    await form.getByLabel('First name').fill(given)
    await form.getByLabel('Last name').fill(surname)
    await form.getByRole('button', { name: 'Add email' }).click()
    await form.getByLabel('Email 1', { exact: true }).fill(email)
    if (phone) {
      await form.getByRole('button', { name: 'Add phone' }).click()
      await form.getByLabel('Phone 1', { exact: true }).fill(phone)
    }
    await form.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByRole('article', { name: `${given} ${surname}` })).toBeVisible()
  }
  await page.locator('.card-row', { hasText: 'Carol Danvers' }).click()
  const vip = page.getByRole('article', { name: 'Carol Danvers' }).getByRole('button', { name: 'VIP' })
  await vip.click()
  await expect(vip).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.card-row', { hasText: 'Carol Danvers' }).getByRole('img', { name: 'VIP' })).toBeVisible()
  await expect(
    page.getByRole('region', { name: 'Mail with Carol Danvers' }).getByRole('listitem').first(),
  ).toBeVisible()
  await shot(page, 'step5-contacts')
})

test('dark and narrow', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await login(page)
  await expect(page.locator('.row:not(.placeholder)').first()).toBeVisible()
  await page.locator('.row', { hasText: 'Suite message 26' }).click({ button: 'right' })
  await shot(page, 'step6-dark-menu')
  await page.keyboard.press('Escape')
  await page.goto('/webmail/#/calendar')
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  await shot(page, 'step6-dark-calendar')
  await page.emulateMedia({ colorScheme: 'light' })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/webmail/#/')
  await expect(page.locator('.row:not(.placeholder)').first()).toBeVisible()
  await expect(page.locator('.rail')).not.toBeInViewport()
  await shot(page, 'step6-phone-list')
  await page.getByRole('button', { name: 'Folders' }).click()
  await expect(page.locator('.sidebar')).toBeInViewport()
  // the drawer slides in
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)))
  await shot(page, 'step6-phone-drawer')
})
