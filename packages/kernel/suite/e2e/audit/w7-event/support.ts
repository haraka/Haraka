import { expect, type Locator, type Page, test as base } from '@playwright/test'

export const ALICE = { username: 'alice@suite.test', password: 'alice-dev-password' }
export const BOB = { username: 'bob@suite.test', password: 'bob-dev-password' }
export type User = typeof ALICE

export const baseUrl = (): string => process.env.WEBMAIL_SUITE_URL as string
const basic = (u: User): string => `Basic ${Buffer.from(`${u.username}:${u.password}`).toString('base64')}`

// biome-ignore lint/suspicious/noExplicitAny: JMAP answers are walked loosely by the tests
export type Json = Record<string, any>

/**
 * Console errors, uncaught page errors, failed requests and 4xx/5xx answers of a test's page. A test lists the ones it
 * provokes in `expected` (substring of the message); the others fail the test at its end.
 */
export interface Watch {
  readonly problems: string[]
  expected: string[]
}

export const test = base.extend<{ watch: Watch }>({
  watch: [
    async ({ page }, use) => {
      const watch: Watch = { problems: [], expected: [] }
      // the sign-in page asks who is signed in and is told 401
      const signedOut = (url: string): boolean => url.endsWith('/auth/session')
      page.on('console', (m) => {
        if (m.type() === 'error' && !signedOut(m.location().url))
          watch.problems.push(`console: ${m.text()} ${m.location().url}`)
      })
      page.on('pageerror', (e) => watch.problems.push(`pageerror: ${e.message}`))
      page.on('requestfailed', (r) => {
        const why = r.failure()?.errorText ?? ''
        // a reload or navigation aborts the open event stream; the WebKit test login blocks it on purpose
        const stream =
          r.url().includes('/eventsource') &&
          /ERR_ABORTED|NS_BINDING_ABORTED|cancelled|Blocked by Web Inspector/i.test(why)
        if (!stream && !/ERR_ABORTED|NS_BINDING_ABORTED/i.test(why))
          watch.problems.push(`requestfailed: ${r.url()} ${why}`)
      })
      page.on('response', (r) => {
        if (r.status() < 400 || (r.status() === 401 && signedOut(r.url()))) return
        const entry = `http ${r.status()}: ${r.url()}`
        const at = watch.problems.push(entry) - 1
        // what the server said, for the failure message
        void r.text().then(
          (body) => {
            watch.problems[at] = `${entry} ${body.slice(0, 300)}`
          },
          () => {},
        )
      })
      await use(watch)
      // the client sends such a request again (RFC 8620 §3.6.1); the browser still logs the 400 of a busy page boot
      const busy = watch.problems.some((p) => p.includes('maxConcurrentRequests'))
      const unexpected = watch.problems.filter(
        (p) =>
          !watch.expected.some((e) => p.includes(e)) &&
          !p.includes('maxConcurrentRequests') &&
          !(
            busy &&
            p.startsWith('console: Failed to load resource') &&
            p.includes('status of 400') &&
            p.includes('/jmap/api')
          ),
      )
      expect(unexpected, 'console errors, failed requests or error answers').toEqual([])
    },
    { auto: true },
  ],
})
export { expect }

export async function login(page: Page, hash = '', user: User = ALICE): Promise<void> {
  await page.goto(`/webmail/${hash}`)
  await page.getByLabel('Email address').fill(user.username)
  await page.getByLabel('Password').fill(user.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  if (hash.includes('/calendar')) await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
}

const CALENDARS = 'urn:ietf:params:jmap:calendars'

/** One JMAP request as `user`, outside the browser (Basic auth); returns the method responses' bodies. */
export async function jmap(user: User, calls: [string, Json][], accountId?: string): Promise<Json[]> {
  const account = accountId ?? (await accountOf(user))
  const res = await fetch(`${baseUrl()}/jmap/api`, {
    method: 'POST',
    headers: { authorization: basic(user), 'content-type': 'application/json' },
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', CALENDARS, 'urn:ietf:params:jmap:principals'],
      // PushSubscription/set belongs to no account
      methodCalls: calls.map(([name, args], i) => [
        name,
        name.startsWith('PushSubscription/') ? args : { accountId: account, ...args },
        `c${i}`,
      ]),
    }),
  })
  if (!res.ok) throw new Error(`JMAP ${res.status}: ${await res.text()}`)
  const out = ((await res.json()) as { methodResponses: [string, Json, string][] }).methodResponses
  for (const [name, body] of out) if (name === 'error') throw new Error(`JMAP error: ${JSON.stringify(body)}`)
  return out.map((r) => r[1])
}

