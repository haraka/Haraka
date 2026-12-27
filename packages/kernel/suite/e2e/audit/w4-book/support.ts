import { mkdir } from 'node:fs/promises'
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  request,
  test as base,
} from '@playwright/test'
import { suiteLogin } from '../../webmail/phone.ts'
import { bookOrigin, reachMailDomain } from '../../webmail/suite/mail-domain.ts'

export const OPERATOR = { username: 'admin@suite.test', password: 'admin-dev-password' }
export const DOMAIN = 'suite.test'

export interface User {
  readonly username: string
  readonly password: string
}

// biome-ignore lint/suspicious/noExplicitAny: JMAP JSON is walked freely by tests
export type Json = Record<string, any>

export const base_ = () => process.env.WEBMAIL_SUITE_URL as string

const unique = (p: string) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

/** A fresh account of the mail domain, made through the operator API; each test group owns its mailbox and calendars. */
export async function newUser(prefix: string, url = base_()): Promise<User> {
  const api = await request.newContext({ baseURL: url })
  try {
    const login = await api.post('/auth/login', { data: OPERATOR })
    const { csrfToken } = (await login.json()) as { csrfToken: string }
    // the session cookie is Secure, which the request context does not send to http://127.0.0.1
    const cookie = (login.headers()['set-cookie'] ?? '').split(';')[0] as string
    const username = `${unique(prefix)}@${DOMAIN}`
    const password = 'audit-user-password-1'
    const res = await api.post('/api/v1/directory/principals', {
      headers: { cookie, 'x-csrf-token': csrfToken },
      data: { name: username, emails: [username], password, displayName: prefix },
    })
    expect(res.status(), await res.text()).toBe(201)
    return { username, password }
  } finally {
    await api.dispose()
  }
}

export const CAP = {
  core: 'urn:ietf:params:jmap:core',
  mail: 'urn:ietf:params:jmap:mail',
  calendars: 'urn:ietf:params:jmap:calendars',
  parse: 'urn:ietf:params:jmap:calendars:parse',
  booking: 'https://harakamail.com/jmap/booking',
} as const

/** One account's JMAP over HTTP Basic: set-up and read-back outside the browser. */
export class Jmap {
  readonly auth: string
  readonly user: User
  readonly url: string
  constructor(user: User, url = base_()) {
    this.user = user
    this.url = url
    this.auth = `Basic ${Buffer.from(`${user.username}:${user.password}`).toString('base64')}`
  }

  async session(): Promise<Json> {
    return (await (await fetch(`${this.url}/jmap/session`, { headers: { authorization: this.auth } })).json()) as Json
  }

  async account(capability: string): Promise<string> {
    return (await this.session()).primaryAccounts[capability] as string
  }

  async call(method: string, args: (accountId: string) => Json, capability: string = CAP.calendars): Promise<Json> {
    const accountId = await this.account(capability)
    const res = await fetch(`${this.url}/jmap/api`, {
      method: 'POST',
      headers: { authorization: this.auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        using: Object.values(CAP),
        methodCalls: [[method, { accountId, ...args(accountId) }, 'a']],
      }),
    })
    expect(res.ok, await res.clone().text()).toBe(true)
    const [name, body] = ((await res.json()) as { methodResponses: [string, Json, string][] }).methodResponses[0] as [
      string,
      Json,
      string,
    ]
    expect(name, JSON.stringify(body)).not.toBe('error')
    return body
  }

  async upload(type: string, body: string): Promise<string> {
    const accountId = await this.account(CAP.mail)
    const res = await fetch(`${this.url}/jmap/upload/${accountId}/`, {
      method: 'POST',
      headers: { authorization: this.auth, 'content-type': type },
      body,
    })
    return ((await res.json()) as { blobId: string }).blobId
  }

  async inbox(): Promise<string> {
    const boxes = await this.call('Mailbox/get', () => ({ properties: ['role'] }), CAP.mail)
    return (boxes.list as { id: string; role: string | null }[]).find((m) => m.role === 'inbox')?.id as string
  }

  /** Every event of the account's calendars. */
  async events(): Promise<Json[]> {
    const { ids } = await this.call('CalendarEvent/query', () => ({}))
    if ((ids as string[]).length === 0) return []
    return (await this.call('CalendarEvent/get', () => ({ ids }))).list as Json[]
  }

  async eventsTitled(title: string): Promise<Json[]> {
    return (await this.events()).filter((e) => String(e.title).includes(title))
  }

  async destroyEvents(ids: string[]): Promise<void> {
    if (ids.length > 0) await this.call('CalendarEvent/set', () => ({ destroy: ids }))
  }

  /** The subjects of the inbox, newest first. */
  async subjects(): Promise<string[]> {
    const q = await this.call(
      'Email/query',
      () => ({ sort: [{ property: 'receivedAt', isAscending: false }], limit: 50 }),
      CAP.mail,
    )
    if ((q.ids as string[]).length === 0) return []
    const got = await this.call('Email/get', () => ({ ids: q.ids, properties: ['subject'] }), CAP.mail)
    return (got.list as { subject: string }[]).map((e) => e.subject)
  }

  async calendarId(name?: string): Promise<string> {
    const { list } = await this.call('Calendar/get', () => ({}))
    const all = list as Json[]
    return (name === undefined ? (all.find((c) => c.isDefault) ?? all[0]) : all.find((c) => c.name === name))?.id
  }

  async makeCalendar(name: string): Promise<string> {
    const made = await this.call('Calendar/set', () => ({ create: { c: { name } } }))
    return made.created.c.id as string
  }
}

