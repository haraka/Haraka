import { expect, type Page, test } from '@playwright/test'
import { suiteLogin } from '../phone.ts'
import { ALICE } from './global-setup.ts'
import { bookingApi, bookOrigin, reachMailDomain } from './mail-domain.ts'

test.use({ serviceWorkers: 'block', timezoneId: 'America/Los_Angeles' })
test.describe.configure({ mode: 'serial' })
test.beforeEach(({ context }) => reachMailDomain(context))
test.afterEach(({ context }) => context.unrouteAll({ behavior: 'ignoreErrors' }))

const SHOTS = '/tmp/v4-booking'
/** The video call screens, for the hand-off. */
const VIDEO_SHOTS = '/tmp/v4-video'
const CALENDAR_SHOTS = '/tmp/w-booking-links'
const PAGE_ZONE = 'Europe/Berlin'
const slugFor = (project: string) => `alice-${project}`

const label = (iso: string, zone: string) =>
  new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(iso))

/** No sideways scrolling, and each control big enough to tap (WCAG 2.5.5). */
async function fitsAcross(page: Page, controls: readonly ReturnType<Page['locator']>[]): Promise<void> {
  const { scrollWidth, width } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    width: innerWidth,
  }))
  expect(scrollWidth).toBeLessThanOrEqual(width)
  for (const c of controls) {
    const box = await c.boundingBox()
    expect(Math.min(box?.width ?? 0, box?.height ?? 0)).toBeGreaterThanOrEqual(36)
  }
}

test('the owner makes a booking page in Settings and copies its link', async ({ page, browserName, context }, info) => {
  if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const slug = slugFor(info.project.name)
  await suiteLogin(page, browserName, ALICE, '#/settings/booking')
  await page.getByRole('button', { name: 'New booking page' }).click()
  const form = page.getByRole('form', { name: 'New booking page' })
  await form.getByLabel('Title').fill(`Intro call ${info.project.name}`)
  await form.getByLabel('Address').fill(slug)
  await form.getByLabel('Shown as').fill('Alice Example')
  await form.getByLabel('Description').fill('Half an hour to get to know each other.')
  await form.getByLabel('Time zone').selectOption(PAGE_ZONE)
  await form.getByLabel('Location').fill('https://meet.example/alice')
  await form.getByRole('checkbox', { name: 'Saturday' }).check()
  await form.getByLabel('Saturday from').fill('10:00')
  await form.getByLabel('Saturday until').fill('12:00')
  await page.screenshot({ path: `${SHOTS}/owner-${info.project.name}-editor.png`, fullPage: true })
  await form.getByRole('checkbox', { name: 'Email me about bookings' }).uncheck()
  await form.getByRole('button', { name: 'Save' }).click()
  const row = page.getByRole('listitem', { name: `Intro call ${info.project.name}` })
  await expect(row).toBeVisible()
  // the link is on the owner's mail domain; opening it, or the copy of it, reaches the page
  const link = `${bookOrigin()}/book/${slug}`
  await expect(row.locator('.booking-link')).toHaveText(link)
  await expect(row.locator('.booking-link')).toHaveAttribute('href', link)
  await row.getByRole('button', { name: 'Copy link' }).click()
  if (browserName === 'chromium') expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link)
  await page.screenshot({ path: `${SHOTS}/owner-${info.project.name}-list.png` })
  expect((await bookingApi(page).get(`/book/${slug}`)).status()).toBe(200)
  expect((await page.request.get(`/book/${slug}`)).status(), 'a host under no mail domain has no pages').toBe(404)
  // editing keeps the page where it is: the editor shows its domain's address and saves without it
  await row.getByRole('button', { name: 'Edit' }).click()
  const edit = page.getByRole('form', { name: `Edit Intro call ${info.project.name}` })
  await expect(edit.locator('.booking-slug .muted')).toHaveText(`${bookOrigin()}/book/`)
  await edit.getByLabel('Description').fill('Edited.')
  await edit.getByRole('button', { name: 'Save' }).click()
  await expect(
    page.getByRole('listitem', { name: `Intro call ${info.project.name}` }).locator('.booking-link'),
  ).toHaveText(link)
  const visit = await page.context().newPage()
  expect((await visit.goto(link))?.status()).toBe(200)
  await visit.close()
})

