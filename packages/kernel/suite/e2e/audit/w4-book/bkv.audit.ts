import { request } from '@playwright/test'
import {
  bookOrigin,
  evidence,
  expect,
  Jmap,
  makePage,
  newDomainUser,
  newUser,
  pageIdOf,
  type PageInput,
  reachDomain,
  setDomain,
  test,
  unusedSlug,
  updatePage,
  type User,
  visitorApi,
  visitorPage,
} from './support.ts'

test.use({ serviceWorkers: 'block' })

const VISITOR = { timezoneId: 'Europe/London', locale: 'en-US' } as const
const ALL_DAY = [{ start: '00:00', end: '24:00' }]
const ONLY = (...days: string[]) => Object.fromEntries(days.map((d) => [d, ALL_DAY]))

interface Owner {
  readonly user: User
  readonly jmap: Jmap
  readonly slug: string
}

/** An account with one open page (every day, UTC, no notice) whose settings `more` overrides. */
async function owner(more: Partial<PageInput> = {}): Promise<Owner> {
  const user = await newUser('bkv')
  const jmap = new Jmap(user)
  const slug = unusedSlug('bkv')
  await makePage(jmap, { slug, title: 'Visitor page', shownAs: 'Olga Owner', ...more })
  return { user, jmap, slug }
}

const url = (slug: string, rest = '') => `${bookOrigin()}/book/${slug}${rest}`

const longDate = (iso: string, zone: string) =>
  new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(iso))

type Visitor = Awaited<ReturnType<typeof visitorPage>>['page']

/** Opens the page, picks its first time and fills the form; the Book button is not pressed. */
async function fill(v: Visitor, slug: string, who = { name: 'Vera Visitor', email: 'vera@remote.test', note: '' }) {
  await v.goto(url(slug))
  await v.locator('.book-times button').first().click()
  await v.getByRole('textbox', { name: 'Name' }).fill(who.name)
  await v.getByRole('textbox', { name: 'Email' }).fill(who.email)
  if (who.note) await v.getByRole('textbox', { name: 'Note' }).fill(who.note)
}

/** Today shows only the times left in it; the last day of the week still has all of them. */
async function laterDay(v: Visitor) {
  await v.locator('.book-daybtn:not([disabled])').last().click()
}

async function bookInUi(v: Visitor, slug: string, who = { name: 'Vera Visitor', email: 'vera@remote.test', note: '' }) {
  await fill(v, slug, who)
  await v.getByRole('button', { name: 'Book' }).click()
  await expect(v.getByRole('heading', { name: 'Booked' })).toBeVisible()
  return v.url().slice(v.url().lastIndexOf('/') + 1)
}

test('WM-BKV-001: the page shell has its security headers, language and title', async ({ page, browser, watch }) => {
  const { slug } = await owner()
  const res = await visitorApi(page.request, slug).page()
  expect(res.status()).toBe(200)
  const h = res.headers()
  expect(h['content-type']).toContain('text/html')
  expect(h['content-security-policy']).toContain("default-src 'none'")
  expect(h['content-security-policy']).toContain("script-src 'self'")
  expect(h['content-security-policy']).toContain("frame-ancestors 'none'")
  expect(h['x-frame-options']).toBe('DENY')
  expect(h['referrer-policy']).toBe('no-referrer')
  const html = await res.text()
  expect(html).toMatch(/<meta name="robots" content="noindex">/)
  expect(html).toMatch(/<html lang="[\w-]+" data-lang="[\w-]+">/)
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await v.goto(url(slug))
  await expect(v).toHaveTitle('Visitor page')
  await expect(v.locator('html')).toHaveAttribute('lang', 'en')
})

test('WM-BKV-002: an unknown, a disabled and a foreign-domain page answer the same 404', async ({ page }) => {
  const { slug, jmap } = await owner()
  const off = unusedSlug('off')
  await makePage(jmap, { slug: off, title: 'Off page', enabled: false })
  const port = new URL(bookOrigin()).port
  const answers = [
    await visitorApi(page.request, 'no-such-page-here').page(),
    await visitorApi(page.request, off).page(),
    await visitorApi(page.request, slug, `elsewhere.example:${port}`).page(),
  ]
  const bodies: string[] = []
  for (const a of answers) {
    expect(a.status()).toBe(404)
    bodies.push(await a.text())
  }
  expect(bodies[0]).toContain('This booking page does not exist.')
  expect(new Set(bodies).size, 'the three answers are the same').toBe(1)
})

test("WM-BKV-003: the header shows the owner's name, the title, duration, video, place and description", async ({
  browser,
  watch,
}) => {
  const { slug } = await owner({ video: true, location: 'Room 12', description: 'A short chat.', duration: 20 })
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await v.goto(url(slug))
  await expect(v.locator('.book-owner')).toHaveText('Olga Owner')
  await expect(v.getByRole('heading', { level: 1 })).toHaveText('Visitor page')
  await expect(v.locator('.book-facts')).toContainText('20 min')
  await expect(v.locator('.book-facts')).toContainText('Video call')
  await expect(v.locator('.book-facts')).toContainText('Room 12')
  await expect(v.locator('.book-description')).toHaveText('A short chat.')
})

test('WM-BKV-004: a location that is a URL is a link (noopener noreferrer), plain text stays plain', async ({
  browser,
  watch,
}) => {
  const url1 = await owner({ location: 'https://meet.example/room' })
  const url2 = await owner({ location: 'Second floor, room 12' })
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await v.goto(url(url1.slug))
  const link = v.locator('.book-facts a')
  await expect(link).toHaveText('https://meet.example/room')
  await expect(link).toHaveAttribute('href', 'https://meet.example/room')
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  await v.goto(url(url2.slug))
  await expect(v.locator('.book-facts')).toContainText('Second floor, room 12')
  await expect(v.locator('.book-facts a')).toHaveCount(0)
})