export interface IcsOptions {
  readonly method?: string | null
  readonly uid: string
  readonly sequence?: number
  /** Everything after `DTSTART`, e.g. `;TZID=America/New_York:20261217T090000` or `;VALUE=DATE:20261217`. */
  readonly start?: string
  readonly duration?: string
  readonly summary?: string
  readonly location?: string
  readonly rrule?: string
  readonly organizer?: string
  readonly attendees?: readonly string[]
  readonly extra?: readonly string[]
}

/** An iCalendar object (RFC 5545) with the properties an invitation card reads. */
export function ics(o: IcsOptions): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//audit//EN',
    ...(o.method === null ? [] : [`METHOD:${o.method ?? 'REQUEST'}`]),
    'BEGIN:VEVENT',
    `UID:${o.uid}`,
    `SEQUENCE:${o.sequence ?? 0}`,
    'DTSTAMP:20261001T100000Z',
    `DTSTART${o.start ?? ';TZID=America/New_York:20261217T090000'}`,
    ...(o.start?.startsWith(';VALUE=DATE') ? [] : [`DURATION:${o.duration ?? 'PT1H'}`]),
    ...(o.summary === '' ? [] : [`SUMMARY:${o.summary ?? 'Planning'}`]),
    ...(o.location ? [`LOCATION:${o.location}`] : []),
    ...(o.rrule ? [`RRULE:${o.rrule}`] : []),
    ...(o.method === 'CANCEL' ? ['STATUS:CANCELLED'] : []),
    `ORGANIZER;CN=Dave Lister:mailto:${o.organizer ?? 'dave@example.net'}`,
    ...(o.attendees ?? []).map((a) => `ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${a}`),
    ...(o.extra ?? []),
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n')
}

export interface Delivery {
  readonly subject: string
  readonly parts: readonly string[]
  /** `type` and file name of each calendar part; default `text/calendar` and `invite.ics`. */
  readonly type?: string
  readonly name?: string
  /** `body`: the calendar is a text alternative, not an attachment. */
  readonly as?: 'attachment' | 'body'
  readonly from?: string
  /** The Authentication-Results field the message carries; `null`: none. Default: this server vouching for example.net. */
  readonly authResults?: string | null
  readonly receivedAt?: string
}

export const VOUCHES_EXAMPLE_NET = ' mail.suite.test; dkim=pass header.d=example.net'

