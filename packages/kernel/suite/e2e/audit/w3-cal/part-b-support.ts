import { accountOf, BOB, expect, type Json, jmap, principalId, Seed, test as base, type Who } from './support.ts'

export { ALICE, accountOf, BOB, expect, jmap, storedEvents, unique } from './support.ts'
export type { Json, Who }

/** What the Share dialog's levels grant (jmap-calendars §4, `PRESETS.calendar`). */
export const RIGHTS = {
  read: { mayReadFreeBusy: true, mayReadItems: true, mayUpdatePrivate: true },
  write: {
    mayReadFreeBusy: true,
    mayReadItems: true,
    mayWriteAll: true,
    mayWriteOwn: true,
    mayUpdatePrivate: true,
    mayRSVP: true,
  },
} as const

export const test = base.extend<{ bobSeed: Seed; busyRetries: void }>({
  /**
   * Opening a shared account makes more than `maxConcurrentRequests` calls at once; the webmail retries the one the
   * server refuses (client.ts `#whenRoom`), but the browser logs it as a 400. Only that answer passes.
   */
  busyRetries: [
    async ({ page, watch }, use) => {
      watch.allow(/response 400: POST \S+\/jmap\/api/)
      watch.allow(/console: Failed to load resource.*status of 400/)
      const answers: Promise<string>[] = []
      page.on('response', (r) => {
        if (r.status() === 400 && r.url().endsWith('/jmap/api')) answers.push(r.text().catch(() => 'unreadable'))
      })
      await use()
      for (const text of await Promise.all(answers)) expect(text).toContain('maxConcurrentRequests')
    },
    { auto: true },
  ],
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixtures a fixture uses from this pattern
  bobSeed: async ({}, use) => {
    const seed = new Seed(BOB)
    await use(seed)
    await seed.cleanup()
  },
})

export async function calendarsOf(who: Who): Promise<Json[]> {
  const [res] = await jmap(who, [['Calendar/get', { accountId: await accountOf(who), ids: null }, 'c']])
  return res?.list as Json[]
}

export async function calendarNamed(who: Who, name: string): Promise<Json | undefined> {
  return (await calendarsOf(who)).find((c) => c.name === name)
}

/** Gives `to` the rights of a level on one of `owner`'s calendars; `null` takes the share away. */
export async function shareCalendar(
  owner: Who,
  calendarId: string,
  to: Who,
  level: keyof typeof RIGHTS | null,
): Promise<void> {
  const accountId = await accountOf(owner)
  const pid = await principalId(owner, to)
  const [res] = await jmap(owner, [
    [
      'Calendar/set',
      { accountId, update: { [calendarId]: { [`shareWith/${pid}`]: level === null ? null : RIGHTS[level] } } },
      's',
    ],
  ])
  if (res?.updated?.[calendarId] === undefined) throw new Error(`Calendar/set shareWith: ${JSON.stringify(res)}`)
}

/** Every calendar of `who` visible again, for a test that hid some. */
export async function showAllCalendars(who: Who): Promise<void> {
  const accountId = await accountOf(who)
  const update = Object.fromEntries((await calendarsOf(who)).map((c) => [c.id, { isVisible: true }]))
  await jmap(who, [['Calendar/set', { accountId, update }, 'c']])
}
