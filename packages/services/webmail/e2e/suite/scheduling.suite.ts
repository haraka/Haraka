import { type Browser, expect, type Page, test } from '@playwright/test'
import { ALICE } from './global-setup.ts'

const BOB = { username: 'bob@suite.test', password: 'bob-dev-password' }

test.use({ timezoneId: 'Europe/London', locale: 'en-GB' })

async function signIn(browser: Browser, user: { username: string; password: string }, hash: string): Promise<Page> {
  const page = await (await browser.newContext({ timezoneId: 'Europe/London', locale: 'en-GB' })).newPage()
  await page.goto(`/webmail/${hash}`)
  await page.getByLabel('Email address').fill(user.username)
  await page.getByLabel('Password').fill(user.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  return page
}

test('alice invites bob; bob answers in his calendar; alice sees the reply (RFC 6638 between local users)', async ({
  browser,
}) => {
  const alice = await signIn(browser, ALICE, '#/calendar/week/2027-01-11')
  await alice.getByRole('button', { name: 'New event' }).click()
  const dialog = alice.getByRole('dialog', { name: 'New event' })
  await dialog.getByLabel('Title').fill('Design review')
  await dialog.getByLabel('Starts').fill('2027-01-12')
  await dialog.getByLabel('Start time').fill('11:00')
  await dialog.getByLabel('Ends', { exact: true }).fill('2027-01-12')
  await dialog.getByLabel('End time').fill('12:00')
  await dialog.getByLabel('Participants').fill('Bob Builder <bob@suite.test>')
  const send = dialog.getByLabel('Send invitations and updates to participants')
  await expect(send).toBeChecked()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  await expect(alice.locator('.event-box[data-event="Design review"]')).toBeVisible()

  const bob = await signIn(browser, BOB, '#/calendar/week/2027-01-11')
  const copy = bob.locator('.event-box[data-event="Design review"]')
  await expect(copy).toHaveAttribute('aria-label', /11:00 to 12:00/)
  await copy.click()
  await bob.locator('.event-popover').getByRole('button', { name: 'Edit' }).click()
  const edit = bob.getByRole('dialog', { name: 'Edit event' })
  await expect(edit).toContainText(/Organiser: .*alice@suite\.test/)
  await expect(edit.getByLabel('Send invitations and updates to participants')).toHaveCount(0)
  await edit.getByRole('button', { name: 'Cancel' }).click()
  // an invited user answers straight from the event's menu, and from its popover
  await copy.click({ button: 'right' })
  await bob.getByRole('menuitemcheckbox', { name: 'Going: Maybe' }).click()
  await expect(bob.getByRole('status')).toContainText('Reply sent: Maybe')
  await copy.click()
  const going = bob.locator('.event-popover').getByRole('group', { name: 'Going?' })
  await going.getByRole('button', { name: 'Yes' }).click()
  await expect(going.getByRole('button', { name: 'Yes' })).toHaveAttribute('aria-pressed', 'true')
  await expect(bob.getByRole('status')).toContainText('Reply sent: Accepted')
  await bob.keyboard.press('Escape')

  await alice.reload()
  await alice.locator('.event-box[data-event="Design review"]').click()
  const replies = alice.getByRole('list', { name: 'Replies' })
  await expect(replies.getByRole('listitem').filter({ hasText: 'Bob Builder' })).toContainText('Accepted')
  await alice.keyboard.press('Escape')
  await alice.context().close()
  await bob.context().close()
})
