import {
  ALICE,
  BOB,
  accountOf,
  createEvent,
  expect,
  evidence,
  jmap,
  localIn,
  openReady,
  sharedCalendar,
  test,
  type Json,
} from './support.ts'

test.use({ timezoneId: 'America/New_York', locale: 'en-GB' })

test('WM-ALR-015: an alert of an event on a shared calendar names the event', async ({ page }) => {
  test.fail(
    true,
    'BUG w7-event-02: the page looks the alerting event up in alice\'s own account, so a shared calendar\'s alert reads "(No title)" with no time',
  )
  const bobAccount = await accountOf(BOB)
  const shared = await sharedCalendar(BOB, ALICE, 'ALR-015 shared', {
    mayReadItems: true,
    mayWriteAll: true,
    mayWriteOwn: true,
    mayUpdatePrivate: true,
    mayRSVP: true,
  })
  await jmap(ALICE, [['Calendar/set', { update: { [shared]: { isSubscribed: true, isVisible: true } } }]], bobAccount)
  const due = Math.ceil((Date.now() + 6000) / 1000) * 1000
  const id = await createEvent(BOB, {
    title: 'ALR-015 shared event',
    start: localIn('Etc/UTC', due),
    timeZone: 'Etc/UTC',
    calendarIds: { [shared]: true },
  })
  await openReady(page)
  // the sharee's own alert, written to the owner's event for the sharee alone
  const [set] = await jmap(
    ALICE,
    [
      [
        'CalendarEvent/set',
        {
          update: {
            [id]: { alerts: { mine: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: 'PT0S' } } } },
          },
        },
      ],
    ],
    bobAccount,
  )
  expect((set as Json).updated, JSON.stringify(set)).toBeTruthy()
  const rows = page.getByRole('alert', { name: 'Calendar alerts' }).locator('.cal-alert')
  await expect(rows).toHaveCount(1, { timeout: 30_000 })
  await page.screenshot({ path: evidence('w7-event-02') })
  await expect(rows.first().locator('strong')).toHaveText('ALR-015 shared event', { timeout: 2000 })
})