export async function sessionOf(user: User): Promise<Json> {
  return (await (await fetch(`${baseUrl()}/jmap/session`, { headers: { authorization: basic(user) } })).json()) as Json
}

export async function accountOf(user: User): Promise<string> {
  return (await sessionOf(user)).primaryAccounts[CALENDARS] as string
}

/** The user's calendars (id, name, isDefault). */
export async function calendarsOf(user: User): Promise<Json[]> {
  return ((await jmap(user, [['Calendar/get', { ids: null }]]))[0] as Json).list
}

export async function defaultCalendarId(user: User): Promise<string> {
  const list = await calendarsOf(user)
  return (list.find((c) => c.isDefault) ?? (list[0] as Json)).id as string
}

/** Events of the user whose title is `title` (all of them: series come as one event). */
export async function eventsTitled(user: User, title: string, accountId?: string): Promise<Json[]> {
  const [q] = await jmap(user, [['CalendarEvent/query', { filter: { text: title } }]], accountId)
  const ids = (q as Json).ids as string[]
  if (ids.length === 0) return []
  const [got] = await jmap(user, [['CalendarEvent/get', { ids }]], accountId)
  return ((got as Json).list as Json[]).filter((e) => e.title === title)
}

/** Every event of the user's account (series come as one event). */
export async function allEvents(user: User, accountId?: string): Promise<Json[]> {
  const [q] = await jmap(user, [['CalendarEvent/query', {}]], accountId)
  const ids = (q as Json).ids as string[]
  if (ids.length === 0) return []
  return (((await jmap(user, [['CalendarEvent/get', { ids }]], accountId))[0] as Json).list as Json[]) ?? []
}

/** The calendar called `name`, made when the user has none of that name. */
export async function ensureCalendar(user: User, name: string, extra: Json = {}): Promise<string> {
  const found = (await calendarsOf(user)).find((c) => c.name === name)
  if (found) return found.id as string
  const [set] = await jmap(user, [['Calendar/set', { create: { c: { name, ...extra } } }]])
  const id = (set as Json).created?.c?.id as string | undefined
  if (id === undefined) throw new Error(`calendar not created: ${JSON.stringify(set)}`)
  return id
}

/** Creates an event as `user` through JMAP; returns its id. */
export async function createEvent(user: User, props: Json, accountId?: string): Promise<string> {
  const calendarId = props.calendarIds ? undefined : await defaultCalendarId(user)
  const [set] = await jmap(
    user,
    [
      [
        'CalendarEvent/set',
        {
          create: {
            e: {
              '@type': 'Event',
              ...(calendarId ? { calendarIds: { [calendarId]: true } } : {}),
              duration: 'PT1H',
              ...props,
            },
          },
        },
      ],
    ],
    accountId,
  )
  const made = (set as Json).created?.e?.id as string | undefined
  if (made === undefined) throw new Error(`event not created: ${JSON.stringify(set)}`)
  return made
}

export async function eventOf(user: User, id: string, accountId?: string): Promise<Json> {
  return (((await jmap(user, [['CalendarEvent/get', { ids: [id] }]], accountId))[0] as Json).list as Json[])[0] as Json
}

export const day = (page: Page, date: string): Locator => page.locator(`.cal-col[data-day="${date}"]`)
export const box = (page: Page, title: string): Locator => page.locator(`.event-box[data-event="${title}"]`)

export interface Fields {
  title?: string
  start?: [string, string]
  end?: [string, string]
  zone?: string
  location?: string
  description?: string
  participants?: string
}

/** The New event dialog from the sidebar button. */
export async function newEvent(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'New event' }).click()
  const dialog = page.getByRole('dialog', { name: 'New event' })
  await expect(dialog.getByLabel('Title')).toBeFocused()
  return dialog
}

export async function fill(dialog: Locator, f: Fields): Promise<void> {
  if (f.title !== undefined) await dialog.getByLabel('Title').fill(f.title)
  if (f.start) {
    await dialog.getByLabel('Starts').fill(f.start[0])
    if (f.start[1]) await dialog.getByLabel('Start time').fill(f.start[1])
  }
  if (f.end) {
    await dialog.getByLabel('Ends', { exact: true }).fill(f.end[0])
    if (f.end[1]) await dialog.getByLabel('End time').fill(f.end[1])
  }
  if (f.zone !== undefined) await dialog.getByLabel('Time zone').fill(f.zone)
  if (f.location !== undefined) await dialog.getByLabel('Location').fill(f.location)
  if (f.description !== undefined) await dialog.getByLabel('Description').fill(f.description)
  if (f.participants !== undefined) await dialog.getByRole('textbox', { name: 'Participants' }).fill(f.participants)
}

