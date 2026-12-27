import { randomUUID } from 'node:crypto'
import { expect, type Page, test as base } from '@playwright/test'
import { suiteLogin } from '../../webmail/phone.ts'

export const ALICE = { username: 'alice@suite.test', password: 'alice-dev-password' }
export const BOB = { username: 'bob@suite.test', password: 'bob-dev-password' }
export type Who = typeof ALICE
// biome-ignore lint/suspicious/noExplicitAny: JMAP answers, read loosely by the tests
export type Json = Record<string, any>

export const serverUrl = (): string => process.env.WEBMAIL_SUITE_URL as string
const basic = (w: Who): string => `Basic ${Buffer.from(`${w.username}:${w.password}`).toString('base64')}`
const USING = [
  'urn:ietf:params:jmap:core',
  'urn:ietf:params:jmap:mail',
  'urn:ietf:params:jmap:calendars',
  'urn:ietf:params:jmap:principals',
]

/** One JMAP request as `who` over HTTP Basic: set-up and server-side checks outside the browser. */
export async function jmap(who: Who, calls: [string, Json, string][]): Promise<Json[]> {
  const res = await fetch(`${serverUrl()}/jmap/api`, {
    method: 'POST',
    headers: { authorization: basic(who), 'content-type': 'application/json' },
    body: JSON.stringify({ using: USING, methodCalls: calls }),
  })
  if (!res.ok) throw new Error(`JMAP ${res.status}: ${await res.text()}`)
  return ((await res.json()) as { methodResponses: [string, Json, string][] }).methodResponses.map((r) => r[1])
}

const accounts = new Map<string, string>()
/** The account id of `who`'s own calendars. */
export async function accountOf(who: Who): Promise<string> {
  const known = accounts.get(who.username)
  if (known !== undefined) return known
  const res = await fetch(`${serverUrl()}/.well-known/jmap`, { headers: { authorization: basic(who) } })
  const id = ((await res.json()) as Json).primaryAccounts['urn:ietf:params:jmap:calendars'] as string
  accounts.set(who.username, id)
  return id
}

export async function principalId(who: Who, of: Who): Promise<string> {
  const [res] = await jmap(who, [['Principal/get', { accountId: await accountOf(who), ids: null }, 'p']])
  const found = ((res?.list ?? []) as Json[]).find((p) => p.email === of.username)
  if (found === undefined) throw new Error(`no principal for ${of.username}`)
  return found.id
}

export interface EventSeed {
  title: string
  /** Wall clock `YYYY-MM-DDTHH:MM` in `zone`. */
  start: string
  /** ISO 8601 duration; an all-day event counts whole days (`P1D`). */
  duration?: string
  zone?: string | null
  allDay?: boolean
  calendarId?: string
  location?: string
  description?: string
  rule?: Json
  participants?: Json
  overrides?: Json
}

/** What a test made on the server, removed when the test ends. */
export class Seed {
  readonly #who: Who
  readonly #events: string[] = []
  readonly #calendars: string[] = []

  constructor(who: Who) {
    this.#who = who
  }

