import { request } from '@playwright/test'
import { startServerWithoutVideo } from './bare-server.ts'
import { expect, Jmap, makePage, newUser, reachDomain, test, unusedSlug, visitorApi } from './support.ts'

test.use({ serviceWorkers: 'block' })

const startSuiteServer = '../../../test/webmail/support/suite-server.ts'

test('WM-BKV-021: more bookings than the per-address-of-client limit answer "Too many requests" with Retry-After', async ({
  browser,
  watch,
}) => {
  test.setTimeout(120_000)
  const { startSuiteServer: start } = (await import(startSuiteServer)) as {
    startSuiteServer(files: Record<string, string>): Promise<{ base: string; stop(): Promise<void> }>
  }
  const server = await start({ 'jmap.ini': '[booking]\nper_ip=3\n' })
  try {
    const user = await newUser('bkvrate', server.base)
    const slug = unusedSlug('rate')
    await makePage(new Jmap(user, server.base), { slug, title: 'Rate page' })
    const req = await request.newContext({ baseURL: server.base })
    const host = `suite.test:${new URL(server.base).port}`
    const api = visitorApi(req, slug, host)
    const slots = (await api.slots()).slots
    for (const [i, s] of slots.slice(0, 3).entries()) await api.book(s.start, `Rate ${i}`, `rate${i}@remote.test`)
    const refused = await api.post('/book', { start: slots[3]?.start, name: 'Rate 3', email: 'rate3@remote.test' })
    expect(refused.status()).toBe(429)
    expect(refused.headers()['retry-after']).toBe('600')
    expect(((await refused.json()) as { error: string }).error).toBe('rate-limited')
    // a cancel counts too, and the visitor app says it in words
    const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'Europe/London', locale: 'en-US' })
    const origin = await reachDomain(context, 'suite.test', server.base)
    const page = await context.newPage()
    watch.attach(page)
    watch.allow(/status of 429/)
    await page.goto(`${origin}/book/${slug}`)
    await page.locator('.book-times button').first().click()
    await page.getByRole('textbox', { name: 'Name' }).fill('Vera')
    await page.getByRole('textbox', { name: 'Email' }).fill('vera@remote.test')
    await page.getByRole('button', { name: 'Book' }).click()
    await expect(page.getByRole('alert')).toHaveText('Too many requests. Try again later.')
    await context.close()
    await req.dispose()
  } finally {
    await server.stop()
  }
})

test('WM-BKV-046: a page with video on books without a call when the server has no video provider', async ({
  browser,
  watch,
}) => {
  test.setTimeout(120_000)
  const server = await startServerWithoutVideo()
  try {
    const user = await newUser('bkvnovideo', server.base)
    const jmap = new Jmap(user, server.base)
    const slug = unusedSlug('novideo')
    await makePage(jmap, { slug, title: 'Video page', video: true })
    const context = await browser.newContext({ serviceWorkers: 'block', timezoneId: 'Europe/London', locale: 'en-US' })
    const origin = await reachDomain(context, 'suite.test', server.base)
    const page = await context.newPage()
    watch.attach(page)
    await page.goto(`${origin}/book/${slug}`)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Video page')
    await expect(page.locator('.book-facts')).not.toContainText('Video call')
    await page.locator('.book-times button').first().click()
    await page.getByRole('textbox', { name: 'Name' }).fill('Nova Visitor')
    await page.getByRole('textbox', { name: 'Email' }).fill('nova@remote.test')
    await page.getByRole('button', { name: 'Book' }).click()
    await expect(page.getByRole('heading', { name: 'Booked' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Join video call' })).toHaveCount(0)
    await expect(page.getByRole('link', { name: 'Add to calendar' })).toHaveClass(/primary/)
    const [event] = await jmap.eventsTitled('Nova Visitor')
    expect(event).toBeDefined()
    expect(JSON.stringify(event?.virtualLocations ?? {})).not.toContain('http')
    expect(event?.description).not.toContain('Video call')
    await context.close()
  } finally {
    await server.stop()
  }
})