/** A new timed event of an hour on `date` at `time`, saved. */
export async function makeEvent(
  page: Page,
  title: string,
  date: string,
  time = '09:00',
  extra: Fields = {},
  configure?: (dialog: Locator) => Promise<void>,
): Promise<void> {
  const dialog = await newEvent(page)
  const end = `${String(Number(time.slice(0, 2)) + 1).padStart(2, '0')}:${time.slice(3)}`
  await fill(dialog, { title, start: [date, time], end: [date, end], ...extra })
  if (configure) await configure(dialog)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
}

/** Opens the Edit event dialog of the event box `title` (or its nth occurrence). */
export async function openEdit(page: Page, target: Locator): Promise<Locator> {
  await target.click()
  await page
    .locator('.event-popover')
    .getByRole('button', { name: /^(Edit|Open)$/ })
    .click()
  return page.getByRole('dialog', { name: 'Edit event' })
}

/** "2027-03-01" plus `n` days. */
export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

/** `YYYY-MM-DDTHH:MM:SS` of `ms` in UTC: a JSCalendar LocalDateTime for a UTC event. */
export const localUtc = (ms: number): string => new Date(ms).toISOString().slice(0, 19)

/** Where a bug's screenshot goes for the audit report. */
export const evidence = (id: string): string =>
  `/Users/matt/Dev/research/haraka-e2e-audit-2026/evidence/w7-event/${id}.png`

/** The principal id of a user, as another user's `shareWith` names it. */
export async function principalOf(asUser: User, email: string): Promise<string> {
  const [q] = await jmap(asUser, [['Principal/query', { filter: { email } }]])
  return ((q as Json).ids as string[])[0] as string
}

/** A calendar of `owner` shared with `guest` with `rights`; returns its id. */
export async function sharedCalendar(owner: User, guest: User, name: string, rights: Json): Promise<string> {
  const id = await ensureCalendar(owner, name)
  const principal = await principalOf(owner, guest.username)
  await jmap(owner, [['Calendar/set', { update: { [id]: { [`shareWith/${principal}`]: rights } } }]])
  return id
}

/** Opens the calendar signed in as `user` once the event stream is open: an alert sent from now on reaches the page. */
export async function openReady(page: Page, hash = '#/calendar/week', user: User = ALICE): Promise<void> {
  const stream = page.waitForResponse((r) => r.url().includes('eventsource'))
  await login(page, hash, user)
  await stream
}

/** `YYYY-MM-DDTHH:MM:SS` of the instant `ms` as a wall clock in `zone`. */
export function localIn(zone: string, ms: number): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(ms)
      .map((x) => [x.type, x.value]),
  )
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`
}

export interface Fired {
  readonly id: string
  readonly alertId: string
  /** When the alert falls due (epoch ms). */
  readonly due: number
}

/**
 * An event whose alert falls due `seconds` from now: it starts then, in UTC, with an alert at its start (or, with
 * `before`, that long before a start `before` seconds later).
 */
export async function fireIn(
  user: User,
  seconds: number,
  props: Json = {},
  before = 0,
  accountId?: string,
): Promise<Fired> {
  const due = Math.ceil((Date.now() + seconds * 1000) / 1000) * 1000
  const start = due + before * 1000
  const zone = (props.timeZone as string | undefined) ?? 'Etc/UTC'
  const id = await createEvent(
    user,
    {
      start: localIn(zone, start),
      timeZone: zone,
      alerts: {
        a1: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: before ? `-PT${before}S` : 'PT0S' } },
      },
      ...props,
    },
    accountId,
  )
  return { id, alertId: 'a1', due }
}

/** Deletes the user's events that repeat and whose title starts with `prefix`, so a series without an end leaves no trace in later views. */
export async function removeSeries(user: User, prefix: string): Promise<void> {
  const ids = (await allEvents(user))
    .filter((e) => String(e.title ?? '').startsWith(prefix) && (e.recurrenceRule ?? e.recurrenceRules))
    .map((e) => e.id as string)
  if (ids.length) await jmap(user, [['CalendarEvent/set', { destroy: ids }]])
}