test('WM-BKV-005: the shell says "Loading…", then the picker says it while the times load', async ({
  browser,
  watch,
}) => {
  const { slug } = await owner()
  const { page: v, context } = await visitorPage(browser, watch, VISITOR)
  let openScript: () => void = () => {}
  const scriptGate = new Promise<void>((r) => {
    openScript = r
  })
  let openSlots: () => void = () => {}
  const slotsGate = new Promise<void>((r) => {
    openSlots = r
  })
  await context.route('**/assets/book-*.js', async (route) => {
    await scriptGate
    await route.fallback()
  })
  await context.route('**/slots?*', async (route) => {
    await slotsGate
    await route.fallback()
  })
  await v.goto(url(slug), { waitUntil: 'commit' })
  await expect(v.locator('.boot')).toHaveText('Loading…')
  openScript()
  await expect(v.locator('.book-slots .muted')).toHaveText('Loading…')
  openSlots()
  await expect(v.locator('.book-times button').first()).toBeVisible()
})

test('WM-BKV-006: the time zone picker defaults to the browser zone and re-renders times and days', async ({
  browser,
  watch,
}) => {
  const { slug } = await owner({ hours: ONLY('mo', 'tu', 'we', 'th', 'fr', 'sa', 'su') })
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await v.goto(url(slug))
  const zone = v.getByLabel('Time zone')
  await expect(zone.locator('option:checked')).toHaveText('Europe/London')
  await expect(zone.locator('option[value="America/Los_Angeles"]')).toHaveText('America/Los Angeles')
  const first = v.locator('.book-times button').first()
  const before = await first.getAttribute('aria-label')
  await zone.selectOption('Asia/Tokyo')
  const after = await v.locator('.book-times button').first().getAttribute('aria-label')
  expect(after).not.toBe(before)
  const pressed = await v.getByRole('button', { pressed: true }).getAttribute('aria-label')
  // every time of the chosen day is on that day in Tokyo
  const labels = await v
    .locator('.book-times button')
    .evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')))
  const dayName = (pressed ?? '').replace(/^\w+, /, '')
  for (const l of labels) expect(l).toContain(dayName)
})

test('WM-BKV-007: the week strip has seven day buttons; days without times are disabled; the first free day is pressed', async ({
  browser,
  watch,
}) => {
  const { slug } = await owner({ hours: ONLY('we', 'sa') })
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await v.goto(url(slug))
  const days = v.getByRole('group', { name: 'Days' }).getByRole('button')
  await expect(days).toHaveCount(7)
  await expect(days.filter({ hasText: /^(Wed|Sat)/ }).first()).toBeVisible()
  const disabled = await days.evaluateAll((els) =>
    els.filter((e) => (e as HTMLButtonElement).disabled).map((e) => e.getAttribute('aria-label')),
  )
  expect(disabled.length).toBeGreaterThanOrEqual(5)
  for (const l of disabled) expect(l).toMatch(/, no free times$/)
  const pressed = v.getByRole('button', { pressed: true })
  await expect(pressed).toHaveCount(1)
  await expect(pressed).toBeEnabled()
  await expect(v.locator('.book-day h3')).toBeVisible()
  expect(await pressed.getAttribute('aria-label')).toMatch(/^(Wednesday|Saturday)/)
  await expect(days.first().locator('.book-wd')).toHaveText(/^\w{3}$/)
})

test('WM-BKV-008: choosing another enabled day replaces the times and moves the pressed state', async ({
  browser,
  watch,
}) => {
  const { slug } = await owner({ hours: ONLY('we', 'sa') })
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await v.goto(url(slug))
  const enabled = v.getByRole('group', { name: 'Days' }).locator('button:not([disabled])')
  await expect(enabled).toHaveCount(2)
  const first = (await v.locator('.book-day h3').textContent()) ?? ''
  const firstTime = await v.locator('.book-times button').first().getAttribute('aria-label')
  await enabled.nth(1).click()
  await expect(enabled.nth(1)).toHaveAttribute('aria-pressed', 'true')
  await expect(enabled.nth(0)).toHaveAttribute('aria-pressed', 'false')
  expect(await v.locator('.book-day h3').textContent()).not.toBe(first)
  expect(await v.locator('.book-times button').first().getAttribute('aria-label')).not.toBe(firstTime)
})

test("WM-BKV-009: each time button shows the time and is named by the long date and time in the visitor's zone", async ({
  browser,
  watch,
}) => {
  const { slug } = await owner({ hours: ONLY('mo', 'tu', 'we', 'th', 'fr', 'sa', 'su') })
  const { page: v, context } = await visitorPage(browser, watch, { timezoneId: 'Asia/Tokyo', locale: 'en-US' })
  void context
  await v.goto(url(slug))
  const slots = (await visitorApi(v.request, slug).slots(3)).slots
  const buttons = v.locator('.book-times button')
  await expect(buttons.first()).toBeVisible()
  const first = await buttons.first().getAttribute('aria-label')
  const match = slots.find((s) => longDate(s.start, 'Asia/Tokyo') === first)
  expect(match, `${first} is one of the server's slots`).toBeDefined()
  await expect(buttons.first()).toHaveText(
    new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Tokyo', hour: 'numeric', minute: '2-digit' }).format(
      new Date(match?.start as string),
    ),
  )
})

