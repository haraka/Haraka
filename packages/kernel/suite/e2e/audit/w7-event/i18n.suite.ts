import type { Locator, Page } from '@playwright/test'
import { expectNoEnglish, screenText } from '../../support/screen-text.ts'
import { ALICE, box, createEvent, expect, login, test } from './support.ts'

test.describe.configure({ mode: 'serial' })

const WEEK = '2031-04-07'
/** Text that is data, not catalog: dates, times, zone names and what the test typed. */
const DATA =
  /\d|^\p{Lu}$|^(?:GMT|BST|UTC)|Europe\/London|name@example\.com|i18n|^(?:Calendar|Work)$|^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\.?$/u

let made = false
async function seed(title: string): Promise<void> {
  if (made) return
  made = true
  await createEvent(ALICE, {
    title,
    start: `${WEEK}T10:00:00`,
    timeZone: 'Europe/London',
    recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'weekly', count: 4 },
  })
}

/** The editor of the occurrence in the language `lang`, set to a custom repeat with one alert, and the scope question. */
async function dialogs(
  page: Page,
  lang: string,
  title: string,
): Promise<{ form: string[]; scope: string[]; remove: string[] }> {
  await seed(title)
  await login(page, '#/calendar/week')
  await page.goto(`/webmail/?lang=${lang}#/calendar/week/${WEEK}`)
  await expect(page.locator('html')).toHaveAttribute('lang', lang)
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  await box(page, title).click()
  await page.locator('.event-popover button.primary').click()
  const dialog = page.getByRole('dialog').first()
  await dialog.locator('select:has(option[value=custom])').selectOption('custom')
  await dialog.locator('fieldset.alerts button.link').last().click()
  await dialog.locator('select:has(option[value=never])').selectOption('until')
  const form = await screenText(page, 'dialog[open]', [])
  await dialog.locator('input').first().fill(`${title} 2`)
  await dialog.locator('button[type=submit]').click()
  await expect(page.locator('.scope-buttons')).toBeVisible()
  const scope = await screenText(page, 'dialog[open]')
  await page.getByRole('dialog').first().locator('button.scope-btn').click()
  await page.getByRole('dialog').first().locator('button[type=button].danger').click()
  await expect(page.locator('.scope-buttons')).toBeVisible()
  const remove = await screenText(page, 'dialog[open]')
  return { form, scope, remove }
}

const catalog = (texts: string[]): string[] => texts.filter((t) => !DATA.test(t))
void ({} as Locator)

test('WM-EVT-063: fr-CA: every label, option, alert choice and scope button of the editor is French', async ({
  page,
}) => {
  const { form, scope, remove } = await dialogs(page, 'fr-CA', 'Café i18n')
  expect(form.length).toBeGreaterThan(30)
  const english = [
    'Title',
    'Calendar',
    'All day',
    'Starts',
    'Ends',
    'Time zone',
    'Repeat',
    'Does not repeat',
    'Daily',
    'Weekly',
    'Monthly',
    'Yearly',
    'Every weekday',
    'Custom',
    'Unit',
    'days',
    'weeks',
    'months',
    'years',
    'Never',
    'On a date',
    'After a number of times',
    'Last date',
    'Alerts',
    'Add alert',
    'Remove',
    'At the start',
    'before',
    'Location',
    'Participants',
    'Save',
    'Cancel',
    'Delete',
    'This event',
    'This and following events',
    'All events',
    'Change a repeating event',
    'Delete a repeating event',
    'Floating',
    'Send invitations',
  ]
  expectNoEnglish(catalog(form), english)
  expectNoEnglish(catalog(scope), english)
  expectNoEnglish(catalog(remove), english)
  // a changed rule cannot be for "this event" alone; the delete question has all three
  expect(scope).toEqual(expect.arrayContaining(['Cet événement et les suivants', 'Tous les événements', 'Annuler']))
  expect(remove).toEqual(
    expect.arrayContaining(['Cet événement', 'Cet événement et les suivants', 'Tous les événements', 'Annuler']),
  )
})

test('WM-EVT-063: en-XA: every label, option, alert choice and scope button of the editor is pseudo-localized', async ({
  page,
}) => {
  const { form, scope, remove } = await dialogs(page, 'en-XA', 'Café i18n')
  for (const texts of [form, scope, remove]) {
    expect(texts.length).toBeGreaterThan(3)
    expect(
      catalog(texts).filter((t) => !/^\[.*\]/.test(t)),
      'text that skips the catalog',
    ).toEqual([])
  }
  // the preset list and the alert choices are among what was read
  expect(form.filter((t) => /^\[.*\]/.test(t)).length).toBeGreaterThan(30)
})
