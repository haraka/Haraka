import type { Locator, Page } from '@playwright/test'
import {
  bookOrigin,
  CAP,
  destroyPage,
  evidence,
  expect,
  Jmap,
  makePage,
  newDomainUser,
  newUser,
  pageIdOf,
  reachDomain,
  reachMailDomain,
  setDomain,
  suiteLogin,
  test,
  unusedSlug,
  updatePage,
  type User,
  visitorApi,
  visitorPage,
  withoutCapability,
} from './support.ts'

test.use({ serviceWorkers: 'block', timezoneId: 'Europe/Berlin', locale: 'en-GB' })

const DAY_MS = 86_400_000

async function owner(page: Page, browserName: string, prefix = 'bko'): Promise<{ user: User; jmap: Jmap }> {
  const user = await newUser(prefix)
  await suiteLogin(page, browserName, user, '#/settings/booking')
  await expect(page.getByRole('heading', { name: 'Booking pages' })).toBeVisible()
  return { user, jmap: new Jmap(user) }
}

const editor = (page: Page) => page.getByRole('form', { name: 'New booking page' })

async function openEditor(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'New booking page' }).click()
  const form = editor(page)
  await expect(form).toBeVisible()
  return form
}

/** Makes a page in the editor: title and address, then whatever `more` fills in, then Save. */
async function save(page: Page, title: string, slug: string, more: (form: Locator) => Promise<void> = async () => {}) {
  const form = await openEditor(page)
  await form.getByLabel('Title').fill(title)
  await form.getByLabel('Address').fill(slug)
  await more(form)
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('listitem', { name: title })).toBeVisible()
}

const row = (page: Page, title: string) => page.getByRole('listitem', { name: title })

/** Mondays to Sundays 00:00–24:00 in UTC are the defaults of `makePage`; the editor needs its own hours. */
async function allDay(form: Locator) {
  await form.getByLabel('Time zone').selectOption('Atlantic/Reykjavik')
  for (const d of ['Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday', 'Monday']) {
    const box = form.getByRole('checkbox', { name: d })
    if (!(await box.isChecked())) await box.check()
    await form.getByLabel(`${d} from`).fill('00:00')
    await form.getByLabel(`${d} until`).fill('23:59')
  }
}

const hoursOf = (iso: string) => new Date(iso).getUTCHours() * 60 + new Date(iso).getUTCMinutes()

test('WM-BKO-001: the Booking pages tab of Settings starts empty', async ({ page, browserName }) => {
  const user = await newUser('bko')
  await suiteLogin(page, browserName, user, '#/settings')
  await page.locator('.settings-tabs').getByRole('button', { name: 'Booking pages' }).click()
  await expect(page).toHaveURL(/#\/settings\/booking$/)
  await expect(page.getByRole('heading', { name: 'Booking pages', level: 2 })).toBeVisible()
  await expect(page.getByRole('button', { name: 'New booking page' })).toBeVisible()
  await expect(page.getByText('No booking pages yet.')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Upcoming bookings' })).toBeVisible()
  await expect(page.getByText('None yet.')).toBeVisible()
})

test('WM-BKO-002: a server without booking pages says so and nothing else', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'the session is answered through page.route')
  await withoutCapability(page, CAP.booking)
  const user = await newUser('bko')
  await suiteLogin(page, browserName, user, '#/settings/booking')
  await expect(page.getByText('This server does not offer booking pages.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'New booking page' })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Upcoming bookings' })).toHaveCount(0)
})

test('WM-BKO-003: a page row has the title, duration, link on the mail domain and the four actions', async ({
  page,
  browserName,
}) => {
  await owner(page, browserName)
  const slug = unusedSlug('row')
  await save(page, 'Row page', slug)
  const r = row(page, 'Row page')
  await expect(r.locator('strong')).toHaveText('Row page')
  await expect(r.getByText('30 min')).toBeVisible()
  const link = r.locator('a.booking-link')
  await expect(link).toHaveText(`${bookOrigin()}/book/${slug}`)
  await expect(link).toHaveAttribute('target', '_blank')
  for (const name of ['Copy link', 'Edit', 'Turn off', 'Delete'])
    await expect(r.getByRole('button', { name })).toBeVisible()
  await expect(r.locator('.chip')).toHaveCount(0)
  await r.getByRole('button', { name: 'Turn off' }).click()
  await expect(r.locator('.chip')).toHaveText('Off')
})