/** Puts a message with calendar parts into the inbox, as an invitation arrives (RFC 6047). Returns the email id. */
export async function deliver(jmap: Jmap, d: Delivery): Promise<string> {
  const accountId = await jmap.account(CAP.mail)
  const inbox = await jmap.inbox()
  const blobs: string[] = []
  for (const part of d.parts) blobs.push(await jmap.upload(d.type ?? 'text/calendar', part))
  const from = d.from ?? 'dave@example.net'
  const authResults = d.authResults === undefined ? VOUCHES_EXAMPLE_NET : d.authResults
  const email: Json = {
    mailboxIds: { [inbox]: true },
    keywords: { $seen: true },
    from: [{ name: 'Dave Lister', email: from }],
    to: [{ name: 'Me', email: jmap.user.username }],
    subject: d.subject,
    receivedAt: d.receivedAt ?? new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    ...(authResults === null ? {} : { 'header:Authentication-Results:asRaw': authResults }),
    ...(d.as === 'body'
      ? {
          bodyStructure: {
            type: 'multipart/alternative',
            subParts: [
              { partId: 't', type: 'text/plain' },
              ...blobs.map((blobId) => ({ blobId, type: d.type ?? 'text/calendar' })),
            ],
          },
          bodyValues: { t: { value: `${d.subject}.` } },
        }
      : {
          textBody: [{ partId: 't', type: 'text/plain' }],
          bodyValues: { t: { value: `${d.subject}.` } },
          attachments: blobs.map((blobId) => ({
            blobId,
            type: d.type ?? 'text/calendar',
            name: d.name ?? 'invite.ics',
            disposition: 'attachment',
          })),
        }),
  }
  const res = await jmap.call('Email/set', () => ({ accountId, create: { m: email } }), CAP.mail)
  expect(res.notCreated ?? undefined, JSON.stringify(res)).toBeUndefined()
  return res.created.m.id as string
}

export interface PageInput {
  slug: string
  title: string
  shownAs?: string
  description?: string
  duration?: number
  slotStep?: number
  hours?: Record<string, { start: string; end: string }[]>
  timeZone?: string
  minNotice?: number
  maxDaysAhead?: number
  bufferBefore?: number
  bufferAfter?: number
  maxPerDay?: number | null
  location?: string
  busyCalendarIds?: Record<string, true> | null
  calendarId?: string | null
  notifyOwner?: boolean
  enabled?: boolean
  video?: boolean
  language?: string
}

export const EVERY_DAY = Object.fromEntries(
  ['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su'].map((d) => [d, [{ start: '00:00', end: '24:00' }]]),
)

/** A booking page that is open all day every day from now on (UTC), unless `input` says otherwise. */
export async function makePage(jmap: Jmap, input: PageInput): Promise<string> {
  const full = {
    shownAs: '',
    description: '',
    duration: 30,
    slotStep: input.duration ?? 30,
    hours: EVERY_DAY,
    timeZone: 'Etc/UTC',
    minNotice: 0,
    maxDaysAhead: 60,
    bufferBefore: 0,
    bufferAfter: 0,
    maxPerDay: null,
    location: '',
    busyCalendarIds: null,
    calendarId: null,
    notifyOwner: false,
    enabled: true,
    video: false,
    language: '',
    ...input,
  }
  const made = await jmap.call('BookingPage/set', () => ({ create: { p: full } }), CAP.booking)
  expect(made.notCreated ?? undefined, JSON.stringify(made)).toBeUndefined()
  return made.created.p.id as string
}

export async function updatePage(jmap: Jmap, id: string, patch: Json): Promise<void> {
  const set = await jmap.call('BookingPage/set', () => ({ update: { [id]: patch } }), CAP.booking)
  expect(set.notUpdated ?? undefined, JSON.stringify(set)).toBeUndefined()
}

export async function destroyPage(jmap: Jmap, id: string): Promise<void> {
  await jmap.call('BookingPage/set', () => ({ destroy: [id] }), CAP.booking)
}

export async function pageIdOf(jmap: Jmap, slug: string): Promise<string> {
  const { list } = await jmap.call('BookingPage/get', () => ({}), CAP.booking)
  return (list as Json[]).find((p) => p.slug === slug)?.id as string
}

export const unusedSlug = (p: string) => `${p}-${Math.random().toString(36).slice(2, 8)}`

