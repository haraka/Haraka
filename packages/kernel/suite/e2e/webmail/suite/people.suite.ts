import { expect, type Page, test } from '@playwright/test'
import { daysAhead } from '../../../test/webmail/support/suite-dates.ts'
import { answerConfirm } from '../dialog.ts'
import { ALICE } from './global-setup.ts'

test.describe.configure({ mode: 'serial' })
test.use({ timezoneId: 'Europe/London', locale: 'en-GB' })

async function login(page: Page, hash = ''): Promise<void> {
  await page.goto(`/webmail/${hash}`)
  await page.getByLabel('Email address').fill(ALICE.username)
  await page.getByLabel('Password').fill(ALICE.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

test('contacts: letters, the VIPs group, a card with actions, recent mail and upcoming events', async ({ page }) => {
  await login(page, '#/contacts')
  await expect(page.locator('.contacts-list[data-status=ready]')).toBeVisible()
  for (const [given, surname, email] of [
    ['Carol', 'Danvers', 'carol@example.org'],
    ['Ann', 'Archer', 'ann@example.org'],
  ] as const) {
    await page.keyboard.press('c')
    const form = page.getByRole('form', { name: 'Edit contact' })
    await form.getByLabel('First name').fill(given)
    await form.getByLabel('Last name').fill(surname)
    await form.getByRole('button', { name: 'Add email' }).click()
    await form.getByLabel('Email 1', { exact: true }).fill(email)
    await form.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByRole('article', { name: `${given} ${surname}` })).toBeVisible()
  }
  const list = page.getByRole('region', { name: 'Contacts' })
  await expect(list.getByRole('region', { name: 'A' })).toContainText('Ann Archer')
  await expect(list.getByRole('region', { name: 'D' })).toContainText('Carol Danvers')

  await page.locator('.card-row', { hasText: 'Carol Danvers' }).click()
  const card = page.getByRole('article', { name: 'Carol Danvers' })
  await expect(card.getByRole('button', { name: 'VIP' })).toHaveAttribute('aria-pressed', 'false')
  await card.getByRole('button', { name: 'VIP' }).click()
  await expect(card.getByRole('button', { name: 'VIP' })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'VIPs' }).click()
  await expect(page.locator('.card-row', { hasText: 'Ann Archer' })).toHaveCount(0)
  await expect(page.locator('.card-row', { hasText: 'Carol Danvers' })).toHaveCount(1)
  await page.getByRole('button', { name: 'All contacts' }).click()
  await expect(page.locator('.card-row', { hasText: 'Ann Archer' })).toHaveCount(1)

  const mail = card.getByRole('region', { name: 'Mail with Carol Danvers' })
  await expect(mail.getByRole('listitem')).toHaveCount(5)
  await expect(mail.getByRole('listitem').first()).toContainText('Suite message 28')
  // a read one: the inbox's unread count belongs to webmail.suite.ts
  await mail.getByRole('button', { name: /Suite message 22/ }).click()
  await expect(page.locator('.thread-subject')).toHaveText('Suite message 22')
  await page.goBack()

  const coffee = daysAhead(3)
  await card.getByRole('button', { name: 'Invite' }).click()
  const dialog = page.getByRole('dialog', { name: 'New event' })
  await expect(dialog.getByLabel('Participants', { exact: true })).toHaveValue(/carol@example\.org/)
  await dialog.getByLabel('Title').fill('Coffee with Carol')
  await dialog.getByLabel('Starts').fill(coffee)
  await dialog.getByLabel('Start time').fill('10:00')
  await dialog.getByLabel('Ends', { exact: true }).fill(coffee)
  await dialog.getByLabel('End time').fill('11:00')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  await page.getByRole('tab', { name: 'Contacts' }).click()
  await page.locator('.card-row', { hasText: 'Carol Danvers' }).click()
  const events = card.getByRole('region', { name: 'Events with Carol Danvers' })
  await expect(events).toContainText('Coffee with Carol')
  await events.getByRole('button', { name: /Coffee with Carol/ }).click()
  await expect(page).toHaveURL(new RegExp(`#/calendar/day/${coffee}$`))
  await page.locator('.event-box[data-event="Coffee with Carol"]').click()
  page.once('dialog', (d) => d.accept())
  await page.locator('.event-popover').getByRole('button', { name: 'Delete' }).click()

  await page.getByRole('tab', { name: 'Contacts' }).click()
  for (const name of ['Carol Danvers', 'Ann Archer']) {
    await page.locator('.card-row', { hasText: name }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Delete…' }).click()
    await answerConfirm(page, 'Delete')
    await expect(page.locator('.card-row', { hasText: name })).toHaveCount(0)
  }
})
