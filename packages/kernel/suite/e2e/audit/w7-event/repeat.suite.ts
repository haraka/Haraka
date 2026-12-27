import type { Locator, Page } from '@playwright/test'
import {
  ALICE,
  eventsTitled,
  evidence,
  expect,
  fill,
  type Json,
  login,
  newEvent,
  removeSeries,
  test,
} from './support.ts'

const dow = (d: string): number => new Date(`${d}T00:00:00Z`).getUTCDay()
const dim = (d: string): number => new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)), 0)).getUTCDate()
const daysBetween = (a: string, b: string): number => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000)

const ruleOf = (e: Json | undefined): Json | undefined => e?.recurrenceRule ?? e?.recurrenceRules?.[0]
const ends = (dialog: Locator): Locator => dialog.locator('select:has(option[value=never])')
const rule = (dialog: Locator): Locator => dialog.locator('.rule-text')

/** Opens the New event dialog for a 10:00 hour on `date`. */
async function draft(page: Page, title: string, date: string): Promise<Locator> {
  const dialog = await newEvent(page)
  await fill(dialog, { title, start: [date, '10:00'], end: [date, '11:00'] })
  return dialog
}

async function save(dialog: Locator): Promise<void> {
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
}

/** The days of the month grid on show on which an occurrence of `title` is drawn equal the days `want` picks. */
async function expectOccurrences(
  page: Page,
  title: string,
  month: string,
  want: (day: string) => boolean,
): Promise<void> {
  await page.goto(`/webmail/#/calendar/month/${month}`)
  await expect(page.locator('.cal-month')).toBeVisible()
  const grid = await page
    .locator('.month-cell')
    .evaluateAll((cells) => cells.map((c) => (c as HTMLElement).dataset.day as string))
  const expected = grid.filter(want)
  expect(expected.length, 'the grid has days to compare').toBeGreaterThan(0)
  await expect
    .poll(() =>
      page
        .locator('.month-cell')
        .evaluateAll(
          (cells, t) =>
            cells
              .filter((c) => [...c.querySelectorAll('.month-event')].some((e) => e.textContent?.includes(t as string)))
              .map((c) => (c as HTMLElement).dataset.day as string),
          title,
        ),
    )
    .toEqual(expected)
}

