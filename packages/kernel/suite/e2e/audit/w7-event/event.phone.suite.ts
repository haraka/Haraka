import { fitsPhone, suiteLogin } from '../../webmail/phone.ts'
import { ALICE, box, createEvent, evidence, expect, fireIn, openReady, test } from './support.ts'

test.use({ serviceWorkers: 'block' })

const DAYS: Record<string, string> = { iphone: '2031-06-02', android: '2031-06-09' }

test('WM-EVT-061: the editor with a custom repeat, an alert and guests, and the scope question, fit a phone', async ({
  page,
  browserName,
}, info) => {
  const day = DAYS[info.project.name] as string
  const title = `EVT-061 phone ${info.project.name}`
  await createEvent(ALICE, {
    title,
    start: `${day}T10:00:00`,
    timeZone: 'Europe/London',
    recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'weekly', count: 3 },
  })
  await suiteLogin(page, browserName, ALICE, `#/calendar/day/${day}`)
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  await page.locator('.cal-toolbar').getByRole('button', { name: 'Options' }).click()
  await page.getByRole('menuitem', { name: 'New event' }).click()
  const dialog = page.getByRole('dialog', { name: 'New event' })
  await dialog.getByLabel('Repeat').selectOption('custom')
  await dialog.getByRole('button', { name: 'Add alert' }).click()
  await dialog.getByRole('textbox', { name: 'Participants' }).fill('Bob Builder <bob@suite.test>')
  await fitsPhone(page, info, 'event-editor-full', [
    dialog.getByLabel('Title'),
    dialog.getByLabel('Repeat'),
    dialog.getByLabel('Alert 1'),
    dialog.getByRole('textbox', { name: 'Participants' }),
    dialog.getByRole('button', { name: 'Save' }),
    dialog.getByRole('button', { name: 'Cancel' }),
  ])
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await box(page, title).click()
  await page.locator('.event-popover').getByRole('button', { name: 'Edit' }).click()
  const edit = page.getByRole('dialog', { name: 'Edit event' })
  await edit.getByLabel('Title').fill(`${title} changed`)
  await edit.getByRole('button', { name: 'Save' }).click()
  const scope = page.getByRole('dialog', { name: 'Change a repeating event' })
  await expect(scope).toBeVisible()
  await fitsPhone(page, info, 'event-scope', [
    scope.getByRole('button', { name: 'This event' }),
    scope.getByRole('button', { name: 'All events' }),
    scope.getByRole('button', { name: 'Cancel' }),
  ])
})

test('WM-ALR-001: the alert box fits a phone and its Dismiss button is big enough to tap', async ({
  page,
  browserName,
}, info) => {
  test.skip(browserName === 'webkit', 'the event stream is blocked in the WebKit test login')
  await openReady(page, '#/calendar/day')
  await fireIn(ALICE, 4, { title: 'ALR-001 phone alert' })
  const box = page.getByRole('alert', { name: 'Calendar alerts' })
  await expect(box).toBeVisible({ timeout: 30_000 })
  const frame = await box.boundingBox()
  const viewport = page.viewportSize()
  expect(frame?.x).toBeGreaterThanOrEqual(0)
  expect((frame?.x ?? 0) + (frame?.width ?? 0)).toBeLessThanOrEqual(viewport?.width ?? 0)
  await page.screenshot({ path: evidence(`w7-event-alert-${info.project.name}`) })
  const dismiss = await box.getByRole('button', { name: 'Dismiss' }).boundingBox()
  expect(Math.min(dismiss?.width ?? 0, dismiss?.height ?? 0), 'tap target of Dismiss').toBeGreaterThanOrEqual(44)
})