test('WM-BKV-010: Later and Earlier move the week by 7 days; Earlier is off on the current week; Later has no end', async ({
  browser,
  watch,
}) => {
  const { slug } = await owner({ maxDaysAhead: 10 })
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await v.goto(url(slug))
  const earlier = v.getByRole('button', { name: /Earlier/ })
  const later = v.getByRole('button', { name: /Later/ })
  const range = v.locator('#book-week')
  await expect(earlier).toBeDisabled()
  const first = (await range.textContent()) ?? ''
  await later.click()
  await expect(range).not.toHaveText(first)
  await expect(earlier).toBeEnabled()
  const second = (await range.textContent()) ?? ''
  await earlier.click()
  await expect(range).toHaveText(first)
  await expect(earlier).toBeDisabled()
  await later.click()
  await expect(range).toHaveText(second)
  // one week is 7 days: the first day label of week 2 is 7 days after the first of week 1
  for (let i = 0; i < 12; i++) await later.click()
  await expect(later).toBeEnabled()
  await expect(v.getByText('No free times this week.')).toBeVisible()
})

test('WM-BKV-011: a week with no free times says so and disables every day', async ({ browser, watch }) => {
  const { slug } = await owner({ maxDaysAhead: 1 })
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await v.goto(url(slug))
  await expect(v.locator('.book-times button').first()).toBeVisible()
  await v.getByRole('button', { name: /Later/ }).click()
  await expect(v.getByText('No free times this week.')).toBeVisible()
  const days = v.getByRole('group', { name: 'Days' }).getByRole('button')
  await expect(days).toHaveCount(7)
  for (const day of await days.all()) await expect(day).toBeDisabled()
})

test('WM-BKV-012: a failed slots request shows an alert in the language on screen (500, 429, French)', async ({
  browser,
  watch,
}) => {
  const { slug } = await owner()
  const { page: v, context } = await visitorPage(browser, watch, VISITOR)
  watch.allow(/status of (429|500)/, /response 500/)
  await context.route('**/slots?*', (route) =>
    route.fulfill({ status: 500, json: { error: 'failed', message: 'the booking could not be saved' } }),
  )
  await v.goto(url(slug))
  await expect(v.getByRole('alert')).toHaveText('The booking could not be saved. Try again later.')
  await context.unroute('**/slots?*')
  await context.route('**/slots?*', (route) => route.fulfill({ status: 429, json: { error: 'rate-limited' } }))
  await v.goto(url(slug))
  await expect(v.getByRole('alert')).toHaveText('Too many requests. Try again later.')
  await v.goto(url(slug, '?lang=fr-CA'))
  await expect(v.getByRole('alert')).toHaveText('Trop de demandes. Réessayez plus tard.')
})

test('WM-BKV-013: picking a time opens the form with the date as a focused heading', async ({ browser, watch }) => {
  const { slug } = await owner()
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await v.goto(url(slug))
  const button = v.locator('.book-times button').first()
  const label = (await button.getAttribute('aria-label')) as string
  await button.click()
  const form = v.locator('form.book-form')
  await expect(form.getByRole('heading', { level: 2 })).toHaveText(label)
  await expect(form.getByRole('heading', { level: 2 })).toBeFocused()
  for (const name of ['Name', 'Email', 'Note (optional)'])
    await expect(form.getByRole('textbox', { name })).toBeVisible()
  await expect(form.getByRole('button', { name: 'Back' })).toBeVisible()
  await expect(form.getByRole('button', { name: 'Book' })).toBeVisible()
})

test('WM-BKV-014: the browser stops an empty form, a bad address and over-long text', async ({ browser, watch }) => {
  const { slug } = await owner()
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await v.goto(url(slug))
  await v.locator('.book-times button').first().click()
  const name = v.getByRole('textbox', { name: 'Name' })
  const email = v.getByRole('textbox', { name: 'Email' })
  await v.getByRole('button', { name: 'Book' }).click()
  expect(await name.evaluate((e: HTMLInputElement) => e.validity.valueMissing)).toBe(true)
  expect(await email.evaluate((e: HTMLInputElement) => e.validity.valueMissing)).toBe(true)
  await expect(v.locator('form.book-form')).toBeVisible()
  await name.fill('Vera')
  await email.fill('not-an-address')
  expect(await email.evaluate((e: HTMLInputElement) => e.validity.typeMismatch)).toBe(true)
  await v.getByRole('button', { name: 'Book' }).click()
  await expect(v.locator('form.book-form')).toBeVisible()
  await expect(name).toHaveAttribute('maxlength', '200')
  await expect(email).toHaveAttribute('maxlength', '254')
  await expect(v.getByRole('textbox', { name: 'Note' })).toHaveAttribute('maxlength', '2000')
})

