import { fitsPhone } from '../../webmail/phone.ts'
import { expect, newUser, suiteLogin, test, unusedSlug } from './support.ts'

test.use({ serviceWorkers: 'block', timezoneId: 'Europe/London', locale: 'en-GB' })

test('WM-BKO-040: the English booking settings and editor fit a phone, light and dark', async ({
  page,
  browserName,
}, info) => {
  const user = await newUser('bkophone')
  await suiteLogin(page, browserName, user, '#/settings/booking')
  await expect(page.getByRole('heading', { name: 'Booking pages' })).toBeVisible()
  await fitsPhone(page, info, 'booking-list-empty', [page.getByRole('button', { name: 'New booking page' })])
  await page.getByRole('button', { name: 'New booking page' }).click()
  const form = page.getByRole('form', { name: 'New booking page' })
  await form.getByLabel('Title').fill('Phone page')
  await form.getByLabel('Address').fill(unusedSlug('phone'))
  await fitsPhone(page, info, 'booking-editor', [
    form.getByRole('button', { name: 'Save' }),
    form.getByRole('button', { name: 'Cancel' }),
  ])
  await form.getByRole('button', { name: 'Save' }).click()
  const row = page.getByRole('listitem', { name: 'Phone page' })
  await expect(row).toBeVisible()
  await fitsPhone(page, info, 'booking-list', [
    row.getByRole('button', { name: 'Copy link' }),
    row.getByRole('button', { name: 'Edit' }),
  ])
})