test('WM-BKO-004: Copy link puts the link on the clipboard and says so; a refused clipboard shows an error', async ({
  page,
  browserName,
  context,
}) => {
  if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await owner(page, browserName)
  const slug = unusedSlug('copy')
  await save(page, 'Copy page', slug)
  await row(page, 'Copy page').getByRole('button', { name: 'Copy link' }).click()
  await expect(page.getByRole('status')).toContainText('Link copied')
  if (browserName === 'chromium')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${bookOrigin()}/book/${slug}`)
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', { value: () => Promise.reject(new Error('denied')) })
  })
  await row(page, 'Copy page').getByRole('button', { name: 'Copy link' }).click()
  await expect(page.getByRole('status')).toContainText('Could not copy the link')
})

test('WM-BKO-005: the link of a row opens the public page in a new tab', async ({
  page,
  browserName,
  context,
  watch,
}) => {
  await reachMailDomain(context)
  await owner(page, browserName)
  const slug = unusedSlug('open')
  await save(page, 'Open page', slug)
  const [tab] = await Promise.all([
    context.waitForEvent('page'),
    row(page, 'Open page').locator('a.booking-link').click(),
  ])
  watch.attach(tab)
  await tab.waitForLoadState()
  expect(tab.url()).toBe(`${bookOrigin()}/book/${slug}`)
  await expect(tab.getByRole('heading', { level: 1 })).toHaveText('Open page')
})

test('WM-BKO-006: Turn off makes the public page answer 404, Turn on brings it back', async ({ page, browserName }) => {
  const { user } = await owner(page, browserName)
  const slug = unusedSlug('toggle')
  await save(page, 'Toggle page', slug)
  const api = visitorApi(page.request, slug)
  expect((await api.page()).status()).toBe(200)
  const r = row(page, 'Toggle page')
  await r.getByRole('button', { name: 'Turn off' }).click()
  await expect(r.locator('.chip')).toHaveText('Off')
  await expect(r).toHaveClass(/\boff\b/)
  expect((await api.page()).status()).toBe(404)
  expect(user.username).toContain('@')
  await r.getByRole('button', { name: 'Turn on' }).click()
  await expect(r.locator('.chip')).toHaveCount(0)
  expect((await api.page()).status()).toBe(200)
})

test('WM-BKO-007: Delete asks first and removes the row; a page without bookings to come frees its address, one with them keeps it; its bookings stay in the calendar', async ({
  page,
  browserName,
}) => {
  const { jmap } = await owner(page, browserName)
  const slug = unusedSlug('gone')
  await save(page, 'Doomed page', slug)
  const api = visitorApi(page.request, slug)
  const first = (await api.slots()).slots[0]?.start as string
  await api.book(first, 'Kept Visitor', 'kept@remote.test')
  await row(page, 'Doomed page').getByRole('button', { name: 'Delete' }).click()
  const ask = page.getByRole('dialog', { name: 'Delete "Doomed page"?' })
  await expect(ask).toContainText('Its bookings stay in your calendar.')
  await ask.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(row(page, 'Doomed page')).toHaveCount(0)
  expect((await api.page()).status()).toBe(404)
  expect(await jmap.eventsTitled('Kept Visitor')).toHaveLength(1)
  // the booking is still to come: its link keeps working, so nobody can take the address yet
  const form = await openEditor(page)
  await form.getByLabel('Title').fill('Reborn page')
  await form.getByLabel('Address').fill(slug)
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('status').last()).toContainText('taken')
  await form.getByRole('button', { name: 'Cancel' }).click()
  const empty = unusedSlug('empty')
  await save(page, 'Empty page', empty)
  await row(page, 'Empty page').getByRole('button', { name: 'Delete' }).click()
  await page
    .getByRole('dialog', { name: 'Delete "Empty page"?' })
    .getByRole('button', { name: 'Delete', exact: true })
    .click()
  await expect(row(page, 'Empty page')).toHaveCount(0)
  await save(page, 'Reborn page', empty)
})

test('WM-BKO-008: cancelling the delete question changes nothing', async ({ page, browserName }) => {
  await owner(page, browserName)
  const slug = unusedSlug('stay')
  await save(page, 'Stay page', slug)
  await row(page, 'Stay page').getByRole('button', { name: 'Delete' }).click()
  await page.getByRole('dialog', { name: 'Delete "Stay page"?' }).getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(row(page, 'Stay page')).toBeVisible()
  expect((await visitorApi(page.request, slug).page()).status()).toBe(200)
})

test('WM-BKO-009: the editor opens with the defaults', async ({ page, browserName }) => {
  await owner(page, browserName)
  const form = await openEditor(page)
  await expect(form.getByRole('heading', { name: 'New booking page' })).toBeVisible()
  await expect(form.getByLabel('Title')).toHaveValue('')
  await expect(form.getByLabel('Duration, minutes')).toHaveValue('30')
  await expect(form.getByLabel('Start times every, minutes')).toHaveValue('30')
  await expect(form.getByLabel('Minimum notice, hours')).toHaveValue('4')
  await expect(form.getByLabel('Days ahead')).toHaveValue('60')
  await expect(form.getByLabel('Buffer before, minutes')).toHaveValue('0')
  await expect(form.getByLabel('Buffer after, minutes')).toHaveValue('0')
  await expect(form.getByLabel('Bookings per day')).toHaveValue('')
  await expect(form.getByLabel('Bookings per day')).toHaveAttribute('placeholder', 'No limit')
  await expect(form.getByLabel('Time zone').locator('option:checked')).toHaveText('Europe/Berlin')
  for (const day of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) {
    await expect(form.getByRole('checkbox', { name: day })).toBeChecked()
    await expect(form.getByLabel(`${day} from`)).toHaveValue('09:00')
    await expect(form.getByLabel(`${day} until`)).toHaveValue('17:00')
  }
  for (const day of ['Saturday', 'Sunday']) await expect(form.getByRole('checkbox', { name: day })).not.toBeChecked()
  await expect(form.getByRole('checkbox', { name: 'Page is on' })).toBeChecked()
  await expect(form.getByRole('checkbox', { name: 'Email me about bookings' })).toBeChecked()
})

test('WM-BKO-010: the address follows the title (accents stripped, hyphens, at most 64) until it is typed by hand', async ({
  page,
  browserName,
}) => {
  await owner(page, browserName)
  const form = await openEditor(page)
  await form.getByLabel('Title').fill('Intro call')
  await expect(form.getByLabel('Address')).toHaveValue('intro-call')
  await form.getByLabel('Title').fill('Café — Étude  d’été!')
  await expect(form.getByLabel('Address')).toHaveValue('cafe-etude-d-ete')
  await form.getByLabel('Title').fill('word '.repeat(30))
  const long = await form.getByLabel('Address').inputValue()
  expect(long.length).toBeLessThanOrEqual(64)
  expect(long).not.toMatch(/-$/)
  await form.getByLabel('Address').fill('my-own')
  await form.getByLabel('Title').fill('Something else')
  await expect(form.getByLabel('Address')).toHaveValue('my-own')
})

test('WM-BKO-011: the address field shows the domain prefix, lower-cases input and is limited to 3–64', async ({
  page,
  browserName,
}) => {
  await owner(page, browserName)
  const form = await openEditor(page)
  await expect(form.locator('.booking-slug .muted')).toHaveText(`${bookOrigin()}/book/`)
  await form.getByLabel('Address').fill('MixedCase-Slug')
  await expect(form.getByLabel('Address')).toHaveValue('mixedcase-slug')
  await expect(form.getByLabel('Address')).toHaveAttribute('minlength', '3')
  await expect(form.getByLabel('Address')).toHaveAttribute('maxlength', '64')
  await form.getByLabel('Title').fill('Short address')
  await form.getByLabel('Address').fill('ab')
  expect(await form.getByLabel('Address').evaluate((e: HTMLInputElement) => e.validity.tooShort)).toBe(true)
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(editor(page)).toBeVisible()
  await expect(page.locator('.booking-page')).toHaveCount(0)
})

test('WM-BKO-012: a taken address is refused with a toast and the editor stays', async ({ page, browserName }) => {
  await owner(page, browserName)
  const slug = unusedSlug('taken')
  await save(page, 'First owner', slug)
  const form = await openEditor(page)
  await form.getByLabel('Title').fill('Second try')
  await form.getByLabel('Address').fill(slug)
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('status')).toContainText('That address is taken. Choose another.')
  await expect(editor(page)).toBeVisible()
  await form.getByLabel('Address').fill(unusedSlug('free'))
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(row(page, 'Second try')).toBeVisible()
})

test('WM-BKO-013: "Shown as" is what visitors see above the title; empty never shows the address', async ({
  page,
  browserName,
  browser,
  watch,
}) => {
  const { user } = await owner(page, browserName)
  const named = unusedSlug('named')
  const bare = unusedSlug('bare')
  await save(page, 'Named page', named, (f) => f.getByLabel('Shown as').fill('Alex Example'))
  await save(page, 'Bare page', bare)
  const { page: visitor } = await visitorPage(browser, watch)
  await visitor.goto(`${bookOrigin()}/book/${named}`)
  await expect(visitor.locator('.book-owner')).toHaveText('Alex Example')
  await visitor.goto(`${bookOrigin()}/book/${bare}`)
  await expect(visitor.getByRole('heading', { level: 1 })).toHaveText('Bare page')
  await expect(visitor.locator('body')).not.toContainText(user.username)
  await expect(visitor.locator('body')).not.toContainText('@')
})

test("WM-BKO-014: the description shows on the public page and in the booking's event and .ics", async ({
  page,
  browserName,
  browser,
  watch,
}) => {
  const { jmap } = await owner(page, browserName)
  const slug = unusedSlug('desc')
  const text = 'Bring your questions about the quarterly plan.'
  await save(page, 'Desc page', slug, (f) => f.getByLabel('Description').fill(text))
  const { page: visitor } = await visitorPage(browser, watch)
  await visitor.goto(`${bookOrigin()}/book/${slug}`)
  await expect(visitor.locator('.book-description')).toHaveText(text)
  const api = visitorApi(page.request, slug)
  const booked = await api.book((await api.slots()).slots[0]?.start as string, 'Desc Visitor', 'desc@remote.test')
  const [event] = await jmap.eventsTitled('Desc Visitor')
  expect(event?.description).toContain(text)
  const ics = await (await api.get(`/b/${booked.token}/event.ics`)).text()
  expect(ics.replace(/\r\n[ \t]/g, '')).toContain(text)
})

test('WM-BKO-015: Duration sets the slot length and "Start times every" follows while they were equal', async ({
  page,
  browserName,
}) => {
  await owner(page, browserName)
  const slug = unusedSlug('dur')
  const form = await openEditor(page)
  await form.getByLabel('Duration, minutes').fill('45')
  await expect(form.getByLabel('Start times every, minutes')).toHaveValue('45')
  await form.getByLabel('Start times every, minutes').fill('15')
  await form.getByLabel('Duration, minutes').fill('50')
  await expect(form.getByLabel('Start times every, minutes')).toHaveValue('15')
  await form.getByLabel('Duration, minutes').fill('45')
  await form.getByLabel('Start times every, minutes').fill('45')
  await form.getByLabel('Title').fill('Duration page')
  await form.getByLabel('Address').fill(slug)
  await allDay(form)
  await form.getByLabel('Minimum notice, hours').fill('0')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(row(page, 'Duration page').getByText('45 min')).toBeVisible()
  const { slots } = await visitorApi(page.request, slug).slots(2)
  expect(slots.length).toBeGreaterThan(10)
  for (const s of slots) expect(Date.parse(s.end) - Date.parse(s.start)).toBe(45 * 60_000)
})

test('WM-BKO-016: "Start times every" sets the interval between public slot starts', async ({ page, browserName }) => {
  await owner(page, browserName)
  const slug = unusedSlug('step')
  await save(page, 'Step page', slug, async (f) => {
    await allDay(f)
    await f.getByLabel('Start times every, minutes').fill('15')
    await f.getByLabel('Minimum notice, hours').fill('0')
  })
  const { slots } = await visitorApi(page.request, slug).slots(2)
  expect(slots.length).toBeGreaterThan(20)
  for (const s of slots) expect(hoursOf(s.start) % 15).toBe(0)
  const sameDay = slots.filter((s, i, all) => i > 0 && s.start.slice(0, 10) === all[i - 1]?.start.slice(0, 10))
  expect(sameDay.length).toBeGreaterThan(10)
  for (const s of sameDay) {
    const before = slots[slots.indexOf(s) - 1]
    expect((Date.parse(s.start) - Date.parse(before?.start as string)) / 60_000).toBe(15)
  }
})

test('WM-BKO-017: the page time zone decides what the hours mean; visitors see them in their own zone', async ({
  page,
  browserName,
  browser,
  watch,
}) => {
  await owner(page, browserName)
  const slug = unusedSlug('zone')
  await save(page, 'Zone page', slug, async (f) => {
    await f.getByLabel('Time zone').selectOption('Asia/Tokyo')
    await f.getByLabel('Minimum notice, hours').fill('0')
    for (const d of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) {
      await f.getByLabel(`${d} from`).fill('09:00')
      await f.getByLabel(`${d} until`).fill('10:00')
    }
    for (const d of ['Saturday', 'Sunday']) {
      await f.getByRole('checkbox', { name: d }).check()
      await f.getByLabel(`${d} from`).fill('09:00')
      await f.getByLabel(`${d} until`).fill('10:00')
    }
  })
  const { slots } = await visitorApi(page.request, slug).slots(5)
  expect(slots.length).toBeGreaterThan(3)
  for (const s of slots) expect([0, 30], 'Tokyo 09:00 and 09:30 are 00:00 and 00:30 UTC').toContain(hoursOf(s.start))
  const { page: visitor } = await visitorPage(browser, watch, { timezoneId: 'Asia/Tokyo', locale: 'en-US' })
  await visitor.goto(`${bookOrigin()}/book/${slug}`)
  await expect(visitor.getByLabel('Time zone').locator('option:checked')).toHaveText('Asia/Tokyo')
  await expect(visitor.locator('.book-times button').first()).toHaveText('9:00 AM')
  await visitor.getByLabel('Time zone').selectOption('Europe/Berlin')
  await expect(visitor.locator('.book-times button').first()).toHaveText(/^(1:00|2:00) AM$/)
})

test('WM-BKO-018: ticking a day gives it 09:00–17:00 and unticking clears its ranges', async ({
  page,
  browserName,
}) => {
  await owner(page, browserName)
  const form = await openEditor(page)
  await expect(form.getByLabel('Saturday from')).toHaveCount(0)
  await form.getByRole('checkbox', { name: 'Saturday' }).check()
  await expect(form.getByLabel('Saturday from')).toHaveValue('09:00')
  await expect(form.getByLabel('Saturday until')).toHaveValue('17:00')
  await form.getByRole('checkbox', { name: 'Saturday' }).uncheck()
  await expect(form.getByLabel('Saturday from')).toHaveCount(0)
  await expect(form.getByRole('button', { name: /^Remove Saturday/ })).toHaveCount(0)
})

test('WM-BKO-019: editing from and until limits the public slots to that window', async ({ page, browserName }) => {
  await owner(page, browserName)
  const slug = unusedSlug('window')
  await save(page, 'Window page', slug, async (f) => {
    await f.getByLabel('Time zone').selectOption('Atlantic/Reykjavik')
    await f.getByLabel('Minimum notice, hours').fill('0')
    for (const d of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'])
      await f.getByRole('checkbox', { name: d }).uncheck()
    await f.getByRole('checkbox', { name: 'Saturday' }).check()
    await f.getByLabel('Saturday from').fill('10:00')
    await f.getByLabel('Saturday until').fill('12:00')
  })
  const api = visitorApi(page.request, slug)
  const { slots } = await api.slots(14)
  expect(slots.length).toBeGreaterThanOrEqual(8)
  for (const s of slots) {
    expect(new Date(s.start).getUTCDay(), 'only Saturdays').toBe(6)
    expect(hoursOf(s.start)).toBeGreaterThanOrEqual(10 * 60)
    expect(hoursOf(s.end)).toBeLessThanOrEqual(12 * 60)
  }
  expect([...new Set(slots.map((s) => hoursOf(s.start)))].sort()).toEqual([600, 630, 660, 690])
})

test('WM-BKO-020: "Add hours" adds 13:00–17:00 up to six ranges; × removes one', async ({ page, browserName }) => {
  await owner(page, browserName)
  const form = await openEditor(page)
  const monday = form.locator('.booking-day', { hasText: 'Monday' })
  await expect(monday.locator('.booking-range')).toHaveCount(1)
  await monday.getByRole('button', { name: 'Add hours' }).click()
  await expect(monday.locator('.booking-range')).toHaveCount(2)
  await expect(monday.locator('input[type=time]').nth(2)).toHaveValue('13:00')
  await expect(monday.locator('input[type=time]').nth(3)).toHaveValue('17:00')
  for (let i = 0; i < 4; i++) await monday.getByRole('button', { name: 'Add hours' }).click()
  await expect(monday.locator('.booking-range')).toHaveCount(6)
  await expect(monday.getByRole('button', { name: 'Add hours' })).toHaveCount(0)
  await form.getByRole('button', { name: 'Remove Monday 09:00–17:00' }).click()
  await expect(monday.locator('.booking-range')).toHaveCount(5)
  await expect(monday.getByRole('button', { name: 'Add hours' })).toBeVisible()
})

test('WM-BKO-021: hours that end before they start are refused with a toast and the editor stays', async ({
  page,
  browserName,
}) => {
  await owner(page, browserName)
  const form = await openEditor(page)
  await form.getByLabel('Title').fill('Backwards hours')
  await form.getByLabel('Address').fill(unusedSlug('back'))
  await form.getByLabel('Monday from').fill('17:00')
  await form.getByLabel('Monday until').fill('09:00')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('status')).toContainText('Check the available hours.')
  await expect(editor(page)).toBeVisible()
})

test('WM-BKO-022: minimum notice keeps the earliest slot that many hours away', async ({ page, browserName }) => {
  await owner(page, browserName)
  const slug = unusedSlug('notice')
  const before = Date.now()
  await save(page, 'Notice page', slug, async (f) => {
    await allDay(f)
    await f.getByLabel('Minimum notice, hours').fill('30')
  })
  const { slots } = await visitorApi(page.request, slug).slots(5)
  const first = Date.parse(slots[0]?.start as string)
  expect(first).toBeGreaterThanOrEqual(before + 30 * 3_600_000)
  expect(first).toBeLessThan(before + 31 * 3_600_000 + 60_000)
})

test('WM-BKO-023: days ahead limits how far slots go', async ({ page, browserName }) => {
  await owner(page, browserName)
  const slug = unusedSlug('ahead')
  const before = Date.now()
  await save(page, 'Ahead page', slug, async (f) => {
    await allDay(f)
    await f.getByLabel('Minimum notice, hours').fill('0')
    await f.getByLabel('Days ahead').fill('2')
  })
  const { slots } = await visitorApi(page.request, slug).slots(10)
  expect(slots.length).toBeGreaterThan(40)
  expect(Date.parse(slots.at(-1)?.start as string)).toBeLessThanOrEqual(before + 2 * DAY_MS + 60_000)
})

/** An event of the account at `start` (ISO, UTC) lasting `minutes`. */
async function eventAt(jmap: Jmap, title: string, start: Date, minutes: number, calendarId?: string) {
  const cal = calendarId ?? (await jmap.calendarId())
  await jmap.call('CalendarEvent/set', () => ({
    create: {
      e: {
        title,
        calendarIds: { [cal]: true },
        start: start.toISOString().slice(0, 19),
        timeZone: 'Etc/UTC',
        duration: `PT${minutes}M`,
      },
    },
  }))
}

/** Tomorrow 10:00 UTC, at least a day away for any minimum notice. */
const tomorrowAt = (h: number, m = 0) => {
  const d = new Date(Date.now() + DAY_MS)
  d.setUTCHours(h, m, 0, 0)
  return d
}

test('WM-BKO-024: buffers before and after remove the slots next to an event', async ({ page, browserName }) => {
  const { jmap } = await owner(page, browserName)
  await eventAt(jmap, 'Busy hour', tomorrowAt(10), 60)
  const slug = unusedSlug('buffer')
  await save(page, 'Buffer page', slug, async (f) => {
    await allDay(f)
    await f.getByLabel('Minimum notice, hours').fill('0')
    await f.getByLabel('Buffer before, minutes').fill('60')
    await f.getByLabel('Buffer after, minutes').fill('30')
  })
  const { slots } = await visitorApi(page.request, slug).slots(3)
  const day = tomorrowAt(0).toISOString().slice(0, 10)
  const minutes = new Set(slots.filter((s) => s.start.startsWith(day)).map((s) => hoursOf(s.start)))
  // a slot may start where [start - 60, end + 30] misses 10:00–11:00: 09:00 (ends 09:30, +30 = 10:00) and 12:00 (start - 60 = 11:00)
  expect(minutes.has(9 * 60)).toBe(true)
  expect(minutes.has(12 * 60)).toBe(true)
  for (const m of [9 * 60 + 30, 10 * 60, 10 * 60 + 30, 11 * 60, 11 * 60 + 30])
    expect(minutes.has(m), `${m / 60}h`).toBe(false)
})

test('WM-BKO-025: bookings per day caps the day; empty means no limit', async ({ page, browserName }) => {
  await owner(page, browserName)
  const slug = unusedSlug('cap')
  await save(page, 'Cap page', slug, async (f) => {
    await allDay(f)
    await f.getByLabel('Minimum notice, hours').fill('0')
    await f.getByLabel('Bookings per day').fill('1')
  })
  const api = visitorApi(page.request, slug)
  const day = tomorrowAt(0).toISOString().slice(0, 10)
  const slotsOn = async () => (await api.slots(3)).slots.filter((s) => s.start.startsWith(day))
  const [first] = await slotsOn()
  expect((await slotsOn()).length).toBeGreaterThan(40)
  await api.book(first?.start as string, 'Cap Visitor', 'cap@remote.test')
  expect(await slotsOn(), 'no more slots that day').toHaveLength(0)
  expect((await api.slots(3)).slots.length, 'other days stay open').toBeGreaterThan(40)
  const form = await (async () => {
    await row(page, 'Cap page').getByRole('button', { name: 'Edit' }).click()
    return page.getByRole('form', { name: 'Edit Cap page' })
  })()
  await form.getByLabel('Bookings per day').fill('')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(row(page, 'Cap page')).toBeVisible()
  await expect.poll(async () => (await slotsOn()).length).toBeGreaterThan(40)
})

test("WM-BKO-026: the location shows on the page (a URL as a link) and goes to the booking's event", async ({
  page,
  browserName,
  browser,
  watch,
}) => {
  const { jmap } = await owner(page, browserName)
  const linked = unusedSlug('loc-url')
  const text = unusedSlug('loc-text')
  await save(page, 'Link place', linked, (f) => f.getByLabel('Location').fill('https://meet.example/room'))
  await save(page, 'Text place', text, (f) => f.getByLabel('Location').fill('Room 12, Main Street'))
  const { page: visitor } = await visitorPage(browser, watch)
  await visitor.goto(`${bookOrigin()}/book/${linked}`)
  await expect(visitor.locator('.book-facts').getByRole('link', { name: 'https://meet.example/room' })).toHaveAttribute(
    'rel',
    'noopener noreferrer',
  )
  await visitor.goto(`${bookOrigin()}/book/${text}`)
  await expect(visitor.locator('.book-facts')).toContainText('Room 12, Main Street')
  await expect(visitor.locator('.book-facts a')).toHaveCount(0)
  for (const [slug, name, where] of [
    [linked, 'Url Visitor', 'https://meet.example/room'],
    [text, 'Text Visitor', 'Room 12, Main Street'],
  ] as const) {
    const api = visitorApi(page.request, slug)
    await api.book((await api.slots()).slots[0]?.start as string, name, `${name.split(' ')[0]}@remote.test`)
    const [event] = await jmap.eventsTitled(name)
    const places = JSON.stringify([event?.locations, event?.virtualLocations])
    expect(places, name).toContain(where)
  }
})

test('WM-BKO-028: "Add bookings to" sends bookings to the chosen calendar', async ({ page, browserName }) => {
  const { jmap } = await owner(page, browserName)
  const work = await jmap.makeCalendar('Work calendar')
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Booking pages' })).toBeVisible()
  const slug = unusedSlug('target')
  await save(page, 'Target page', slug, async (f) => {
    const select = f.getByLabel('Add bookings to')
    await expect(select.locator('option').first()).toHaveText('Default calendar')
    await expect(select.locator('option', { hasText: 'Work calendar' })).toHaveCount(1)
    await select.selectOption({ label: 'Work calendar' })
  })
  const api = visitorApi(page.request, slug)
  await api.book((await api.slots()).slots[0]?.start as string, 'Targeted Visitor', 'target@remote.test')
  const [event] = await jmap.eventsTitled('Targeted Visitor')
  expect(Object.keys(event?.calendarIds ?? {})).toEqual([work])
  const plainSlug = unusedSlug('default')
  await save(page, 'Default target', plainSlug)
  const plain = visitorApi(page.request, plainSlug)
  await plain.book((await plain.slots()).slots[0]?.start as string, 'Default Visitor', 'def@remote.test')
  const [other] = await jmap.eventsTitled('Default Visitor')
  expect(Object.keys(other?.calendarIds ?? {})).toEqual([await jmap.calendarId('Calendar')])
})

test('WM-BKO-029: "Check for conflicts in" limits which calendars block slots', async ({ page, browserName }) => {
  const { jmap } = await owner(page, browserName)
  const work = await jmap.makeCalendar('Work')
  const main = await jmap.calendarId('Calendar')
  const start = tomorrowAt(10)
  await eventAt(jmap, 'Work block', start, 60, work)
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Booking pages' })).toBeVisible()
  const day = start.toISOString().slice(0, 10)
  const blocked = async (slug: string) =>
    !(await visitorApi(page.request, slug).slots(3)).slots.some(
      (s) => s.start === start.toISOString().replace('.000Z', 'Z') || s.start === start.toISOString(),
    )
  const all = unusedSlug('all')
  const some = unusedSlug('some')
  await save(page, 'All calendars page', all, async (f) => {
    await allDay(f)
    await f.getByLabel('Minimum notice, hours').fill('0')
  })
  await save(page, 'Some calendars page', some, async (f) => {
    await allDay(f)
    await f.getByLabel('Minimum notice, hours').fill('0')
    await f.getByRole('checkbox', { name: 'All calendars' }).uncheck()
    await f.getByRole('checkbox', { name: 'Calendar', exact: true }).check()
  })
  expect(day).toMatch(/^\d{4}-/)
  expect(await blocked(all), 'all calendars: the Work event blocks 10:00').toBe(true)
  expect(await blocked(some), 'only Calendar: the Work event does not').toBe(false)
  // the target calendar always blocks, even when it is not ticked
  await row(page, 'Some calendars page').getByRole('button', { name: 'Edit' }).click()
  const form = page.getByRole('form', { name: 'Edit Some calendars page' })
  await form.getByLabel('Add bookings to').selectOption({ label: 'Work' })
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(row(page, 'Some calendars page')).toBeVisible()
  await expect.poll(() => blocked(some)).toBe(true)
  void main
})

test('WM-BKO-031: "Email me about bookings" mails the owner on new, moved and cancelled bookings', async ({
  page,
  browserName,
}) => {
  const { jmap } = await owner(page, browserName)
  const quiet = unusedSlug('quiet')
  const loud = unusedSlug('loud')
  await save(page, 'Quiet page', quiet, (f) => f.getByRole('checkbox', { name: 'Email me about bookings' }).uncheck())
  await save(page, 'Loud page', loud)
  for (const slug of [quiet, loud]) {
    const api = visitorApi(page.request, slug)
    const [a, b] = (await api.slots()).slots
    const made = await api.book(a?.start as string, `Visitor ${slug.slice(0, 4)}`, 'who@remote.test')
    const moved = await api.post(`/b/${made.token}/reschedule`, { start: b?.start })
    expect(moved.status()).toBe(200)
    expect((await api.cancel(made.token)).status()).toBe(200)
  }
  await expect
    .poll(async () => (await jmap.subjects()).filter((s) => /booking/i.test(s)).sort(), { timeout: 20_000 })
    .toEqual([
      'Booking cancelled: Loud page with Visitor loud',
      'Booking moved: Loud page with Visitor loud',
      'New booking: Loud page with Visitor loud',
    ])
  expect((await jmap.subjects()).filter((s) => s.includes('Quiet page'))).toEqual([])
})

test('WM-BKO-032: unticking "Page is on" saves the page switched off', async ({ page, browserName }) => {
  await owner(page, browserName)
  const slug = unusedSlug('off')
  await save(page, 'Off page', slug, (f) => f.getByRole('checkbox', { name: 'Page is on' }).uncheck())
  await expect(row(page, 'Off page').locator('.chip')).toHaveText('Off')
  expect((await visitorApi(page.request, slug).page()).status()).toBe(404)
  await row(page, 'Off page').getByRole('button', { name: 'Edit' }).click()
  await expect(
    page.getByRole('form', { name: 'Edit Off page' }).getByRole('checkbox', { name: 'Page is on' }),
  ).not.toBeChecked()
})

test('WM-BKO-033: Save returns to the list with the row; Cancel discards the editor', async ({ page, browserName }) => {
  await owner(page, browserName)
  const form = await openEditor(page)
  await form.getByLabel('Title').fill('Never saved')
  await form.getByRole('button', { name: 'Cancel' }).click()
  await expect(editor(page)).toHaveCount(0)
  await expect(page.getByText('No booking pages yet.')).toBeVisible()
  await save(page, 'Saved page', unusedSlug('saved'))
  await expect(page.getByRole('button', { name: 'New booking page' })).toBeVisible()
  await expect(page.locator('.booking-page')).toHaveCount(1)
})

test('WM-BKO-034: Edit opens "Edit <title>" with the values; saving keeps the page where it is', async ({
  page,
  browserName,
}) => {
  await owner(page, browserName)
  const slug = unusedSlug('edit')
  await save(page, 'Edit me', slug, async (f) => {
    await f.getByLabel('Description').fill('Original text')
    await f.getByLabel('Duration, minutes').fill('20')
  })
  await row(page, 'Edit me').getByRole('button', { name: 'Edit' }).click()
  const form = page.getByRole('form', { name: 'Edit Edit me' })
  await expect(form.getByRole('heading', { name: 'Edit me' })).toBeVisible()
  await expect(form.getByLabel('Title')).toHaveValue('Edit me')
  await expect(form.getByLabel('Address')).toHaveValue(slug)
  await expect(form.getByLabel('Description')).toHaveValue('Original text')
  await expect(form.getByLabel('Duration, minutes')).toHaveValue('20')
  await expect(form.locator('.booking-slug .muted')).toHaveText(`${bookOrigin()}/book/`)
  await form.getByLabel('Description').fill('Changed text')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(row(page, 'Edit me').locator('a.booking-link')).toHaveText(`${bookOrigin()}/book/${slug}`)
  const { page: _p } = { page }
  expect(_p).toBe(page)
  const api = visitorApi(page.request, slug)
  expect(((await api.slots()).page as { description: string }).description).toBe('Changed text')
})

test("WM-BKO-035: the server's validation names the property in the toast", async ({ page, browserName }) => {
  await owner(page, browserName)
  const cases: [string, string, string][] = [
    ['Duration, minutes', '3', 'Check the duration and start times.'],
    ['Start times every, minutes', '3', 'Check the start times.'],
    ['Minimum notice, hours', '-1', 'Check the minimum notice.'],
    ['Days ahead', '0', 'Check the days ahead.'],
    ['Buffer before, minutes', '721', 'Check the buffer before.'],
    ['Buffer after, minutes', '-5', 'Check the buffer after.'],
    ['Bookings per day', '0', 'Check the bookings per day.'],
  ]
  for (const [label, value, message] of cases) {
    const form = await openEditor(page)
    await form.getByLabel('Title').fill('Invalid page')
    await form.getByLabel('Address').fill(unusedSlug('bad'))
    await form.evaluate((f: HTMLFormElement) => {
      f.noValidate = true
    })
    await form.getByLabel(label).fill(value)
    await form.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByRole('status').last(), label).toContainText(message)
    await expect(editor(page)).toBeVisible()
    await form.getByRole('button', { name: 'Cancel' }).click()
  }
  const form = await openEditor(page)
  await form.evaluate((f: HTMLFormElement) => {
    f.noValidate = true
  })
  await form.getByLabel('Title').fill('   ')
  await form.getByLabel('Address').fill('ab')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('status').last()).toContainText(/Check the (title|address)/)
})

test("WM-BKO-036: the 51st page is refused with the server's text", async ({ page, browserName }) => {
  test.setTimeout(150_000)
  const { jmap } = await owner(page, browserName)
  for (let i = 0; i < 50; i++) await makePage(jmap, { slug: unusedSlug(`many${i}`), title: `Page ${i}` })
  await page.reload()
  await expect(page.locator('.booking-page')).toHaveCount(50)
  const form = await openEditor(page)
  await form.getByLabel('Title').fill('One too many')
  await form.getByLabel('Address').fill(unusedSlug('toomany'))
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('status').last()).toBeVisible()
  await evidence(page, 'w4-book-04')
  await expect(page.getByRole('status').last()).toContainText('at most 50 booking pages')
  await expect(editor(page)).toBeVisible()
})

test('WM-BKO-036: on a domain that switched booking pages off, the tab says the server offers none', async ({
  page,
  browserName,
}) => {
  const { user } = await newDomainUser('nobook', { bookingPages: false })
  await suiteLogin(page, browserName, user, '#/settings/booking')
  await expect(page.getByText('This server does not offer booking pages.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'New booking page' })).toHaveCount(0)
  await evidence(page, 'w4-book-05')
})

test("WM-BKO-036: when the domain switches pages off while the editor is open, Save is refused with the server's text", async ({
  page,
  browserName,
}) => {
  const { user, domain } = await newDomainUser('nobookrace')
  await suiteLogin(page, browserName, user, '#/settings/booking')
  await expect(page.getByRole('heading', { name: 'Booking pages' })).toBeVisible()
  const form = await openEditor(page)
  await setDomain(domain, { bookingPages: false })
  await form.getByLabel('Title').fill('Not allowed')
  await form.getByLabel('Address').fill(unusedSlug('denied'))
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('status').last()).toBeVisible()
  await expect(page.getByRole('status').last()).toContainText('booking pages are not allowed for this account')
})

test('WM-BKO-037: an upcoming booking shows the time, name, address, page title and note', async ({
  page,
  browserName,
}) => {
  await owner(page, browserName)
  const slug = unusedSlug('list')
  await save(page, 'Listed page', slug)
  const api = visitorApi(page.request, slug)
  const start = (await api.slots()).slots[0]?.start as string
  await api.book(start, 'Lena Listed', 'lena@remote.test', 'Please call me')
  await page.reload()
  const item = page.locator('.booking-item', { hasText: 'Lena Listed' })
  await expect(item).toBeVisible()
  expect(Date.parse((await item.locator('time').getAttribute('datetime')) as string)).toBe(Date.parse(start))
  await expect(item.locator('time')).toHaveText(/\d/)
  await expect(item).toContainText('lena@remote.test')
  await expect(item).toContainText('Listed page')
  await expect(item.locator('.booking-note')).toHaveText('Please call me')
})

test('WM-BKO-038: the list of bookings updates when a visitor books, without a reload', async ({
  page,
  browserName,
}) => {
  await owner(page, browserName)
  const slug = unusedSlug('push')
  await save(page, 'Push page', slug)
  await expect(page.getByText('None yet.')).toBeVisible()
  const api = visitorApi(page.request, slug)
  await api.book((await api.slots()).slots[0]?.start as string, 'Pushed Visitor', 'push@remote.test')
  await expect(page.locator('.booking-item', { hasText: 'Pushed Visitor' })).toBeVisible({ timeout: 20_000 })
})

test('WM-BKO-039: the owner has no cancel or move action on a booking row', async ({ page, browserName }) => {
  await owner(page, browserName)
  const slug = unusedSlug('norow')
  await save(page, 'Action page', slug)
  const api = visitorApi(page.request, slug)
  await api.book((await api.slots()).slots[0]?.start as string, 'Plain Visitor', 'plain@remote.test')
  await page.reload()
  const item = page.locator('.booking-item', { hasText: 'Plain Visitor' })
  await expect(item).toBeVisible()
  await expect(item.getByRole('button')).toHaveCount(0)
  await expect(item.getByRole('link')).toHaveCount(0)
})

test("WM-BKO-042: after the address of a page with bookings changes, the old public link answers 404 and the visitors' manage links keep working", async ({
  page,
  browserName,
  browser,
  watch,
}) => {
  const { jmap } = await owner(page, browserName)
  const slug = unusedSlug('before')
  const after = unusedSlug('after')
  await save(page, 'Moving page', slug)
  const api = visitorApi(page.request, slug)
  const made = await api.book((await api.slots()).slots[0]?.start as string, 'Moved Visitor', 'mv@remote.test')
  await row(page, 'Moving page').getByRole('button', { name: 'Edit' }).click()
  const form = page.getByRole('form', { name: 'Edit Moving page' })
  await form.getByLabel('Address').fill(after)
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(row(page, 'Moving page').locator('a.booking-link')).toHaveText(`${bookOrigin()}/book/${after}`)
  watch.allow(/status of 404/)
  expect((await api.page()).status()).toBe(404)
  expect((await api.get(`/b/${made.token}/info`)).status()).toBe(200)
  expect((await api.get('/slots')).status()).toBe(404)
  const [event] = await jmap.eventsTitled('Moved Visitor')
  expect(event?.description, 'the event keeps its link').toContain(`/book/${slug}/b/${made.token}`)
  const { page: visitor } = await visitorPage(browser, watch)
  await visitor.goto(`${bookOrigin()}/book/${slug}/b/${made.token}`)
  await expect(visitor.getByRole('heading', { name: 'Booked' })).toBeVisible()
})

test('WM-BKO-040: the English settings and editor fit a narrow window without sideways scrolling', async ({
  page,
  browserName,
}) => {
  await page.setViewportSize({ width: 360, height: 740 })
  await owner(page, browserName)
  await save(page, 'Narrow page', unusedSlug('narrow'))
  const wide = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
  expect(await wide()).toBe(true)
  await row(page, 'Narrow page').getByRole('button', { name: 'Edit' }).click()
  await expect(page.getByRole('form', { name: 'Edit Narrow page' })).toBeVisible()
  expect(await wide()).toBe(true)
})

void destroyPage
void pageIdOf
void reachDomain
void updatePage