test.describe('repeat', () => {
  // a series without an end would fill the month cells of the later tests
  test.afterEach(() => removeSeries(ALICE, 'EVT-0'))

  test('WM-EVT-014: "Does not repeat": no Ends row, no rule text, no rule stored', async ({ page }) => {
    await login(page, '#/calendar/week/2029-01-01')
    const dialog = await draft(page, 'EVT-014 once', '2029-01-02')
    await expect(dialog.getByLabel('Repeat')).toHaveValue('none')
    await expect(ends(dialog)).toHaveCount(0)
    await expect(rule(dialog)).toHaveCount(0)
    await dialog.getByLabel('Repeat').selectOption('weekly')
    await expect(ends(dialog)).toBeVisible()
    await dialog.getByLabel('Repeat').selectOption('none')
    await expect(ends(dialog)).toHaveCount(0)
    await expect(rule(dialog)).toHaveCount(0)
    await save(dialog)
    const [stored] = await eventsTitled(ALICE, 'EVT-014 once')
    expect(ruleOf(stored)).toBeUndefined()
    await expectOccurrences(page, 'EVT-014 once', '2029-01-10', (d) => d === '2029-01-02')
  })

  test('WM-EVT-015: Daily: rule text and an occurrence every day', async ({ page }) => {
    await login(page, '#/calendar/week/2029-01-08')
    const dialog = await draft(page, 'EVT-015 daily', '2029-01-10')
    await dialog.getByLabel('Repeat').selectOption('daily')
    await expect(rule(dialog)).toHaveText('Daily')
    await save(dialog)
    expect(ruleOf((await eventsTitled(ALICE, 'EVT-015 daily'))[0])?.frequency).toBe('daily')
    await expectOccurrences(page, 'EVT-015 daily', '2029-01-15', (d) => d >= '2029-01-10')
  })

  test('WM-EVT-016: Every weekday: Monday to Friday', async ({ page }) => {
    await login(page, '#/calendar/week/2029-02-05')
    const dialog = await draft(page, 'EVT-016 weekdays', '2029-02-05')
    await expect(dialog.getByLabel('Repeat').locator('option[value=weekdays]')).toHaveText(
      'Every weekday (Monday to Friday)',
    )
    await dialog.getByLabel('Repeat').selectOption('weekdays')
    await expect(rule(dialog)).toHaveText('Weekly on Monday, Tuesday, Wednesday, Thursday, and Friday')
    await save(dialog)
    const stored = ruleOf((await eventsTitled(ALICE, 'EVT-016 weekdays'))[0])
    expect(stored?.byDay.map((d: Json) => d.day)).toEqual(['mo', 'tu', 'we', 'th', 'fr'])
    await expectOccurrences(
      page,
      'EVT-016 weekdays',
      '2029-02-12',
      (d) => d >= '2029-02-05' && dow(d) >= 1 && dow(d) <= 5,
    )
  })

  test('WM-EVT-018: Monthly on day N: the same date each month', async ({ page }) => {
    await login(page, '#/calendar/week/2029-03-05')
    const dialog = await draft(page, 'EVT-018 monthly', '2029-03-07')
    await expect(dialog.getByLabel('Repeat').locator('option[value=monthly]')).toHaveText('Monthly on day 7')
    await dialog.getByLabel('Repeat').selectOption('monthly')
    await expect(rule(dialog)).toHaveText('Monthly on day 7')
    await save(dialog)
    await expectOccurrences(page, 'EVT-018 monthly', '2029-04-10', (d) => d >= '2029-03-07' && d.endsWith('-07'))
  })

  test('WM-EVT-019: Monthly on the nth weekday: offered for the first four weeks only', async ({ page }) => {
    await login(page, '#/calendar/week/2029-03-05')
    const none = await draft(page, 'EVT-019 fifth', '2029-03-29')
    await expect(none.getByLabel('Repeat').locator('option[value=monthlyNth]')).toHaveCount(0)
    await none.getByLabel('Starts').fill('2029-03-22')
    await expect(none.getByLabel('Repeat').locator('option[value=monthlyNth]')).toHaveText(
      'Monthly on the fourth Thursday',
    )
    await none.getByRole('button', { name: 'Cancel' }).click()
    const dialog = await draft(page, 'EVT-019 first monday', '2029-03-05')
    await expect(dialog.getByLabel('Repeat').locator('option[value=monthlyNth]')).toHaveText(
      'Monthly on the first Monday',
    )
    await dialog.getByLabel('Repeat').selectOption('monthlyNth')
    await expect(rule(dialog)).toHaveText('Monthly on the first Monday')
    await save(dialog)
    const stored = ruleOf((await eventsTitled(ALICE, 'EVT-019 first monday'))[0])
    expect(stored?.byDay).toMatchObject([{ day: 'mo', nthOfPeriod: 1 }])
    await expectOccurrences(
      page,
      'EVT-019 first monday',
      '2029-04-10',
      (d) => d >= '2029-03-05' && dow(d) === 1 && Number(d.slice(8)) <= 7,
    )
  })

  test('WM-EVT-020: Monthly on the last weekday: offered for a last weekday only; rule -1', async ({ page }) => {
    await login(page, '#/calendar/week/2029-03-26')
    const early = await draft(page, 'EVT-020 early', '2029-03-05')
    await expect(early.getByLabel('Repeat').locator('option[value=monthlyLast]')).toHaveCount(0)
    await early.getByRole('button', { name: 'Cancel' }).click()
    const dialog = await draft(page, 'EVT-020 last monday', '2029-03-26')
    await expect(dialog.getByLabel('Repeat').locator('option[value=monthlyLast]')).toHaveText(
      'Monthly on the last Monday',
    )
    await dialog.getByLabel('Repeat').selectOption('monthlyLast')
    await expect(rule(dialog)).toHaveText('Monthly on the last Monday')
    await save(dialog)
    const stored = ruleOf((await eventsTitled(ALICE, 'EVT-020 last monday'))[0])
    expect(stored?.byDay).toMatchObject([{ day: 'mo', nthOfPeriod: -1 }])
    await expectOccurrences(
      page,
      'EVT-020 last monday',
      '2029-04-10',
      (d) => d >= '2029-03-26' && dow(d) === 1 && Number(d.slice(8)) + 7 > dim(d),
    )
  })

  test('WM-EVT-021: Yearly: the same date each year', async ({ page }) => {
    await login(page, '#/calendar/week/2029-03-05')
    const dialog = await draft(page, 'EVT-021 yearly', '2029-03-07')
    await expect(dialog.getByLabel('Repeat').locator('option[value=yearly]')).toHaveText('Yearly on 7 March')
    await dialog.getByLabel('Repeat').selectOption('yearly')
    await expect(rule(dialog)).toHaveText('Yearly')
    await save(dialog)
    expect(ruleOf((await eventsTitled(ALICE, 'EVT-021 yearly'))[0])?.frequency).toBe('yearly')
    await expectOccurrences(page, 'EVT-021 yearly', '2031-03-10', (d) => d === '2031-03-07')
  })

  test('WM-EVT-023: Every below 1 is stored as 1', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2029-05-07T08:00:00+01:00'))
    await login(page, '#/calendar/week/2029-05-07')
    const dialog = await draft(page, 'EVT-023 every zero', '2029-05-07')
    await dialog.getByLabel('Repeat').selectOption('custom')
    const every = dialog.getByRole('spinbutton', { name: 'Every' })
    await expect(every).toHaveAttribute('min', '1')
    await every.fill('2')
    await expect(rule(dialog)).toHaveText('Every 2 weeks on Monday')
    await every.fill('0')
    await expect(rule(dialog)).toHaveText('Weekly on Monday')
    // the field's own minimum stops the submit before the app's clamp to 1 can run
    await dialog.getByRole('button', { name: 'Save' }).click()
    expect(await every.evaluate((el) => (el as HTMLInputElement).validity.rangeUnderflow)).toBe(true)
    await expect(dialog).toBeVisible()
    await every.fill('1')
    await save(dialog)
    const stored = ruleOf((await eventsTitled(ALICE, 'EVT-023 every zero'))[0])
    expect(stored?.interval ?? 1).toBe(1)
    await expectOccurrences(page, 'EVT-023 every zero', '2029-05-15', (d) => d >= '2029-05-07' && dow(d) === 1)
  })

  test('WM-EVT-024: Unit: days, weeks, months, years; the weekday boxes show for weeks only', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2029-05-14T08:00:00+01:00'))
    await login(page, '#/calendar/week/2029-05-14')
    const dialog = await draft(page, 'EVT-024 units', '2029-05-14')
    await dialog.getByLabel('Repeat').selectOption('custom')
    await dialog.getByRole('spinbutton', { name: 'Every' }).fill('2')
    const days = dialog.getByRole('group', { name: 'On days' })
    for (const [unit, text, boxes] of [
      ['daily', /^Every 2 days$/, false],
      ['weekly', /^Every 2 weeks on Monday$/, true],
      ['monthly', /^Every 2 months on day 14$/, false],
      ['yearly', /^Every 2 years$/, false],
    ] as const) {
      await dialog.getByLabel('Unit').selectOption(unit)
      await expect(rule(dialog)).toHaveText(text)
      await expect(days).toHaveCount(boxes ? 1 : 0)
    }
    await expect(dialog.getByLabel('Unit').locator('option')).toHaveText(['days', 'weeks', 'months', 'years'])
    await dialog.getByLabel('Unit').selectOption('daily')
    await save(dialog)
    const stored = ruleOf((await eventsTitled(ALICE, 'EVT-024 units'))[0])
    expect([stored?.frequency, stored?.interval]).toEqual(['daily', 2])
    await expectOccurrences(
      page,
      'EVT-024 units',
      '2029-05-20',
      (d) => d >= '2029-05-14' && daysBetween('2029-05-14', d) % 2 === 0,
    )
  })

  test('WM-EVT-025: On days: the ticked weekdays', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2029-06-04T08:00:00+01:00'))
    await login(page, '#/calendar/week/2029-06-04')
    const dialog = await draft(page, 'EVT-025 days', '2029-06-04')
    await dialog.getByLabel('Repeat').selectOption('custom')
    await dialog.getByRole('spinbutton', { name: 'Every' }).fill('2')
    const days = dialog.getByRole('group', { name: 'On days' })
    await expect(days.getByLabel('Mon')).toBeChecked()
    await days.getByLabel('Wed').check()
    await expect(rule(dialog)).toHaveText('Every 2 weeks on Monday and Wednesday')
    await save(dialog)
    await expectOccurrences(
      page,
      'EVT-025 days',
      '2029-06-20',
      (d) =>
        d >= '2029-06-04' && (dow(d) === 1 || dow(d) === 3) && Math.floor(daysBetween('2029-06-04', d) / 7) % 2 === 0,
    )
  })

  test('WM-EVT-025: the weekday ticked at first is the weekday of Starts, also when Starts is changed after the dialog opened', async ({
    page,
  }) => {
    test.fail(true, 'BUG w7-event-01: Custom repeat ticks the weekday of the day the dialog opened, not of Starts')
    // opened on a Sunday, the event is on a Monday
    await page.clock.setFixedTime(new Date('2029-06-03T12:00:00+01:00'))
    await login(page, '#/calendar/week/2029-06-04')
    const dialog = await draft(page, 'EVT-025 stale day', '2029-06-04')
    await dialog.getByLabel('Repeat').selectOption('custom')
    await dialog.getByRole('spinbutton', { name: 'Every' }).fill('2')
    await page.screenshot({ path: evidence('w7-event-01') })
    await expect(rule(dialog)).toHaveText('Every 2 weeks on Monday', { timeout: 2000 })
    await expect(dialog.getByRole('group', { name: 'On days' }).getByLabel('Mon')).toBeChecked({ timeout: 2000 })
  })

  test('WM-EVT-026: Ends Never: no end in the text or the rule', async ({ page }) => {
    await login(page, '#/calendar/week/2029-07-02')
    const dialog = await draft(page, 'EVT-026 never', '2029-07-02')
    await dialog.getByLabel('Repeat').selectOption('weekly')
    await ends(dialog).selectOption('until')
    await ends(dialog).selectOption('never')
    await expect(rule(dialog)).toHaveText('Weekly')
    await expect(dialog.getByLabel('Last date')).toHaveCount(0)
    await expect(dialog.getByRole('spinbutton', { name: 'Times' })).toHaveCount(0)
    await save(dialog)
    const stored = ruleOf((await eventsTitled(ALICE, 'EVT-026 never'))[0])
    expect([stored?.until, stored?.count]).toEqual([undefined, undefined])
    await expectOccurrences(page, 'EVT-026 never', '2030-01-10', (d) => dow(d) === 1)
  })

  test('WM-EVT-027: Ends on a date: no occurrence after that day', async ({ page }) => {
    await login(page, '#/calendar/week/2029-08-06')
    const dialog = await draft(page, 'EVT-027 until', '2029-08-06')
    await dialog.getByLabel('Repeat').selectOption('weekly')
    await ends(dialog).selectOption('until')
    await dialog.getByLabel('Last date').fill('2029-08-20')
    await expect(rule(dialog)).toHaveText('Weekly, until 2029-08-20')
    await save(dialog)
    const stored = ruleOf((await eventsTitled(ALICE, 'EVT-027 until'))[0])
    expect(stored?.until).toMatch(/^2029-08-20T/)
    await expectOccurrences(
      page,
      'EVT-027 until',
      '2029-08-15',
      (d) => dow(d) === 1 && d >= '2029-08-06' && d <= '2029-08-20',
    )
  })

  test('WM-EVT-028: Ends after a number of times: exactly N occurrences; Times has a minimum of 1', async ({
    page,
  }) => {
    await login(page, '#/calendar/week/2029-09-03')
    const dialog = await draft(page, 'EVT-028 count', '2029-09-03')
    await dialog.getByLabel('Repeat').selectOption('weekly')
    await ends(dialog).selectOption('count')
    const times = dialog.getByRole('spinbutton', { name: 'Times' })
    await expect(times).toHaveAttribute('min', '1')
    await times.fill('3')
    await expect(rule(dialog)).toHaveText('Weekly, 3 times')
    await save(dialog)
    expect(ruleOf((await eventsTitled(ALICE, 'EVT-028 count'))[0])?.count).toBe(3)
    await expectOccurrences(
      page,
      'EVT-028 count',
      '2029-09-20',
      (d) => dow(d) === 1 && d >= '2029-09-03' && d <= '2029-09-17',
    )
    await expect(page.locator('.month-event', { hasText: 'EVT-028 count' })).toHaveCount(3)
  })
})
