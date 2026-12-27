import { ALICE, BOB, createEvent, expect, fireIn, localIn, login, test } from './support.ts'
import { startEndpoint } from './push-endpoint.ts'

test.describe('alerts as Web Push', () => {
  test('WM-ALR-010: a server-made CalendarAlert push: title, body with the zone, tag and url', async () => {
    const endpoint = await startEndpoint(ALICE, ['CalendarAlert'])
    try {
      // an event in Toronto whose 10-minute alert falls due in a few seconds
      const start = Math.ceil((Date.now() + 600_000 + 3000) / 1000) * 1000
      const noisy = `ALR-010\u202ebell   end ${'z'.repeat(150)}`
      const id = await createEvent(ALICE, {
        title: noisy,
        start: localIn('America/Toronto', start),
        timeZone: 'America/Toronto',
        alerts: { a1: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT10M' } } },
      })
      const m = await endpoint.next((x) => x.tag === `alert-${id}-a1`)
      expect(m).toMatchObject({
        '@type': 'CalendarAlert',
        title: `ALR-010 bell end ${'z'.repeat(150)}`.slice(0, 100),
        tag: `alert-${id}-a1`,
      })
      expect(m.body).toMatch(/^Starts in 10 minutes \(\d{1,2}:\d{2}[\s\u202f\u00a0][AP]M America\/Toronto\)$/)
      expect(m.url).toBe(`#/calendar/day/${localIn('America/Toronto', start).slice(0, 10)}`)
      // the title is empty: "(No title)"; an all day event due today: "All day today"
      const untitled = await fireIn(ALICE, 3, { title: '' })
      expect(await endpoint.next((x) => x.tag === `alert-${untitled.id}-a1`)).toMatchObject({ title: '(No title)' })
      const today = new Date(Date.now() + 5000).toISOString().slice(0, 10)
      const allDay = Math.ceil((Date.now() + 5000) / 1000) * 1000
      const dayId = await createEvent(ALICE, {
        title: 'ALR-010 all day',
        start: `${today}T00:00:00`,
        showWithoutTime: true,
        duration: 'P1D',
        alerts: {
          a1: {
            '@type': 'Alert',
            trigger: { '@type': 'OffsetTrigger', offset: `PT${(allDay - Date.parse(`${today}T00:00:00Z`)) / 1000}S` },
          },
        },
      })
      expect(await endpoint.next((x) => x.tag === `alert-${dayId}-a1`)).toMatchObject({
        body: 'All day today',
        url: `#/calendar/day/${today}`,
      })
    } finally {
      await endpoint.close()
    }
  })

  test('WM-ALR-011: the push is worded in the language of the account (fr-CA)', async ({ page }) => {
    await login(page, '#/settings/appearance', BOB)
    await page.getByLabel('Language').selectOption('fr-CA')
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
    const endpoint = await startEndpoint(BOB, ['CalendarAlert'])
    try {
      const start = Math.ceil((Date.now() + 600_000 + 3000) / 1000) * 1000
      const id = await createEvent(BOB, {
        title: '',
        start: localIn('America/Toronto', start),
        timeZone: 'America/Toronto',
        alerts: { a1: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT10M' } } },
      })
      const m = await endpoint.next((x) => x.tag === `alert-${id}-a1`)
      expect(m.title).toBe('(Sans titre)')
      expect(m.body).toMatch(/^Commence dans 10\sminutes \(\d{1,2}[^)]*\d{2} America\/Toronto\)$/)
    } finally {
      await endpoint.close()
      await page.getByLabel('Langue').selectOption('en')
    }
  })

  test('WM-ALR-012: no push for a cancelled event or one the user declined', async () => {
    const endpoint = await startEndpoint(ALICE, ['CalendarAlert'])
    try {
      const declined = {
        me: {
          '@type': 'Participant',
          name: 'Alice',
          email: ALICE.username,
          calendarAddress: `mailto:${ALICE.username}`,
          roles: { attendee: true },
          participationStatus: 'declined',
        },
        org: {
          '@type': 'Participant',
          name: 'Bob',
          email: BOB.username,
          calendarAddress: `mailto:${BOB.username}`,
          roles: { owner: true },
          participationStatus: 'accepted',
        },
      }
      const cancelled = await fireIn(ALICE, 3, { title: 'ALR-012 cancelled', status: 'cancelled' })
      const refused = await fireIn(ALICE, 4, {
        title: 'ALR-012 declined',
        participants: declined,
        replyTo: { imip: `mailto:${BOB.username}` },
      })
      const wanted = await fireIn(ALICE, 8, { title: 'ALR-012 wanted' })
      await endpoint.next((x) => x.tag === `alert-${wanted.id}-a1`)
      const tags = endpoint.messages.map((m) => m.tag)
      expect(tags).not.toContain(`alert-${cancelled.id}-a1`)
      expect(tags).not.toContain(`alert-${refused.id}-a1`)
    } finally {
      await endpoint.close()
    }
  })
})