  async defaultCalendar(): Promise<string> {
    const [res] = await jmap(this.#who, [['Calendar/get', { accountId: await accountOf(this.#who), ids: null }, 'c']])
    const list = res?.list as Json[]
    return (list.find((c) => c.isDefault) ?? list[0])?.id
  }

  async calendar(name: string, extra: Json = {}): Promise<string> {
    const accountId = await accountOf(this.#who)
    const [res] = await jmap(this.#who, [['Calendar/set', { accountId, create: { c: { name, ...extra } } }, 'c']])
    const id = res?.created?.c?.id as string | undefined
    if (id === undefined) throw new Error(`Calendar/set: ${JSON.stringify(res)}`)
    this.#calendars.push(id)
    return id
  }

  async event(seed: EventSeed): Promise<string> {
    const accountId = await accountOf(this.#who)
    const calendarId = seed.calendarId ?? (await this.defaultCalendar())
    const zone = seed.zone === undefined ? 'Europe/London' : seed.zone
    const props: Json = {
      '@type': 'Event',
      calendarIds: { [calendarId]: true },
      title: seed.title,
      start: seed.allDay ? `${seed.start.slice(0, 10)}T00:00:00` : `${seed.start}:00`,
      duration: seed.duration ?? (seed.allDay ? 'P1D' : 'PT1H'),
      ...(seed.allDay ? { showWithoutTime: true } : zone === null ? {} : { timeZone: zone }),
      ...(seed.location ? { locations: { l1: { '@type': 'Location', name: seed.location } } } : {}),
      ...(seed.description ? { description: seed.description } : {}),
      ...(seed.rule ? { recurrenceRule: { '@type': 'RecurrenceRule', ...seed.rule } } : {}),
      ...(seed.participants ? { participants: seed.participants } : {}),
      ...(seed.overrides ? { recurrenceOverrides: seed.overrides } : {}),
    }
    const [res] = await jmap(this.#who, [['CalendarEvent/set', { accountId, create: { e: props } }, 'e']])
    const id = res?.created?.e?.id as string | undefined
    if (id === undefined) throw new Error(`CalendarEvent/set: ${JSON.stringify(res)}`)
    this.#events.push(id)
    return id
  }

  /** An event the UI made: it goes when the test ends too. */
  adopt(id: string): void {
    this.#events.push(id)
  }

  async cleanup(): Promise<void> {
    const accountId = await accountOf(this.#who)
    const calls: [string, Json, string][] = []
    if (this.#events.length) calls.push(['CalendarEvent/set', { accountId, destroy: this.#events }, 'e'])
    // the events of a deleted calendar go with it; a stale id is only a notDestroyed
    if (this.#calendars.length)
      calls.push(['Calendar/set', { accountId, destroy: this.#calendars, onDestroyRemoveEvents: true }, 'c'])
    if (calls.length) await jmap(this.#who, calls)
  }
}

/** Everything alice's account holds with `title` in it, for checks of what the server stored. */
export async function storedEvents(who: Who, filter: Json): Promise<Json[]> {
  const accountId = await accountOf(who)
  const [q] = await jmap(who, [['CalendarEvent/query', { accountId, filter }, 'q']])
  const ids = (q?.ids ?? []) as string[]
  if (ids.length === 0) return []
  const [got] = await jmap(who, [['CalendarEvent/get', { accountId, ids }, 'g']])
  return got?.list as Json[]
}

/** A title no other test uses, so a search or a count is not disturbed by the rest of the run. */
export const unique = (word: string): string => `${word} ${randomUUID().slice(0, 6)}`

/** Console errors, page errors, failed requests and 4xx/5xx answers of one page, minus what a test lets pass. */
export class Watch {
  readonly problems: string[] = []
  /** The session probe before sign-in is an expected 401, which the browser also logs as a console error. */
  readonly #allowed: RegExp[] = [/response 401: GET \S+\/auth\/session/, /console: Failed to load resource.*401/]

  constructor(page: Page) {
    page.on('pageerror', (e) => this.problems.push(`pageerror: ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') this.problems.push(`console: ${m.text()}`)
    })
    page.on('requestfailed', (r) =>
      this.problems.push(`requestfailed: ${r.method()} ${r.url()} ${r.failure()?.errorText}`),
    )
    page.on('response', (r) => {
      if (r.status() >= 400) this.problems.push(`response ${r.status()}: ${r.request().method()} ${r.url()}`)
    })
  }

  /** Lets a problem matching `pattern` pass: the test makes it happen on purpose. */
  allow(pattern: RegExp): void {
    this.#allowed.push(pattern)
  }

  unexpected(): string[] {
    return this.problems.filter((p) => !this.#allowed.some((a) => a.test(p)))
  }
}

export const test = base.extend<{
  busy: undefined
  watch: Watch
  seed: Seed
  open: (hash?: string, who?: Who) => Promise<void>
}>({
  watch: [
    async ({ page }, use) => {
      const watch = new Watch(page)
      await use(watch)
      // a stream the page closes when the test ends is no failure
      expect(
        watch.unexpected().filter((p) => !/eventsource|ERR_ABORTED/.test(p)),
        'console and network problems',
      ).toEqual([])
    },
    { auto: true },
  ],
  /**
   * The server answers a request over its limit of concurrent requests per account with a 400 and the app retries it.
   * Two workers, their pages and the seeding of alice together reach that now and then: that 400 is no failure.
   */
  busy: [
    async ({ page, watch }, use) => {
      page.on('response', async (r) => {
        if (r.status() !== 400 || !r.url().endsWith('/jmap/api')) return
        if (!(await r.text().catch(() => '')).includes('maxConcurrentRequests')) return
        watch.allow(/response 400: POST \S+\/jmap\/api/)
        watch.allow(/console: Failed to load resource.*status of 400/)
      })
      await use(undefined)
    },
    { auto: true },
  ],
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixtures a fixture uses from this pattern
  seed: async ({}, use) => {
    const seed = new Seed(ALICE)
    await use(seed)
    await seed.cleanup()
  },
  open: async ({ page, browserName }, use) => {
    await use(async (hash = '', who = ALICE) => {
      await suiteLogin(page, browserName, who, hash)
    })
  },
})

export { expect }
