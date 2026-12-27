import { expect, test } from './fixtures.ts'
import { unwrapped } from '../../webmail/suite/public-pages.ts'
import { unique } from './http.ts'

/**
 * A core server with the suppression service (the module is imported by a computed path so this Playwright program,
 * with DOM types, does not type-check the server packages). Its list answers what the operator API would.
 */
const support = '../../../../haraka/test/suppression/support.ts'

interface Entry {
  readonly target: string
  readonly reason: string
}
interface Unsubscribe {
  url(address: string): string
  entries(address: string): Promise<Entry[]>
  stop(): Promise<void>
}

let server: Unsubscribe
test.beforeAll(async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { boot } = (await import(support)) as {
    boot: (
      dir: string,
      config: Record<string, unknown>,
    ) => Promise<{
      server: { close(): Promise<void> }
      list: {
        unsubscribeUrl(tenant: null, address: string): string
        list(q: { tenant: null; search: string }): Promise<{ entries: Entry[] }>
      }
      http: string
    }>
  }
  const dir = await mkdtemp(join(tmpdir(), 'w11-unsubscribe-'))
  const booted = await boot(dir, { unsubscribe: { url: 'https://mail.sender.example/' } })
  server = {
    url: (address) => booted.list.unsubscribeUrl(null, address).replace('https://mail.sender.example', booted.http),
    entries: async (address) => (await booted.list.list({ tenant: null, search: address })).entries,
    async stop() {
      await booted.server.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
})
test.afterAll(async () => {
  await server.stop()
})

const address = (prefix: string) => `${unique(prefix)}@reader.test`

test('WM-PUB-020: the unsubscribe link asks first, with a button a thumb can hit, and a GET changes nothing @phone', async ({
  page,
  request,
}) => {
  const who = address('ask')
  const link = server.url(who)
  const res = await page.goto(link)
  expect(res?.status()).toBe(200)
  await expect(page).toHaveTitle('Unsubscribe')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Unsubscribe')
  await expect(page.locator('p')).toHaveText(`Stop sending mail to ${who}?`)
  await expect(page.locator('p strong')).toHaveText(who)
  const button = page.getByRole('button', { name: 'Unsubscribe' })
  expect((await button.boundingBox())?.height, 'a tap target').toBeGreaterThanOrEqual(44)
  const noSideways = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
  expect(noSideways).toBe(true)
  // link scanners GET and HEAD the link: nothing is stored
  expect((await request.get(link)).status()).toBe(200)
  expect((await request.head(link)).status()).toBe(200)
  expect(await server.entries(who)).toEqual([])
})

test('WM-PUB-021: the button unsubscribes and the address is on the suppression list', async ({ page }) => {
  const who = address('click')
  await page.goto(server.url(who))
  await page.getByRole('button', { name: 'Unsubscribe' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Unsubscribed')
  await expect(page.locator('p')).toHaveText(`No more mail will be sent to ${who}.`)
  expect(await server.entries(who)).toMatchObject([{ target: who, reason: 'unsubscribe' }])
})

test('WM-PUB-022: a mail provider’s RFC 8058 one-click POST unsubscribes without a browser', async ({ request }) => {
  const who = address('onclick')
  const res = await request.post(server.url(who), {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    data: 'List-Unsubscribe=One-Click',
  })
  expect(res.status()).toBe(200)
  expect(await res.text()).toContain('Unsubscribed')
  expect(await server.entries(who)).toMatchObject([{ target: who, reason: 'unsubscribe' }])
})

test('WM-PUB-023: a link that is wrong or altered is a 404 page and stores nothing', async ({ page, request }) => {
  const who = address('bad')
  const link = server.url(who)
  // a middle character: the last one of a base64 token can carry bits that decode to the same bytes
  const mid = link.length - 12
  const altered = `${link.slice(0, mid)}${link[mid] === 'A' ? 'B' : 'A'}${link.slice(mid + 1)}`
  for (const url of [link.replace(/\/unsubscribe\/.*/, '/unsubscribe/nope'), altered]) {
    const res = await page.goto(url)
    expect(res?.status()).toBe(404)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Link not valid')
    await expect(page.getByText('This unsubscribe link is not valid.')).toBeVisible()
    expect((await request.post(url, { data: 'List-Unsubscribe=One-Click' })).status()).toBe(404)
  }
  expect(await server.entries(who)).toEqual([])
})

test.describe('WM-PUB-024: language', () => {
  test('?lang=en-XA wraps every text', async ({ page }) => {
    await page.goto(`${server.url(address('xa'))}?lang=en-XA`)
    await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA')
    expect(await unwrapped(page, 'body', 'strong')).toEqual([])
  })

  test.describe('a browser in French', () => {
    test.use({ locale: 'fr-CA' })
    test('is answered in French', async ({ page }) => {
      await page.goto(server.url(address('fr')))
      await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Se désabonner')
    })
  })

  test('a browser that names no language we have gets the server’s', async ({ browser }) => {
    const context = await browser.newContext({ locale: 'de-DE' })
    const page = await context.newPage()
    await page.goto(server.url(address('de')))
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Unsubscribe')
    await context.close()
  })
})

test('WM-PUB-025: other methods get 405 with the methods allowed', async ({ request }) => {
  const link = server.url(address('methods'))
  for (const method of ['PUT', 'DELETE', 'PATCH']) {
    const res = await request.fetch(link, { method })
    expect(res.status(), method).toBe(405)
    expect(res.headers().allow).toBe('GET, HEAD, POST')
  }
})