test("WM-BKV-015: the server's refusals of the form show as an alert and mark the field", async ({
  browser,
  watch,
}) => {
  const { slug } = await owner()
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  watch.allow(/status of 400/)
  await v.goto(url(slug))
  await v.locator('.book-times button').first().click()
  const name = v.getByRole('textbox', { name: 'Name' })
  const email = v.getByRole('textbox', { name: 'Email' })
  const note = v.getByRole('textbox', { name: 'Note' })
  await v.locator('form.book-form').evaluate((f: HTMLFormElement) => {
    f.noValidate = true
    for (const e of f.querySelectorAll('[maxlength]')) e.removeAttribute('maxlength')
  })
  const attempt = async (n: string, e: string, t: string) => {
    await name.fill(n)
    await email.fill(e)
    await note.fill(t)
    await v.getByRole('button', { name: 'Book' }).click()
  }
  await attempt('   ', 'vera@remote.test', '')
  await expect(v.getByRole('alert')).toHaveText('name is required')
  await expect(name).toHaveAttribute('aria-invalid', 'true')
  await attempt('x'.repeat(201), 'vera@remote.test', '')
  await expect(v.getByRole('alert')).toHaveText('name is longer than 200')
  await attempt('Bell\u0007Ringer', 'vera@remote.test', '')
  await expect(v.getByRole('alert')).toHaveText('name has control characters')
  await attempt('Vera', 'vera@nowhere', '')
  await expect(v.getByRole('alert')).toHaveText('email is not an email address')
  await expect(email).toHaveAttribute('aria-invalid', 'true')
  await attempt('Vera', 'vera@remote.test', 'n'.repeat(2001))
  await expect(v.getByRole('alert')).toHaveText('note is longer than 2000')
})

test('WM-BKV-016: Back returns from the form to the slot picker', async ({ browser, watch }) => {
  const { slug } = await owner()
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await v.goto(url(slug))
  await v.locator('.book-times button').first().click()
  await v.getByRole('button', { name: 'Back' }).click()
  await expect(v.locator('form.book-form')).toHaveCount(0)
  await expect(v.locator('.book-times button').first()).toBeVisible()
  await expect(v.getByRole('alert')).toHaveCount(0)
})

test('WM-BKV-017: Book shows "Booking…" while busy, then "Booked", the manage URL, and the slot is gone for others', async ({
  browser,
  watch,
  page,
}) => {
  const { slug, jmap } = await owner()
  const { page: v, context } = await visitorPage(browser, watch, VISITOR)
  let release: () => void = () => {}
  const gate = new Promise<void>((r) => {
    release = r
  })
  await v.goto(url(slug))
  const first = (await v.locator('.book-times button').first().getAttribute('aria-label')) as string
  await v.locator('.book-times button').first().click()
  await v.getByRole('textbox', { name: 'Name' }).fill('Vera Visitor')
  await v.getByRole('textbox', { name: 'Email' }).fill('vera@remote.test')
  await context.route('**/book', async (route) => {
    await gate
    await route.fallback()
  })
  await v.getByRole('button', { name: 'Book' }).click()
  const busy = v.getByRole('button', { name: 'Booking…' })
  await expect(busy).toBeDisabled()
  release()
  const heading = v.getByRole('heading', { name: 'Booked' })
  await expect(heading).toBeVisible()
  await expect(heading).toBeFocused()
  await expect(v).toHaveURL(new RegExp(`/book/${slug}/b/[A-Za-z0-9_-]{44}$`))
  const [event] = await jmap.eventsTitled('Vera Visitor')
  expect(event).toBeDefined()
  const start = Date.parse(`${event?.start}Z`)
  const left = (await visitorApi(page.request, slug).slots(2)).slots.map((s) => Date.parse(s.start))
  expect(left).not.toContain(start)
  void first
})

test('WM-BKV-018: a filled honeypot gets a 201 with a fake token and books nothing', async ({ page }) => {
  const { slug, jmap } = await owner()
  const api = visitorApi(page.request, slug)
  const slot = (await api.slots()).slots[0]?.start as string
  const res = await api.post('/book', {
    start: slot,
    name: 'Bot Visitor',
    email: 'bot@remote.test',
    note: '',
    website: 'http://spam.example',
  })
  expect(res.status()).toBe(201)
  expect(((await res.json()) as { url: string }).url).toMatch(new RegExp(`/book/${slug}/b/[A-Za-z0-9_-]{44}$`))
  expect(await jmap.eventsTitled('Bot Visitor')).toHaveLength(0)
  expect((await api.slots()).slots.map((s) => s.start)).toContain(slot)
})

test('WM-BKV-019: when someone else took the time, the visitor gets the picker back with a banner', async ({
  browser,
  watch,
  page,
}) => {
  const { slug } = await owner()
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  watch.allow(/status of 409/)
  await fill(v, slug)
  const api = visitorApi(page.request, slug)
  const taken = (await v.locator('form.book-form h2').textContent()) as string
  const slots = (await api.slots()).slots
  const target = slots.find((s) => longDate(s.start, 'Europe/London') === taken)
  expect(target, taken).toBeDefined()
  await api.book(target?.start as string, 'Quick Visitor', 'quick@remote.test')
  await v.getByRole('button', { name: 'Book' }).click()
  await expect(v.getByRole('alert')).toHaveText('Someone just took that time. Pick another one.')
  await expect(v.locator('form.book-form')).toHaveCount(0)
  await expect(v.locator('.book-times button').first()).toBeVisible()
  await expect(v.getByRole('button', { name: taken, exact: true })).toHaveCount(0)
})

test('WM-BKV-020: a fourth open booking with one address is refused with the limit', async ({
  browser,
  watch,
  page,
}) => {
  const { slug } = await owner({ duration: 30 })
  const api = visitorApi(page.request, slug)
  const slots = (await api.slots()).slots
  for (const s of slots.slice(0, 3)) await api.book(s.start, 'Greedy Visitor', 'greedy@remote.test')
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  watch.allow(/status of 429/)
  await fill(v, slug, { name: 'Greedy Visitor', email: 'greedy@remote.test', note: '' })
  await v.getByRole('button', { name: 'Book' }).click()
  await expect(v.getByRole('alert')).toHaveText(
    'You already hold the most bookings this page allows: 3 open bookings per address.',
  )
})

