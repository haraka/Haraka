import { createCalendar, FULL, principalOf, test } from './shr-support.ts'
import { expect, Jmap, newUser, unique } from './support.ts'

const LEVELS = ['read', 'respond', 'write', 'manage'] as const
const CAN_WRITE = new Set(['write', 'manage'])

test('WM-SHR-025: a shared calendar opens from the sidebar; New event and Edit follow the level', async ({ open }) => {
  const owner = await newUser('shr025o')
  const jo = await Jmap.as(owner)
  const name = unique('Rota ')
  const cal = await createCalendar(jo, name)
  await jo.set('CalendarEvent/set', {
    accountId: jo.calendars,
    create: {
      e: {
        '@type': 'Event',
        calendarIds: { [cal]: true },
        title: 'Dentist visit',
        start: '2027-03-01T10:00:00',
        timeZone: 'UTC',
        duration: 'PT1H',
      },
    },
  })

  await test.step('WM-SHR-025 free/busy only: the calendar is not listed', async () => {
    const sharee = await newUser('shr025fb')
    const js = await Jmap.as(sharee)
    await jo.share('Calendar/set', cal, await principalOf(js, sharee.username), FULL.Calendar.freeBusy ?? null)
    const page = await open(sharee, '#/calendar/week/2027-03-01')
    await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
    await expect(page.getByRole('region', { name: owner.username })).toHaveCount(0)
    await page.context().close()
  })

  for (const level of LEVELS) {
    await test.step(`WM-SHR-025 ${level}`, async () => {
      const sharee = await newUser(`shr025${level}`)
      const js = await Jmap.as(sharee)
      await jo.share('Calendar/set', cal, await principalOf(js, sharee.username), FULL.Calendar[level] ?? null)
      await js.subscribe('Calendar/set', jo.calendars, cal)
      const page = await open(sharee, '#/calendar/week/2027-03-01')
      await page.getByRole('region', { name: owner.username }).getByRole('button', { name }).click()
      await expect(page).toHaveURL(new RegExp(`#/account/${jo.calendars}/calendar/week`))
      await page.goto(`/webmail/#/account/${jo.calendars}/calendar/week/2027-03-01`)
      const box = page.locator('.event-box', { hasText: 'Dentist visit' })
      await expect(box).toBeVisible()
      await expect(page.getByRole('button', { name: 'New event' })).toHaveCount(0)
      await page.getByRole('button', { name: 'Options' }).click()
      const create = page.getByRole('menuitem', { name: 'New event' })
      await expect(create).toHaveCount(CAN_WRITE.has(level) ? 1 : 0)
      if (CAN_WRITE.has(level)) {
        await create.click()
        const dialog = page.getByRole('dialog', { name: 'New event' })
        await dialog.getByLabel('Title').fill(`Added by ${level}`)
        await dialog.getByLabel('Starts').fill('2027-03-02')
        await dialog.getByLabel('Start time').fill('09:00')
        await dialog.getByLabel('Ends', { exact: true }).fill('2027-03-02')
        await dialog.getByLabel('End time').fill('09:30')
        await dialog.getByRole('button', { name: 'Save' }).click()
        await expect(dialog).toBeHidden()
        const found = await jo.call('CalendarEvent/query', {
          accountId: jo.calendars,
          filter: { text: `Added by ${level}` },
        })
        expect(found.ids, `owner has the event made by ${level}`).toHaveLength(1)
      } else {
        await page.keyboard.press('Escape')
      }
      await box.click()
      await expect(
        page.getByRole('button', { name: CAN_WRITE.has(level) ? 'Edit' : 'Open', exact: true }),
      ).toBeVisible()
      await expect(page.getByRole('button', { name: CAN_WRITE.has(level) ? 'Open' : 'Edit', exact: true })).toHaveCount(
        0,
      )
      await page.getByRole('button', { name: 'My calendars' }).click()
      await expect(page.getByRole('button', { name: 'New event' })).toBeVisible()
      await page.context().close()
    })
  }
})
