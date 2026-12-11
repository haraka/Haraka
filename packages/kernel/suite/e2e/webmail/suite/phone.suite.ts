import { expect, type Locator, type Page, test } from '@playwright/test'
import { fitsPhone, suiteLogin } from '../phone.ts'
import { ALICE } from './global-setup.ts'

test.use({ serviceWorkers: 'block', timezoneId: 'Europe/London', locale: 'en-GB' })

const WEEK = '#/calendar/week/2027-06-14'

const toolbar = (page: Page) => page.locator('.cal-toolbar')

async function open(page: Page, browserName: string, hash: string): Promise<void> {
  await suiteLogin(page, browserName, ALICE, hash)
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
}

const VIEWS = ['day', 'week', 'month', 'agenda'] as const

/** What each view adds to the toolbar's controls: a day to open. */
const DAY_PICK: Record<(typeof VIEWS)[number], (page: Page) => Locator[]> = {
  day: () => [],
  week: (page) => [page.locator('.day-head').first()],
  month: (page) => [page.getByRole('button', { name: /^Wednesday 16 June/ })],
  agenda: () => [],
}

for (const view of VIEWS) {
  test(`calendar ${view} view fits a phone`, async ({ page, browserName }, info) => {
    await open(page, browserName, `#/calendar/${view}/2027-06-14`)
    const bar = toolbar(page)
    await fitsPhone(page, info, `calendar-${view}`, [
      ...DAY_PICK[view](page),
      page.getByRole('banner').getByRole('button', { name: 'Folders' }),
      ...['Day', 'Week', 'Month', 'Agenda'].map((v) => bar.getByRole('button', { name: v, exact: true })),
      bar.getByRole('button', { name: 'Options' }),
      bar.getByRole('button', { name: 'Previous' }),
      bar.getByRole('button', { name: 'Today' }),
      bar.getByRole('button', { name: 'Next' }),
    ])
  })
}

test('calendar drawer: the mini month and the calendars fit a phone', async ({ page, browserName }, info) => {
  await open(page, browserName, WEEK)
  await page.getByRole('banner').getByRole('button', { name: 'Folders' }).click()
  const month = page.getByRole('region', { name: 'Month' })
  await fitsPhone(page, info, 'calendar-drawer', [
    month.getByRole('button', { name: 'Previous month' }),
    month.getByRole('button', { name: 'Next month' }),
  ])
  // seven days across the drawer next to the rail cannot be 44px wide on a 360px phone: they are 44px tall
  const day = await month.getByRole('button', { name: /16 June 2027/ }).boundingBox()
  expect(day?.height).toBeGreaterThanOrEqual(44)
  expect(day?.width).toBeGreaterThanOrEqual(30)
})

test('calendar event: the editor and the popover fit a phone', async ({ page, browserName }, info) => {
  const title = `Phone meeting ${info.project.name}`
  await open(page, browserName, WEEK)
  await toolbar(page).getByRole('button', { name: 'Options' }).click()
  await page.getByRole('menuitem', { name: 'New event' }).click()
  const dialog = page.getByRole('dialog', { name: 'New event' })
  await dialog.getByLabel('Title').fill(title)
  await dialog.getByLabel('Starts').fill('2027-06-15')
  await dialog.getByLabel('Start time').fill('10:00')
  await dialog.getByLabel('Ends', { exact: true }).fill('2027-06-15')
  await dialog.getByLabel('End time').fill('11:00')
  await fitsPhone(page, info, 'calendar-editor', [
    dialog.getByLabel('Title'),
    dialog.getByLabel('Starts'),
    dialog.getByLabel('Start time'),
    dialog.getByRole('button', { name: 'Save' }),
  ])
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  await page.goto(`/webmail/#/calendar/day/2027-06-15`)
  await page.locator(`.event-box[data-event="${title}"]`).click()
  const pop = page.getByRole('dialog', { name: title })
  await fitsPhone(page, info, 'calendar-popover', [
    pop.getByRole('button', { name: 'Edit' }),
    pop.getByRole('button', { name: 'Delete' }),
  ])
})
