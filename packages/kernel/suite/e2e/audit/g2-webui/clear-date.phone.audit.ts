import { accountId, jmap } from '../w2-read/suite.ts'
import { expect, Jmap, newUser, test } from '../w5-contacts/support.ts'

const base = () => process.env.WEBMAIL_SUITE_URL as string

test.use({ serviceWorkers: 'block' })

/** `fill('')` leaves WebKit's date editor half-cleared: `checkValidity()` is false and no validity flag says why. */
test('g2-webui-f2: a cleared vacation date means none, in WebKit too', async ({ page, signIn }) => {
  const user = await newUser('f2vac')
  const id = await accountId(base(), user)
  await jmap(base(), user, [
    [
      'VacationResponse/set',
      {
        accountId: id,
        update: { singleton: { isEnabled: false, fromDate: '2031-11-01T10:00:00Z', toDate: '2031-11-02T10:00:00Z' } },
      },
      's',
    ],
  ])
  await signIn(user, '#/settings/vacation')
  const form = page.getByRole('form', { name: 'Vacation response' })
  await expect(form.getByLabel('From')).toHaveValue(/2031-11-01T/)
  await form.getByLabel('From').fill('')
  await form.getByLabel('Until').fill('')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form.getByText('Saved')).toBeVisible()
  const [[, got]] = await jmap(base(), user, [['VacationResponse/get', { accountId: id }, 'g']])
  const stored = got.list[0]
  expect([stored.fromDate, stored.toDate]).toEqual([null, null])
})

test('g2-webui-f2: a cleared Last date of a repeat means none, in WebKit too', async ({ page, signIn }) => {
  const user = await newUser('f2evt')
  const j = await Jmap.as(user)
  await signIn(user, '#/calendar/day/2031-06-02')
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  await page.locator('.cal-toolbar').getByRole('button', { name: 'Options' }).click()
  await page.getByRole('menuitem', { name: 'New event' }).click()
  const dialog = page.getByRole('dialog', { name: 'New event' })
  await dialog.getByLabel('Title').fill('f2 cleared last date')
  await dialog.getByLabel('Repeat').selectOption('weekly')
  await dialog.locator('select:has(option[value=never])').selectOption('until')
  await dialog.getByLabel('Last date').fill('')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  const found = await j.call('CalendarEvent/query', {
    accountId: j.calendars,
    filter: { text: 'f2 cleared last date' },
  })
  expect(found.ids).toHaveLength(1)
})
