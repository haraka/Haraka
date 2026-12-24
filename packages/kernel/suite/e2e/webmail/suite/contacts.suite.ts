import { expect, type Page, test } from '@playwright/test'
import { planningDay } from '../../../test/webmail/support/suite-dates.ts'
import { answerConfirm, answerText } from '../dialog.ts'
import { ALICE } from './global-setup.ts'

test.describe.configure({ mode: 'serial' })
test.use({ timezoneId: 'Europe/London', locale: 'en-GB' })

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

async function login(page: Page, hash = ''): Promise<void> {
  await page.goto(`/webmail/${hash}`)
  await page.getByLabel('Email address').fill(ALICE.username)
  await page.getByLabel('Password').fill(ALICE.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

const rows = (page: Page) => page.locator('.card-row')

test('contacts: create with a photo, view, search, edit and delete', async ({ page }) => {
  await login(page)
  await page.getByRole('tab', { name: 'Contacts' }).click()
  await expect(page.locator('.contacts-list[data-status=ready]')).toBeVisible()
  await page.keyboard.press('c')
  const form = page.getByRole('form', { name: 'Edit contact' })
  await expect(form.getByLabel('First name')).toBeFocused()
  await form.getByLabel('First name').fill('Zelda')
  await form.getByLabel('Last name').fill('Fitzgerald')
  await form.getByRole('button', { name: 'Add email' }).click()
  await form.getByLabel('Email 1', { exact: true }).fill('zelda@example.org')
  await form.getByLabel('Email 1 type').selectOption('work')
  await form.getByRole('button', { name: 'Add phone' }).click()
  await form.getByLabel('Phone 1', { exact: true }).fill('+44 20 7946 0000')
  await form.getByLabel('Phone 1 type').selectOption('mobile')
  await form.getByRole('button', { name: 'Add address' }).click()
  await form.getByLabel('Street 1').fill('1 High Street')
  await form.getByLabel('City 1').fill('London')
  await form.getByLabel('Country 1').fill('UK')
  await form.getByLabel('Notes').fill('Writes novels')
  await form.getByLabel('Photo').setInputFiles({ name: 'z.png', mimeType: 'image/png', buffer: PNG })
  await form.getByRole('button', { name: 'Save' }).click()
  const card = page.getByRole('article', { name: 'Zelda Fitzgerald' })
  await expect(card).toBeVisible()
  await expect(card.getByRole('button', { name: 'zelda@example.org' })).toBeVisible()
  await expect(card.locator('dt', { hasText: 'Work email' })).toBeVisible()
  await expect(card.getByRole('link', { name: '+44 20 7946 0000' })).toHaveAttribute('href', 'tel:+442079460000')
  await expect(card.locator('.address')).toContainText('1 High Street')
  await expect(card.locator('img.avatar')).toHaveAttribute('src', /^data:image\/png;base64,/)
  await expect(rows(page).filter({ hasText: 'Zelda Fitzgerald' })).toHaveAttribute('aria-current', 'true')

  await card.getByRole('button', { name: 'Edit' }).click()
  await form.getByLabel('Organisation').fill('Jazz Age Ltd')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('article', { name: 'Zelda Fitzgerald' })).toContainText('Jazz Age Ltd')

  await page.keyboard.press('/')
  await expect(page.getByLabel('Search contacts')).toBeFocused()
  await page.keyboard.type('jazz')
  await expect(rows(page)).toHaveCount(1)
  await page.getByLabel('Search contacts').fill('nobody-here')
  await expect(page.getByText('No contacts match.')).toBeVisible()
  await page.getByLabel('Search contacts').fill('')
  await expect(rows(page).filter({ hasText: 'Zelda' })).toHaveCount(1)
})

test('autocomplete in compose offers address-book contacts', async ({ page }) => {
  await login(page)
  await page.keyboard.press('c')
  const to = page.getByRole('combobox', { name: 'To' })
  await to.fill('zel')
  await expect(page.locator('#to-suggestions').getByRole('option', { name: /Zelda Fitzgerald/ })).toBeVisible()
  await page.keyboard.press('Escape')
})

test('add a message sender to contacts, address books, delete', async ({ page }) => {
  await login(page)
  await page.locator('.row', { hasText: 'Suite message 23' }).click()
  await page.locator('.message.expanded').getByRole('button', { name: 'Actions' }).click()
  await page.getByRole('menuitem', { name: 'Add to contacts' }).click()
  await expect(page).toHaveURL(/#\/contacts\/.+/)
  await expect(page.getByRole('article', { name: 'Dave Lister' })).toBeVisible()
  await expect(page.getByRole('status')).toContainText('Added Dave Lister to contacts')
  await page.goBack()
  await page.locator('.message.expanded').getByRole('button', { name: 'Actions' }).click()
  await page.getByRole('menuitem', { name: 'Add to contacts' }).click()
  await expect(page.getByRole('status')).toContainText('Already in your contacts')
  await expect(rows(page)).toHaveCount(2)

  await page.getByRole('button', { name: 'New address book' }).click()
  await answerText(page, 'Work', 'Create')
  await expect(page.locator('[data-book="Work"]')).toBeVisible()
  await page.locator('[data-book="Work"]').getByRole('button', { name: 'Work', exact: true }).click()
  await expect(rows(page)).toHaveCount(0)
  await page.getByRole('button', { name: 'All contacts' }).click()
  await expect(rows(page)).toHaveCount(2)

  await rows(page).filter({ hasText: 'Dave Lister' }).click()
  await page.getByRole('article', { name: 'Dave Lister' }).getByRole('button', { name: 'Delete' }).click()
  await answerConfirm(page, 'Delete')
  await expect(rows(page)).toHaveCount(1)
  await expect(page).toHaveURL(/#\/contacts$/)
})

test('invitation cards: answer, an update, a cancellation', async ({ page }) => {
  await login(page)
  const open = async (subject: string) => {
    await page.getByLabel('Search mail').fill(`subject:"${subject}"`)
    await page
      .locator('.row')
      .filter({ has: page.locator('.subject', { hasText: new RegExp(`^${subject}$`) }) })
      .click()
    return page.getByRole('region', { name: 'Invitation' })
  }
  const day = planningDay()
  const weekday = new Intl.DateTimeFormat('en-GB', { weekday: 'long', timeZone: 'UTC' }).format(new Date(day))
  let invite = await open('Invitation: Planning')
  await expect(invite.getByRole('heading', { name: 'Planning' })).toBeVisible()
  // 09:00 in New York is 14:00 in London
  await expect(invite).toContainText(new RegExp(`${weekday},? 17 December ${day.slice(0, 4)}, 14:00`))
  await expect(invite).toContainText('Room 4')
  await expect(invite).toContainText('Organiser: Dave Lister <dave@example.net>')
  await invite.getByRole('button', { name: 'Yes' }).click()
  await expect(page.getByRole('status')).toContainText('Reply sent: Accepted')
  await expect(invite).toContainText('Your reply: Accepted')
  await expect(invite.getByRole('button', { name: 'Yes' })).toHaveAttribute('aria-pressed', 'true')
  await invite.getByRole('button', { name: 'Show in calendar' }).click()
  await expect(page).toHaveURL(new RegExp(`#/calendar/week/${day}$`))
  await expect(page.locator('.event-box[data-event="Planning"]')).toHaveAttribute('aria-label', /14:00 to 15:00/)

  await page.goto('/webmail/#/')
  invite = await open('Updated invitation: Planning')
  await expect(invite.locator('.badge')).toHaveText('Updated')
  await expect(invite).toContainText(/15:00 – 16:00/)
  await invite.getByRole('button', { name: 'Maybe' }).click()
  await expect(invite).toContainText('Your reply: Maybe')
  await expect(invite.locator('.badge')).toHaveCount(0)
  // the first invitation is now older than the calendar's copy
  invite = await open('Invitation: Planning')
  await expect(invite).toContainText('A newer version is in your calendar.')
  await expect(invite.getByRole('button', { name: 'Yes' })).toHaveCount(0)

  invite = await open('Cancelled: Planning')
  await expect(invite.locator('.badge')).toHaveText('Cancelled')
  await expect(invite.getByRole('button', { name: /Yes|Maybe|No/ })).toHaveCount(0)
  await invite.getByRole('button', { name: 'Remove from calendar' }).click()
  await expect(page.getByRole('status')).toContainText('Removed from your calendar')
  await expect(invite.getByRole('button', { name: 'Remove from calendar' })).toHaveCount(0)
  await page.goto(`/webmail/#/calendar/week/${day}`)
  await expect(page.locator('.event-box[data-event="Planning"]')).toHaveCount(0)
})
