import type { Page } from '@playwright/test'
import { expect, test } from './support.ts'

test.use({ timezoneId: 'Europe/London', locale: 'en-GB' })

async function openMessage(page: Page, subject: string): Promise<void> {
  await page.getByLabel('Search mail').fill(`subject:"${subject}"`)
  await page.locator('.row', { has: page.locator('.subject', { hasText: new RegExp(`^${subject}$`) }) }).click()
  await expect(page.locator('.thread-subject')).toHaveText(subject)
}

test('WM-CAL-120: Invite to an event from the sender or a recipient in the reader opens the new-event dialog with them as participant', async ({
  page,
  open,
}) => {
  await page.clock.setFixedTime(new Date('2030-04-10T09:20:00Z'))
  await open('')
  await openMessage(page, 'Suite message 22')
  await page.getByRole('button', { name: 'Details' }).click()
  const from = page.locator('.details').getByRole('button', { name: 'Carol Danvers' })
  await from.click()
  await page.getByRole('menuitem', { name: 'Invite to an event' }).click()
  await expect(page).toHaveURL(/#\/calendar/)
  const dialog = page.getByRole('dialog', { name: 'New event' })
  await expect(dialog.getByLabel('Participants', { exact: true })).toHaveValue('Carol Danvers <carol@example.org>')
  await expect(dialog.getByLabel('Starts')).toHaveValue('2030-04-10')
  await expect(dialog.getByLabel('Start time')).toHaveValue('11:00')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()

  await page.getByRole('tab', { name: 'Mail' }).click()
  await openMessage(page, 'Suite message 22')
  await page.locator('.recipients').getByRole('button', { name: /Alice/ }).first().click()
  await page.getByRole('menuitem', { name: 'Invite to an event' }).click()
  await expect(dialog.getByLabel('Participants', { exact: true })).toHaveValue(/<alice@suite\.test>/)
  await dialog.getByRole('button', { name: 'Cancel' }).click()

  await page.getByRole('tab', { name: 'Mail' }).click()
  await openMessage(page, 'Suite message 22')
  await page.locator('.message-head').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Invite to an event' }).click()
  await expect(dialog.getByLabel('Participants', { exact: true })).toHaveValue('Carol Danvers <carol@example.org>')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
})