/** Requests to a public booking page as a visitor who is not signed in: host header = the mail domain. */
export function visitorApi(req: APIRequestContext, slug: string, host = new URL(bookOrigin()).host) {
  const headers = (more: Record<string, string> = {}) => ({ host, ...more })
  return {
    page: (lang?: string) => req.get(`/book/${slug}${lang ? `?lang=${lang}` : ''}`, { headers: headers() }),
    get: (path: string, more: Record<string, string> = {}) =>
      req.get(`/book/${slug}${path}`, { headers: headers(more) }),
    post: (path: string, data: unknown, more: Record<string, string> = {}) =>
      req.post(`/book/${slug}${path}`, { data, headers: headers(more) }),
    async slots(days = 7, from = new Date()): Promise<{ page: Json; slots: { start: string; end: string }[] }> {
      const to = new Date(from.getTime() + days * 86_400_000)
      const res = await req.get(`/book/${slug}/slots?from=${from.toISOString()}&to=${to.toISOString()}`, {
        headers: headers(),
      })
      expect(res.status()).toBe(200)
      return (await res.json()) as { page: Json; slots: { start: string; end: string }[] }
    },
    async book(
      start: string,
      name: string,
      email: string,
      note = '',
    ): Promise<{ url: string; token: string; videoUrl: string | null }> {
      const res = await req.post(`/book/${slug}/book`, { data: { start, name, email, note }, headers: headers() })
      expect(res.status(), await res.text()).toBe(201)
      const body = (await res.json()) as { url: string; videoUrl: string | null }
      return { ...body, token: body.url.slice(body.url.lastIndexOf('/') + 1) }
    },
    cancel: (token: string) => req.post(`/book/${slug}/b/${token}/cancel`, { data: {}, headers: headers() }),
  }
}

export interface Watch {
  /** Lets the test expect console lines or failures that match (a provoked 404, an aborted request). */
  allow(...patterns: RegExp[]): void
  attach(page: Page): void
  errors(): string[]
}

function watcher(): Watch {
  const seen: string[] = []
  // the suite answers on plain http under a made-up host name, where the browser ignores the page's COOP header
  const allowed: RegExp[] = [/\/auth\/session.*401|status of 401/, /Cross-Origin-Opener-Policy header has been ignored/]
  const note = (line: string) => seen.push(line)
  return {
    allow: (...p) => allowed.push(...p),
    errors: () => seen.filter((line) => !allowed.some((re) => re.test(line))),
    attach(page) {
      page.on('pageerror', (e) => note(`pageerror: ${e.message}`))
      page.on('console', (m) => {
        if (m.type() === 'error') note(`console: ${m.text()} (${m.location().url})`)
      })
      page.on('requestfailed', (r) => {
        const why = r.failure()?.errorText ?? ''
        if (!/abort|cancel|interrupted/i.test(why) && !r.url().includes('/jmap/eventsource'))
          note(`requestfailed: ${r.method()} ${r.url()} ${why}`)
      })
      page.on('response', (r) => {
        if (r.status() >= 500) note(`response ${r.status()}: ${r.request().method()} ${r.url()}`)
      })
    },
  }
}

/** `test` with a watcher on every page of the test's context: console errors, page errors and failed requests fail it. */
export const test = base.extend<{ watch: Watch }>({
  watch: [
    async ({ context }, use) => {
      const w = watcher()
      for (const p of context.pages()) w.attach(p)
      context.on('page', (p) => w.attach(p))
      await use(w)
      expect(w.errors(), 'console errors, page errors or failed requests').toEqual([])
    },
    { auto: true },
  ],
})

export { expect }

/** A second signed-in user in a context of its own, watched like the test's own pages. */
export async function signedIn(
  browser: Browser,
  browserName: string,
  user: User,
  hash: string,
  watch: Watch,
  options: Parameters<Browser['newContext']>[0] = {},
): Promise<{ page: Page; context: BrowserContext }> {
  const context = await browser.newContext({ serviceWorkers: 'block', ...options })
  const page = await context.newPage()
  watch.attach(page)
  await suiteLogin(page, browserName, user, hash)
  return { page, context }
}

/** A visitor's page: a context that reaches the mail domain's address. */
export async function visitorPage(
  browser: Browser,
  watch: Watch,
  options: Parameters<Browser['newContext']>[0] = {},
): Promise<{ page: Page; context: BrowserContext }> {
  const context = await browser.newContext({ serviceWorkers: 'block', baseURL: base_(), ...options })
  await reachMailDomain(context)
  const page = await context.newPage()
  watch.attach(page)
  return { page, context }
}

export { bookOrigin, reachMailDomain, suiteLogin }

