import { expect, test } from './support.ts'

test.use({ serviceWorkers: 'block', timezoneId: 'Europe/London', locale: 'en-GB' })

test('WM-CAL-093: on a phone a day of the mini month in the drawer shows that day and closes the drawer', async ({
  page,
  open,
}) => {
  test.fail(true, 'BUG w3-cal-40: the drawer stays open over the calendar after a day of the mini month is chosen')
  await open('#/calendar/week/2027-05-12')
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  await page.getByRole('banner').getByRole('button', { name: 'Folders' }).click()
  await expect(page.locator('.nav-open')).toHaveCount(1)
  await page
    .getByRole('region', { name: 'Month' })
    .getByRole('button', { name: /20 May 2027/ })
    .tap()
  await expect(page).toHaveURL(/#\/calendar\/week\/2027-05-20$/)
  await expect(page.locator('.nav-open')).toHaveCount(0)
})