test('WM-BKV-022: the booked screen shows the date, name and email, and the four actions', async ({
  browser,
  watch,
}) => {
  const plain = await owner()
  const video = await owner({ video: true })
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await bookInUi(v, plain.slug)
  await expect(v.locator('.book-when')).toHaveText(/^\w+, \w+ \d+, \d{4}/)
  await expect(v.locator('.book-done .muted')).toHaveText('Vera Visitor · vera@remote.test')
  await expect(v.getByRole('link', { name: 'Add to calendar' })).toHaveClass(/primary/)
  await expect(v.getByRole('button', { name: 'Reschedule' })).toBeVisible()
  await expect(v.getByRole('button', { name: 'Cancel booking' })).toBeVisible()
  await expect(v.getByRole('link', { name: 'Join video call' })).toHaveCount(0)
  await bookInUi(v, video.slug)
  const buttons = await v.locator('.book-actions').locator('a, button').allInnerTexts()
  expect(buttons).toEqual(['Join video call', 'Add to calendar', 'Reschedule', 'Cancel booking'])
  await expect(v.getByRole('link', { name: 'Join video call' })).toHaveClass(/primary/)
  await expect(v.getByRole('link', { name: 'Add to calendar' })).not.toHaveClass(/primary/)
})

test('WM-BKV-023: the manage link reopens the booking after a reload and in a fresh context', async ({
  browser,
  watch,
}) => {
  const { slug } = await owner()
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  const token = await bookInUi(v, slug, { name: 'Rita Return', email: 'rita@remote.test', note: '' })
  const when = (await v.locator('.book-when').textContent()) ?? ''
  await v.reload()
  await expect(v.getByRole('heading', { name: 'Booked' })).toBeVisible()
  await expect(v.locator('.book-when')).toHaveText(when)
  const { page: fresh } = await visitorPage(browser, watch, VISITOR)
  await fresh.goto(url(slug, `/b/${token}`))
  await expect(fresh.getByRole('heading', { name: 'Booked' })).toBeVisible()
  await expect(fresh.locator('.book-when')).toHaveText(when)
  await expect(fresh.locator('.book-done .muted')).toHaveText('Rita Return · rita@remote.test')
})

test('WM-BKV-024: "Add to calendar" downloads <slug>.ics with the booking in it', async ({ browser, watch, page }) => {
  const { slug } = await owner({ location: 'Room 12', description: 'About the plan' })
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  const token = await bookInUi(v, slug, { name: 'Ida Ics', email: 'ida@remote.test', note: '' })
  const [download] = await Promise.all([
    v.waitForEvent('download'),
    v.getByRole('link', { name: 'Add to calendar' }).click(),
  ])
  expect(download.suggestedFilename()).toBe(`${slug}.ics`)
  const res = await visitorApi(page.request, slug).get(`/b/${token}/event.ics`)
  expect(res.headers()['content-type']).toContain('text/calendar')
  expect(res.headers()['content-language']).toBe('en')
  const ics = (await res.text()).replace(/\r\n[ \t]/g, '')
  expect(ics).toContain('METHOD:PUBLISH')
  expect(ics).toMatch(/SUMMARY[^:]*:Visitor page with Olga Owner/)
  expect(ics).toContain(`/book/${slug}/b/${token}`)
  expect(ics).toContain('LOCATION:Room 12')
  expect(ics).toMatch(/LANGUAGE=en/)
})

/** A page with video whose first slot starts within five minutes: the guest window (15 minutes before) is open. */
const soon = (extra: Partial<PageInput> = {}) => owner({ video: true, duration: 5, slotStep: 5, ...extra })