/** Opens the message with this subject (search by URL, click the row) and returns its invitation card. */
export async function openInvite(page: Page, subject: string) {
  await page.goto(`/webmail/#/search/${encodeURIComponent(`subject:"${subject}"`)}`)
  await page
    .locator('.row')
    .filter({
      has: page.locator('.subject', { hasText: new RegExp(`^${subject.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }),
    })
    .click()
  return page.getByRole('region', { name: 'Invitation' })
}

/** The text of an element with commas dropped and spaces (non-breaking ones too) as one, for dates that ICU writes with or without a comma. */
export async function plain(locator: ReturnType<Page['locator']>): Promise<string> {
  return ((await locator.textContent()) ?? '').replace(/,/g, '').replace(/\s+/g, ' ')
}

export const longDate = (day: string, locale = 'en-GB') =>
  new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(day))
    .replace(/,/g, '')

const EVIDENCE = '/Users/matt/Dev/research/haraka-e2e-audit-2026/evidence/w4-book'

/** The screenshot that goes with a bug of the report; taken where the bug shows, before the assertion that fails. */
export async function evidence(page: Page, bugId: string): Promise<void> {
  await mkdir(EVIDENCE, { recursive: true })
  await page.screenshot({ path: `${EVIDENCE}/${bugId}.png` })
}

/** A signed-in operator session over the suite's API: directory changes (domains, accounts) outside the browser. */
export async function operator(url = base_()) {
  const api = await request.newContext({ baseURL: url })
  const login = await api.post('/auth/login', { data: OPERATOR })
  const { csrfToken } = (await login.json()) as { csrfToken: string }
  const cookie = (login.headers()['set-cookie'] ?? '').split(';')[0] as string
  const headers = { cookie, 'x-csrf-token': csrfToken }
  return {
    async put(path: string, data: unknown): Promise<void> {
      const res = await api.put(`/api/v1${path}`, { headers, data })
      expect(res.status(), await res.text()).toBeLessThan(300)
    },
    async post(path: string, data: unknown): Promise<void> {
      const res = await api.post(`/api/v1${path}`, { headers, data })
      expect(res.status(), await res.text()).toBeLessThan(300)
    },
    dispose: () => api.dispose(),
  }
}

/** A local mail domain of its own and an account in it, so a test can switch booking off there without touching the shared one. */
export async function newDomainUser(
  prefix: string,
  domainOptions: Record<string, unknown> = {},
): Promise<{ user: User; domain: string }> {
  const domain = `${unique(prefix)}.test`
  const op = await operator()
  try {
    await op.put(`/directory/domains/${domain}`, { tenant: null, kind: 'local', separators: '+-', ...domainOptions })
    const username = `owner@${domain}`
    await op.post('/directory/principals', { name: username, emails: [username], password: 'audit-user-password-1' })
    return { user: { username, password: 'audit-user-password-1' }, domain }
  } finally {
    await op.dispose()
  }
}

export async function setDomain(domain: string, domainOptions: Record<string, unknown>): Promise<void> {
  const op = await operator()
  try {
    await op.put(`/directory/domains/${domain}`, { tenant: null, kind: 'local', separators: '+-', ...domainOptions })
  } finally {
    await op.dispose()
  }
}

/** Lets a browser context open `http://<domain>:<port>`: its requests go to the suite server with that Host. */
export async function reachDomain(context: BrowserContext, domain: string, server = base_()): Promise<string> {
  const origin = `http://${domain}:${new URL(server).port}`
  await context.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url())
    const response = await route.fetch({
      url: `${server}${url.pathname}${url.search}`,
      headers: { ...route.request().headers(), host: url.host },
      maxRedirects: 0,
    })
    await route.fulfill({ response })
  })
  return origin
}

/** Answers the JMAP session without `capability`, as a server that does not offer it would (chromium: needs `page.route`). */
export async function withoutCapability(context: BrowserContext | Page, capability: string): Promise<void> {
  await context.route(/\/(?:\.well-known\/jmap|jmap\/session)$/, async (route) => {
    const res = await route.fetch()
    const session = (await res.json()) as { capabilities: Record<string, unknown> }
    delete session.capabilities[capability]
    const { 'content-length': _length, 'content-encoding': _encoding, ...headers } = res.headers()
    await route.fulfill({ status: res.status(), headers, json: session })
  })
}