test('a visitor in another time zone books, moves and cancels', async ({ page }, info) => {
  const slug = slugFor(info.project.name)
  const from = new Date().toISOString()
  const to = new Date(Date.now() + 7 * 86_400_000).toISOString()
  const api = (await (await bookingApi(page).get(`/book/${slug}/slots?from=${from}&to=${to}`)).json()) as {
    slots: { start: string }[]
  }
  const [first, second] = api.slots
  expect(first).toBeDefined()
  await page.goto(`${bookOrigin()}/book/${slug}`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(`Intro call ${info.project.name}`)
  await expect(page.getByLabel('Time zone').locator('option:checked')).toHaveText('America/Los Angeles')
  // the owner by the name the page gives, never by address
  await expect(page.locator('.book-owner')).toHaveText('Alice Example')
  await expect(page.locator('body')).not.toContainText('@suite.test')
  // a strip of days, the first free one chosen
  await expect(page.getByRole('button', { pressed: true })).toHaveAccessibleName(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      weekday: 'long',
      day: 'numeric',
      month: 'long',
    }).format(new Date(first?.start as string)),
  )
  const slot = page.getByRole('button', { name: label(first?.start as string, 'America/Los_Angeles') })
  await expect(slot).toBeVisible()
  await fitsAcross(page, [slot])
  await page.screenshot({ path: `${SHOTS}/visitor-${info.project.name}-slots.png`, fullPage: true })

  // the same slot in Tokyo
  await page.getByLabel('Time zone').selectOption('Asia/Tokyo')
  await expect(page.getByRole('button', { name: label(first?.start as string, 'Asia/Tokyo') })).toBeVisible()
  await page.getByLabel('Time zone').selectOption('America/Los_Angeles')

  await page.getByRole('button', { name: label(first?.start as string, 'America/Los_Angeles') }).click()
  await expect(page.getByRole('heading', { level: 2 })).toHaveText(label(first?.start as string, 'America/Los_Angeles'))
  await page.getByRole('textbox', { name: 'Name' }).fill('Vera Visitor')
  await page.getByRole('textbox', { name: 'Email' }).fill(`vera.${info.project.name}@remote.test`)
  await page.getByRole('textbox', { name: 'Note' }).fill('Looking forward to it.')
  await page.screenshot({ path: `${SHOTS}/visitor-${info.project.name}-form.png`, fullPage: true })
  await page.getByRole('button', { name: 'Book' }).click()
  await expect(page.getByRole('heading', { name: 'Booked' })).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`/book/${slug}/b/[A-Za-z0-9_-]{44}$`))
  await expect(page.getByRole('link', { name: 'Add to calendar' })).toHaveAttribute('href', /event\.ics$/)
  await fitsAcross(page, [page.getByRole('button', { name: 'Reschedule' })])
  await page.screenshot({ path: `${SHOTS}/visitor-${info.project.name}-booked.png`, fullPage: true })

  // the slot is gone for the next visitor
  const again = (await (await bookingApi(page).get(`/book/${slug}/slots?from=${from}&to=${to}`)).json()) as typeof api
  expect(again.slots.map((s) => s.start)).not.toContain(first?.start)

  await page.getByRole('button', { name: 'Reschedule' }).click()
  await page.getByRole('button', { name: label(second?.start as string, 'America/Los_Angeles') }).click()
  await expect(page.locator('.book-when')).toHaveText(
    `${label(second?.start as string, 'America/Los_Angeles')} · moved`,
  )

  page.once('dialog', (d) => void d.accept())
  await page.getByRole('button', { name: 'Cancel booking' }).click()
  await expect(page.getByRole('heading', { name: 'Cancelled' })).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/visitor-${info.project.name}-cancelled.png` })
})

test('the owner sees a booking among the upcoming ones', async ({ page, browserName }, info) => {
  const slug = slugFor(info.project.name)
  const from = new Date().toISOString()
  const to = new Date(Date.now() + 7 * 86_400_000).toISOString()
  const api = (await (await bookingApi(page).get(`/book/${slug}/slots?from=${from}&to=${to}`)).json()) as {
    slots: { start: string }[]
  }
  const booked = await bookingApi(page).post(`/book/${slug}/book`, {
    data: {
      start: api.slots[0]?.start,
      name: `Otto ${info.project.name}`,
      email: `otto.${info.project.name}@remote.test`,
      note: 'See you',
    },
  })
  expect(booked.status()).toBe(201)
  await suiteLogin(page, browserName, ALICE, '#/settings/booking')
  await expect(page.locator('.booking-item').filter({ hasText: `Otto ${info.project.name}` })).toContainText('See you')
  await page.screenshot({ path: `${SHOTS}/owner-${info.project.name}-bookings.png`, fullPage: true })
})

test('a page with a video call: the visitor sees it, and the confirmation offers the call', async ({
  page,
  browserName,
}, info) => {
  const slug = `alice-video-${info.project.name}`
  await suiteLogin(page, browserName, ALICE, '#/settings/booking')
  await page.getByRole('button', { name: 'New booking page' }).click()
  const form = page.getByRole('form', { name: 'New booking page' })
  await form.getByLabel('Title').fill(`Video call ${info.project.name}`)
  await form.getByLabel('Address').fill(slug)
  await form.getByLabel('Shown as').fill('Alice Example')
  await form.getByLabel('Time zone').selectOption('Europe/Berlin')
  await form.getByRole('checkbox', { name: 'Video call' }).check()
  await page.screenshot({ path: `${VIDEO_SHOTS}/owner-${info.project.name}-video-editor.png`, fullPage: true })
  await form.getByRole('checkbox', { name: 'Email me about bookings' }).uncheck()
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('listitem', { name: `Video call ${info.project.name}` })).toBeVisible()
  await page.screenshot({ path: `${VIDEO_SHOTS}/owner-${info.project.name}-video-list.png` })

  // the page's facts say there is a call
  const visitor = await bookingApi(page).get(`/book/${slug}`)
  expect(visitor.status()).toBe(200)
  const from = new Date().toISOString()
  const to = new Date(Date.now() + 7 * 86_400_000).toISOString()
  const api = (await (await bookingApi(page).get(`/book/${slug}/slots?from=${from}&to=${to}`)).json()) as {
    page: { video: boolean }
    slots: { start: string }[]
  }
  expect(api.page.video).toBe(true)

  // the visitor books: the confirmation offers the call's guest link
  const booked = await bookingApi(page).post(`/book/${slug}/book`, {
    data: { start: api.slots[0]?.start, name: 'Vera Visitor', email: `vera.${info.project.name}@remote.test` },
  })
  expect(booked.status()).toBe(201)
  const booking = (await booked.json()) as { url: string; videoUrl: string | null }
  expect(booking.videoUrl).toMatch(new RegExp(`/book/${slug}/j/[A-Za-z0-9_-]{44}$`))
  const token = booking.url.slice(booking.url.lastIndexOf('/') + 1)
  await page.goto(`${bookOrigin()}/book/${slug}/b/${token}`)
  const join = page.getByRole('link', { name: 'Join video call' })
  await expect(join).toHaveAttribute('href', booking.videoUrl as string)
  await expect(page.locator('.book-facts')).toContainText('Video call')
  await page.screenshot({ path: `${VIDEO_SHOTS}/visitor-${info.project.name}-video-confirmation.png`, fullPage: true })

  // the owner's upcoming bookings link to the host side of the call (the session is still signed in)
  await page.goto('/webmail/#/settings/booking')
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  const row = page.locator('.booking-item').filter({ hasText: `Vera Visitor` })
  await expect(row.getByRole('link', { name: 'Join video call' })).toHaveAttribute(
    'href',
    new RegExp(`/book/${slug}/h/[A-Za-z0-9_-]{44}$`),
  )
  await page.screenshot({ path: `${VIDEO_SHOTS}/owner-${info.project.name}-video-bookings.png`, fullPage: true })

  // the calendar offers the same host link, in the event's popover and in its editor, also on a phone
  await page.goto(`/webmail/#/calendar/agenda/${new Date().toISOString().slice(0, 10)}`)
  await expect(page.locator('.calendar[data-status=ready]')).toBeVisible()
  await page.locator('.agenda-event', { hasText: `Video call ${info.project.name} (Vera Visitor)` }).click()
  const popover = page.locator('.event-popover')
  const hostLink = popover.getByRole('link', { name: 'Join video call' })
  await expect(hostLink).toHaveAttribute('href', new RegExp(`/book/${slug}/h/${token}$`))
  await expect(hostLink).toHaveAttribute('target', '_blank')
  await expect(hostLink).toHaveAttribute('rel', /noopener/)
  await expect(hostLink).toBeInViewport({ ratio: 1 })
  if (info.project.name !== 'chromium') {
    await fitsAcross(page, [hostLink])
    expect((await hostLink.boundingBox())?.height).toBeGreaterThanOrEqual(44)
  }
  await page.screenshot({ path: `${CALENDAR_SHOTS}/calendar-popover-${info.project.name}.png` })
  await popover.getByRole('button', { name: 'Edit' }).click()
  const editor = page.getByRole('dialog', { name: 'Edit event' })
  await expect(editor.getByRole('link', { name: 'Join video call' })).toHaveAttribute(
    'href',
    new RegExp(`/book/${slug}/h/${token}$`),
  )
  await page.screenshot({ path: `${CALENDAR_SHOTS}/calendar-editor-${info.project.name}.png` })
  await editor.getByRole('button', { name: 'Cancel' }).click()
  await bookingApi(page).post(`/book/${slug}/b/${token}/cancel`, { data: {} })
})

