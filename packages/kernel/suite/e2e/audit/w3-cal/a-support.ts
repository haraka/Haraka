import { expect, type Locator, type Page } from '@playwright/test'
import { ALICE, accountOf, BOB, type Json, jmap, principalId, storedEvents, test as base, type Who } from './support.ts'

export { ALICE, accountOf, BOB, expect, type Json, jmap, storedEvents, unique } from './support.ts'

/** A JSCalendar participant as the server stores it (draft-35 shape). */
export const person = (name: string, email: string, participationStatus: string, isOwner = false): Json => ({
  '@type': 'Participant',
  name,
  calendarAddress: `mailto:${email}`,
  participationStatus,
  ...(isOwner ? { isOwner: true } : {}),
})

export const test = base.extend<{
  /** Registers a title: every event of that title in alice's and bob's account is removed when the test ends. */
  track: (title: string) => string
  traffic: undefined
}>({
  /** Remembers when the page last talked to the JMAP API, for `settled`. */
  traffic: [
    async ({ page }, use) => {
      const state = { open: 0, last: Date.now() }
      traffic.set(page, state)
      const done = () => {
        state.open = Math.max(0, state.open - 1)
        state.last = Date.now()
      }
      // a reload abandons the requests in flight without a failure event
      page.on('load', () => {
        state.open = 0
        state.last = Date.now()
      })
      page.on('request', (r) => {
        if (!r.url().endsWith('/jmap/api')) return
        state.open++
        state.last = Date.now()
      })
      page.on('requestfinished', (r) => r.url().endsWith('/jmap/api') && done())
      page.on('requestfailed', (r) => r.url().endsWith('/jmap/api') && done())
      await use(undefined)
    },
    { auto: true },
  ],
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixture's needs from this pattern
  track: async ({}, use) => {
    const titles: string[] = []
    await use((title) => {
      titles.push(title)
      return title
    })
    for (const who of [ALICE, BOB]) {
      const accountId = await accountOf(who)
      for (const text of titles) {
        const ids = (await storedEvents(who, { text })).filter((e) => String(e.title).includes(text)).map((e) => e.id)
        if (ids.length)
          await jmap(who, [['CalendarEvent/set', { accountId, destroy: ids, sendSchedulingMessages: false }, 'x']])
      }
    }
  },
})

/** Bob invites alice (the server delivers the copy to her calendar, RFC 6638); alice is then an invitee. */
export async function inviteAlice(title: string, start: string, duration = 'PT1H'): Promise<void> {
  const accountId = await accountOf(BOB)
  const [cals] = await jmap(BOB, [['Calendar/get', { accountId, ids: null }, 'c']])
  const list = cals?.list as Json[]
  const calendarId = (list.find((c) => c.isDefault) ?? list[0])?.id
  const [res] = await jmap(BOB, [
    [
      'CalendarEvent/set',
      {
        accountId,
        sendSchedulingMessages: true,
        create: {
          e: {
            '@type': 'Event',
            calendarIds: { [calendarId]: true },
            title,
            start: `${start}:00`,
            timeZone: 'Europe/London',
            duration,
            participants: {
              o: person('Bob Builder', BOB.username, 'accepted', true),
              g: person('Alice', ALICE.username, 'needs-action'),
            },
          },
        },
      },
      'e',
    ],
  ])
  if (res?.created?.e === undefined) throw new Error(`bob invites alice: ${JSON.stringify(res)}`)
}

/** Alice gives bob read-only rights on one of her calendars (the Share dialog's "read" level); `null` takes them back. */
export async function shareReadOnly(calendarId: string, on: boolean): Promise<void> {
  const accountId = await accountOf(ALICE)
  const pid = await principalId(ALICE, BOB)
  const rights = on ? { mayReadFreeBusy: true, mayReadItems: true, mayUpdatePrivate: true } : null
  const [res] = await jmap(ALICE, [
    ['Calendar/set', { accountId, update: { [calendarId]: { [`shareWith/${pid}`]: rights } } }, 's'],
  ])
  if (res?.updated?.[calendarId] === undefined) throw new Error(`Calendar/set shareWith: ${JSON.stringify(res)}`)
}

const traffic = new WeakMap<Page, { open: number; last: number }>()

/**
 * Waits until the page has no JMAP request in flight and has sent none for a moment. A screen that loads its
 * identities or events after the first paint re-renders then, and a re-render closes the gap in which a test
 * clicked.
 */
export async function settled(page: Page): Promise<void> {
  await expect
    .poll(
      () => {
        const state = traffic.get(page)
        return state !== undefined && state.open === 0 && Date.now() - state.last > 400
      },
      { timeout: 20_000 },
    )
    .toBe(true)
}

export async function ready(page: Page): Promise<void> {
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  await settled(page)
}
export const box = (page: Page, title: string): Locator => page.locator(`.event-box[data-event="${title}"]`)
export const popover = (page: Page, title: string): Locator => page.getByRole('dialog', { name: title, exact: true })
export const scope = (page: Page, verb: 'Change' | 'Delete'): Locator =>
  page.getByRole('dialog', { name: `${verb} a repeating event` })

/** Mouse down at `from`, a path of steps, up at the end; the first move is past the drag threshold. */
export async function dragBy(
  page: Page,
  target: Locator,
  dx: number,
  dy: number,
  from: 'top' | 'bottom' = 'top',
): Promise<void> {
  await target.scrollIntoViewIfNeeded()
  const b = await target.boundingBox()
  if (b === null) throw new Error('no box to drag')
  const x = b.x + b.width / 2
  const y = from === 'top' ? b.y + 5 : b.y + b.height - 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + dx / 4, y + dy / 4, { steps: 3 })
  await page.mouse.move(x + dx, y + dy, { steps: 6 })
  await page.mouse.up()
}

/** The events stored with `title` in alice's account, by start. */
export async function stored(title: string): Promise<Json[]> {
  return (await storedEvents(ALICE, { text: title }))
    .filter((e) => String(e.title).includes(title))
    .toSorted((a, b) => String(a.start).localeCompare(String(b.start)))
}

export type { Who }