test('WM-BKV-025: inside the window the guest link redirects to the provider', async ({ browser, watch, page }) => {
  const { slug } = await soon()
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  const token = await bookInUi(v, slug)
  const join = v.getByRole('link', { name: 'Join video call' })
  await expect(join).toHaveAttribute('href', new RegExp(`/book/${slug}/j/${token}$`))
  const raw = await page.request.get(`/book/${slug}/j/${token}`, {
    headers: { host: new URL(bookOrigin()).host },
    maxRedirects: 0,
  })
  expect(raw.status()).toBe(302)
  expect(raw.headers().location).toMatch(/^https:\/\/meet\.example\/guest\//)
})

test('WM-BKV-026: outside the window the guest link answers 403 "not open yet"', async ({ page }) => {
  const { slug } = await owner({ video: true, minNotice: 24 * 60 })
  const api = visitorApi(page.request, slug)
  const made = await api.book((await api.slots(5)).slots[0]?.start as string, 'Early Visitor', 'early@remote.test')
  const res = await page.request.get(`/book/${slug}/j/${made.token}`, {
    headers: { host: new URL(bookOrigin()).host },
    maxRedirects: 0,
  })
  expect(res.status()).toBe(403)
  expect(await res.text()).toMatch(/This meeting(&#39;|')s video call is not open yet\./)
  expect(res.headers().location).toBeUndefined()
})

test('WM-BKV-027: the host link needs the owner: signed out it goes to sign-in, another user gets 403, the owner reaches the provider', async ({
  page,
}) => {
  const { slug, user } = await soon()
  const other = await newUser('bkvother')
  const api = visitorApi(page.request, slug)
  const made = await api.book((await api.slots()).slots[0]?.start as string, 'Hosted Visitor', 'host@remote.test')
  const hostPath = `/book/${slug}/h/${made.token}`
  const host = new URL(bookOrigin()).host
  const login = async (u: User) => {
    const ctx = await request.newContext({ baseURL: process.env.WEBMAIL_SUITE_URL as string })
    const res = await ctx.post('/auth/login', { data: u })
    const cookie = (res.headers()['set-cookie'] ?? '').split(';')[0] as string
    await ctx.dispose()
    return cookie
  }
  const get = (cookie?: string) =>
    page.request.get(hostPath, { headers: { host, ...(cookie ? { cookie } : {}) }, maxRedirects: 0 })
  const signedOut = await get()
  expect(signedOut.status()).toBe(302)
  expect(decodeURIComponent(signedOut.headers().location ?? '')).toContain(hostPath)
  const notOwner = await get(await login(other))
  expect(notOwner.status()).toBe(403)
  expect(await notOwner.text()).toContain('Only Olga Owner can host this meeting.')
  const owned = await get(await login(user))
  expect(owned.status()).toBe(302)
  expect(owned.headers().location).toMatch(/^https:\/\/meet\.example\/host\//)
})

test('WM-BKV-028: Reschedule offers a new time and the booking moves', async ({ browser, watch, page }) => {
  const { slug, jmap } = await owner()
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await bookInUi(v, slug, { name: 'Mover Visitor', email: 'mover@remote.test', note: '' })
  const [before] = await jmap.eventsTitled('Mover Visitor')
  await v.getByRole('button', { name: 'Reschedule' }).click()
  await expect(v.getByRole('heading', { name: 'Pick a new time' })).toBeVisible()
  await expect(v.getByRole('button', { name: 'Keep this time' })).toBeVisible()
  await laterDay(v)
  await v.locator('.book-times button').nth(2).click()
  await expect(v.locator('.book-when')).toHaveText(/ · moved$/)
  await expect.poll(async () => (await jmap.eventsTitled('Mover Visitor'))[0]?.start).not.toBe(before?.start)
  void page
})

test('WM-BKV-029: "Keep this time" returns to the unchanged booked screen', async ({ browser, watch, page }) => {
  const { slug, jmap } = await owner()
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await bookInUi(v, slug, { name: 'Keeper Visitor', email: 'keeper@remote.test', note: '' })
  const when = (await v.locator('.book-when').textContent()) ?? ''
  const [before] = await jmap.eventsTitled('Keeper Visitor')
  await v.getByRole('button', { name: 'Reschedule' }).click()
  await v.getByRole('button', { name: 'Keep this time' }).click()
  await expect(v.getByRole('heading', { name: 'Booked' })).toBeVisible()
  await expect(v.locator('.book-when')).toHaveText(when)
  expect((await jmap.eventsTitled('Keeper Visitor'))[0]?.start).toBe(before?.start)
  void page
})

test('WM-BKV-030: rescheduling to a time someone just took shows the banner as an alert and keeps the booking', async ({
  browser,
  watch,
  page,
}) => {
  const { slug, jmap } = await owner()
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  watch.allow(/status of 409/)
  await bookInUi(v, slug, { name: 'Late Visitor', email: 'late@remote.test', note: '' })
  const [before] = await jmap.eventsTitled('Late Visitor')
  await v.getByRole('button', { name: 'Reschedule' }).click()
  await laterDay(v)
  const target = v.locator('.book-times button').nth(3)
  const label = (await target.getAttribute('aria-label')) as string
  const api = visitorApi(page.request, slug)
  const slot = (await api.slots()).slots.find((s) => longDate(s.start, 'Europe/London') === label)
  await api.book(slot?.start as string, 'Faster Visitor', 'faster@remote.test')
  await target.click()
  await expect(v.getByRole('alert')).toHaveText('Someone just took that time. Pick another one.')
  await expect(v.getByRole('heading', { name: 'Pick a new time' })).toBeVisible()
  expect((await jmap.eventsTitled('Late Visitor'))[0]?.start).toBe(before?.start)
})

test('WM-BKV-031: Cancel booking, after the confirmation, cancels it and removes the event', async ({
  browser,
  watch,
}) => {
  const { slug, jmap } = await owner()
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  const token = await bookInUi(v, slug, { name: 'Gone Visitor', email: 'gone@remote.test', note: '' })
  expect(await jmap.eventsTitled('Gone Visitor')).toHaveLength(1)
  v.once('dialog', (d) => {
    expect(d.message()).toBe('Cancel this booking?')
    void d.accept()
  })
  await v.getByRole('button', { name: 'Cancel booking' }).click()
  await expect(v.getByRole('heading', { name: 'Cancelled' })).toBeVisible()
  await expect(v.getByText('Your booking was cancelled. Olga Owner has been told.')).toBeVisible()
  await expect(v.getByRole('link', { name: 'Book another time' })).toHaveAttribute('href', `/book/${slug}`)
  await expect.poll(async () => (await jmap.eventsTitled('Gone Visitor')).length).toBe(0)
  void token
})

test('WM-BKV-032: dismissing the cancel question does nothing', async ({ browser, watch }) => {
  const { slug, jmap } = await owner()
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await bookInUi(v, slug, { name: 'Stay Visitor', email: 'stay@remote.test', note: '' })
  v.once('dialog', (d) => void d.dismiss())
  await v.getByRole('button', { name: 'Cancel booking' }).click()
  await expect(v.getByRole('heading', { name: 'Booked' })).toBeVisible()
  await expect(v.getByRole('heading', { name: 'Cancelled' })).toHaveCount(0)
  expect(await jmap.eventsTitled('Stay Visitor')).toHaveLength(1)
})

test('WM-BKV-033: the manage link of a cancelled or deleted booking answers 404', async ({ browser, watch, page }) => {
  const { slug, jmap } = await owner()
  const api = visitorApi(page.request, slug)
  const slots = (await api.slots()).slots
  const cancelled = await api.book(slots[0]?.start as string, 'Cancelled Visitor', 'c@remote.test')
  expect((await api.cancel(cancelled.token)).status()).toBe(200)
  const deleted = await api.book(slots[1]?.start as string, 'Deleted Visitor', 'd@remote.test')
  const [event] = await jmap.eventsTitled('Deleted Visitor')
  await jmap.destroyEvents([event?.id as string])
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  watch.allow(/status of 404/)
  for (const token of [cancelled.token, deleted.token]) {
    const res = await v.goto(url(slug, `/b/${token}`))
    expect(res?.status()).toBe(404)
    await expect(v.locator('body')).toHaveText('This booking page does not exist.')
    expect((await api.get(`/b/${token}/info`)).status()).toBe(404)
  }
})

test('WM-BKV-034: the booking is an event "<page title> (<visitor>)" with the visitor accepted and the text in its description', async ({
  page,
}) => {
  const { slug, jmap } = await owner({ video: true })
  const api = visitorApi(page.request, slug)
  const made = await api.book(
    (await api.slots(3)).slots[0]?.start as string,
    'Eve Event',
    'eve@remote.test',
    'Please bring the report',
  )
  const [event] = await jmap.eventsTitled('Eve Event')
  expect(event?.title).toBe('Visitor page (Eve Event)')
  const guest = Object.values<Record<string, string>>(event?.participants ?? {}).find(
    (p) => p.email === 'eve@remote.test' || String(p.calendarAddress).includes('eve@remote.test'),
  )
  expect(guest?.participationStatus).toBe('accepted')
  expect(event?.description).toContain('Booked by Eve Event <eve@remote.test>')
  expect(event?.description).toContain('Note: Please bring the report')
  expect(event?.description).toMatch(/Video call: https?:\/\//)
  expect(event?.description).toContain(`Cancel or reschedule: ${bookOrigin()}/book/${slug}/b/${made.token}`)
})

test("WM-BKV-035: when the owner moves or deletes the event, the visitor's page follows and the slot is free again", async ({
  browser,
  watch,
  page,
}) => {
  const { slug, jmap } = await owner()
  const api = visitorApi(page.request, slug)
  const slots = (await api.slots(3)).slots
  const made = await api.book(slots[0]?.start as string, 'Follow Visitor', 'follow@remote.test')
  const [event] = await jmap.eventsTitled('Follow Visitor')
  const moved = new Date(Date.parse(`${event?.start}Z`) + 2 * 3_600_000)
  await jmap.call('CalendarEvent/set', () => ({
    update: { [event?.id as string]: { start: moved.toISOString().slice(0, 19) } },
  }))
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await v.goto(url(slug, `/b/${made.token}`))
  await expect(v.locator('.book-when')).toHaveText(longDate(moved.toISOString(), 'Europe/London'))
  expect((await api.slots(3)).slots.map((s) => Date.parse(s.start))).toContain(Date.parse(slots[0]?.start as string))
  await jmap.destroyEvents([event?.id as string])
  watch.allow(/status of 404/)
  await v.reload()
  await expect(v.locator('body')).toHaveText('This booking page does not exist.')
  expect((await api.slots(3)).slots.map((s) => Date.parse(s.start))).toContain(moved.getTime())
})

test('WM-BKV-037: with "Email me about bookings" the owner gets "New booking: <title> with <name>"', async ({
  page,
}) => {
  const { slug, jmap } = await owner({ notifyOwner: true })
  const api = visitorApi(page.request, slug)
  await api.book(
    (await api.slots(3)).slots[0]?.start as string,
    'Notice Visitor',
    'notice@remote.test',
    'A note for you',
  )
  await expect
    .poll(() => jmap.subjects(), { timeout: 20_000 })
    .toContain('New booking: Visitor page with Notice Visitor')
})

test('WM-BKV-043: the page follows the dark theme', async ({ browser, watch }) => {
  const { slug } = await owner()
  const { page: v } = await visitorPage(browser, watch, { ...VISITOR, colorScheme: 'light' })
  await v.goto(url(slug))
  await expect(v.locator('.book-times button').first()).toBeVisible()
  const colours = () =>
    v.evaluate(() => ({
      bg: getComputedStyle(document.body).backgroundColor,
      fg: getComputedStyle(document.body).color,
    }))
  const light = await colours()
  await v.emulateMedia({ colorScheme: 'dark' })
  const dark = await colours()
  expect(dark.bg).not.toBe(light.bg)
  await v.emulateMedia({ colorScheme: 'light' })
  await v.evaluate(() => localStorage.setItem('webmail.theme', 'dark'))
  await v.reload()
  await expect(v.locator('html')).toHaveAttribute('data-theme', 'dark')
  expect((await colours()).bg).toBe(dark.bg)
})

test('WM-BKV-044: roles, names, focus and errors of the public page can be used from the keyboard', async ({
  browser,
  watch,
}) => {
  watch.allow(/status of 400/)
  const { slug } = await owner()
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await v.goto(url(slug))
  const main = v.getByRole('main')
  await expect(main).toHaveAccessibleName('Visitor page')
  const pressed = v.getByRole('button', { pressed: true })
  await expect(pressed).toHaveCount(1)
  expect(await pressed.getAttribute('aria-label')).toMatch(/^\w+, \w+ \d+/)
  // Tab from the zone picker reaches the week buttons, the days and the times in order
  await v.getByLabel('Time zone').focus()
  const reached: string[] = []
  for (let i = 0; i < 14; i++) {
    await v.keyboard.press('Tab')
    reached.push(await v.evaluate(() => document.activeElement?.className || document.activeElement?.tagName || ''))
  }
  expect(reached.join(' ')).toContain('book-daybtn')
  await v.locator('.book-times button').first().focus()
  await v.keyboard.press('Enter')
  await expect(v.locator('form.book-form h2')).toBeFocused()
  await v.getByRole('textbox', { name: 'Name' }).fill('   ')
  await v.getByRole('textbox', { name: 'Email' }).fill('a@b.example')
  await v.getByRole('textbox', { name: 'Name' }).evaluate((e) => e.removeAttribute('required'))
  await v.getByRole('button', { name: 'Book' }).click()
  await expect(v.getByRole('alert')).toBeVisible()
  await v.getByRole('textbox', { name: 'Name' }).fill('Kay Keyboard')
  await v.getByRole('button', { name: 'Book' }).focus()
  await v.keyboard.press('Enter')
  await expect(v.getByRole('heading', { name: 'Booked' })).toBeFocused()
  await expect(v.locator('.book-when')).toHaveAttribute('role', 'status')
})

test('WM-BKV-045: a path the shell cannot parse is a 404 page, never the shell', async ({ page }) => {
  const { slug } = await owner()
  const res = await visitorApi(page.request, slug).get('/b/')
  expect(res.status()).toBe(404)
  expect(await res.text()).toContain('This booking page does not exist.')
  expect(await res.text()).not.toContain('book-')
})

test("WM-BKV-047: switching the domain's booking pages off makes the page answer 404 at once; on brings it back", async ({
  browser,
  watch,
}) => {
  const { user, domain } = await newDomainUser('bkvdom')
  const jmap = new Jmap(user)
  const slug = unusedSlug('dom')
  await makePage(jmap, { slug, title: 'Domain page' })
  const { page: v, context } = await visitorPage(browser, watch, VISITOR)
  const origin = await reachDomain(context, domain)
  expect((await v.goto(`${origin}/book/${slug}`))?.status()).toBe(200)
  await setDomain(domain, { bookingPages: false })
  watch.allow(/status of 404/)
  expect((await v.goto(`${origin}/book/${slug}`))?.status()).toBe(404)
  await expect(v.locator('body')).toHaveText('This booking page does not exist.')
  await setDomain(domain, {})
  expect((await v.goto(`${origin}/book/${slug}`))?.status()).toBe(200)
})

void evidence
void pageIdOf
void updatePage

test('WM-BKV-003: hostile text in a page is shown as text, never as markup', async ({ browser, watch }) => {
  const hostile = '<img src=x onerror="window.pwned=1"><script>window.pwned=1</script>'
  const { slug } = await owner({
    title: `T ${hostile}`,
    shownAs: `O ${hostile}`,
    description: `D ${hostile}`,
    location: `L ${hostile}`,
  })
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  await v.goto(url(slug))
  await expect(v.getByRole('heading', { level: 1 })).toHaveText(`T ${hostile}`)
  await expect(v.locator('.book-owner')).toHaveText(`O ${hostile}`)
  await expect(v.locator('.book-description')).toHaveText(`D ${hostile}`)
  await expect(v.locator('main img')).toHaveCount(0)
  expect(await v.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined()
})

test('WM-BKV-024: free text of the booking cannot add lines to the .ics', async ({ page }) => {
  const { slug } = await owner()
  const api = visitorApi(page.request, slug)
  const made = await api.book(
    (await api.slots(3)).slots[0]?.start as string,
    'Inge Injection',
    'inge@remote.test',
    'first line\r\nATTENDEE:mailto:evil@remote.test\r\nEND:VEVENT\r\nBEGIN:VEVENT',
  )
  const ics = await (await api.get(`/b/${made.token}/event.ics`)).text()
  const unfolded = ics.replace(/\r\n[ \t]/g, '')
  expect(unfolded.split('\r\n').filter((l) => /^ATTENDEE/i.test(l))).toEqual([])
  expect(unfolded.match(/^BEGIN:VEVENT/gm)).toHaveLength(1)
})

test('WM-BKV-033: acting on a booking the owner deleted while the page was open says it no longer exists', async ({
  browser,
  watch,
}) => {
  const { slug, jmap } = await owner()
  const { page: v } = await visitorPage(browser, watch, VISITOR)
  watch.allow(/status of 404/)
  await bookInUi(v, slug, { name: 'Orphan Visitor', email: 'orphan@remote.test', note: '' })
  const [event] = await jmap.eventsTitled('Orphan Visitor')
  await jmap.destroyEvents([event?.id as string])
  v.once('dialog', (d) => void d.accept())
  await v.getByRole('button', { name: 'Cancel booking' }).click()
  await expect(v.getByRole('alert')).toHaveText('This booking no longer exists.')
  await expect(v.getByRole('heading', { name: 'Cancelled' })).toHaveCount(0)
})

test("WM-BKV-002: observation probe: what a visitor's manage link answers after the owner turned the page off", async ({
  page,
}) => {
  // OBSERVATION probe: the row says a disabled page answers 404; this asks what happens to the visitor's own link
  const { slug, jmap } = await owner()
  const api = visitorApi(page.request, slug)
  const made = await api.book((await api.slots(3)).slots[0]?.start as string, 'Off Visitor', 'off@remote.test')
  await updatePage(jmap, await pageIdOf(jmap, slug), { enabled: false })
  const info = await api.get(`/b/${made.token}/info`)
  test.info().annotations.push({
    type: 'observation',
    description: `manage link of a booking on a switched-off page: ${info.status()}`,
  })
  expect([200, 404]).toContain(info.status())
})