test('the editor offers no video call while the server has no provider', async ({ page, browserName }, info) => {
  // WebKit's sign-in carries the session through page.route, which would shadow this answer
  test.skip(browserName !== 'chromium', 'the session is answered through page.route')
  // the session is the only thing the editor asks: answer it as a server without a provider would
  await page.route(/\/(?:\.well-known\/jmap|jmap\/session)$/, async (route) => {
    const res = await route.fetch()
    const session = (await res.json()) as { capabilities: Record<string, Record<string, unknown>> }
    const booking = session.capabilities['https://harakamail.com/jmap/booking']
    if (booking) booking.videoProvider = null
    await route.fulfill({ response: res, json: session })
  })
  await suiteLogin(page, browserName, ALICE, '#/settings/booking')
  await page.getByRole('button', { name: 'New booking page' }).click()
  const form = page.getByRole('form', { name: 'New booking page' })
  await expect(form.getByLabel('Title')).toBeVisible()
  await expect(form.getByRole('checkbox', { name: 'Video call' })).toHaveCount(0)
  await page.screenshot({ path: `${VIDEO_SHOTS}/owner-${info.project.name}-no-video-editor.png`, fullPage: true })
})

test('an unknown page is a plain 404', async ({ page }) => {
  const res = await page.goto(`${bookOrigin()}/book/no-such-page`)
  expect(res?.status()).toBe(404)
  await expect(page.locator('body')).toHaveText('This booking page does not exist.')
})
