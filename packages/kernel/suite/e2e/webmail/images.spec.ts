import { type APIRequestContext, expect, type Page, type TestInfo, test } from '@playwright/test'
import { login, reset, rows } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

const PIXEL = '/__test/pixel.png'
const verified = (domain: string) => [` mail.example; dmarc=pass header.from=${domain}`]

async function deliver(
  request: APIRequestContext,
  subject: string,
  fromEmail: string,
  authResults?: string[],
): Promise<void> {
  const html = `<p>${subject}</p><img alt="banner" src="${process.env.WEBMAIL_E2E_URL}${PIXEL}">`
  const r = await request.post('/__test/deliver', { data: { subject, fromEmail, html, authResults } })
  expect(r.ok()).toBe(true)
}

/** Every request the browser itself makes for the remote image; the proxy's fetch is the server's. */
function directFetches(page: Page): string[] {
  const seen: string[] = []
  page.on('request', (r) => {
    if (r.url().includes(PIXEL)) seen.push(r.url())
  })
  return seen
}

async function open(page: Page, subject: string) {
  await rows(page).filter({ hasText: subject }).first().click()
  const body = page.frameLocator('.html-body iframe').first()
  await expect(body.getByText(subject)).toBeVisible()
  return body.locator('img')
}

async function loaded(img: ReturnType<Page['locator']>): Promise<void> {
  await expect(img).toHaveAttribute('src', /^\/webmail\/image\/[\w-]+\/[\w-]+$/)
  await expect.poll(() => img.evaluate((i) => (i as HTMLImageElement).naturalWidth)).toBe(120)
}

async function choose(page: Page, label: string): Promise<void> {
  await page.evaluate(() => {
    location.hash = '#/settings/images'
  })
  const radio = page.getByRole('radio', { name: label, exact: true })
  await radio.check()
  await expect(radio).toBeChecked()
  await page.evaluate(() => {
    location.hash = '#/'
  })
  await expect(rows(page).first()).toBeVisible()
}

/** `IMAGE_SHOTS=<dir>` keeps the screenshots there; otherwise they go with the run's artifacts. */
async function shot(page: Page, info: TestInfo, name: string): Promise<void> {
  const file = `${info.project.name}-${name}.png`
  const dir = process.env.IMAGE_SHOTS
  await page.screenshot({ path: dir ? `${dir}/${file}` : info.outputPath(file) })
}

async function fitsWidth(page: Page): Promise<void> {
  const { scroll, width } = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    width: innerWidth,
  }))
  expect(scroll).toBeLessThanOrEqual(width)
}

test('Ask: remote images wait for the reader, then come through the proxy', async ({ page, request }, info) => {
  const direct = directFetches(page)
  await deliver(request, 'Ask about images', 'news@shop.example', verified('shop.example'))
  await login(page)
  const img = await open(page, 'Ask about images')
  const bar = page.locator('.remote-bar')
  await expect(bar).toContainText('Remote images are blocked')
  await expect(bar.getByRole('button', { name: 'Always load from news@shop.example' })).toBeVisible()
  await expect(img).not.toHaveAttribute('src', /.+/)
  await fitsWidth(page)
  await shot(page, info, 'message-ask')
  const before = (await (await request.get('/__test/pixel-fetches')).json()).count as number
  await bar.getByRole('button', { name: 'Load images' }).click()
  await loaded(img)
  await expect(bar).toHaveCount(0)
  expect(((await (await request.get('/__test/pixel-fetches')).json()).count as number) - before).toBe(1)
  expect(direct).toEqual([])
})

test('Always: every message loads its images through the proxy, forged or not', async ({ page, request }, info) => {
  const direct = directFetches(page)
  await deliver(request, 'Always images', 'someone@else.example')
  await login(page)
  await choose(page, 'Always')
  const img = await open(page, 'Always images')
  await loaded(img)
  await expect(page.locator('.remote-bar')).toHaveCount(0)
  await shot(page, info, 'message-always')
  expect(direct).toEqual([])
})

test('From people I know: a verified contact loads; a stranger and a forged contact ask', async ({
  page,
  request,
}, info) => {
  await deliver(request, 'From a stranger', 'stranger@else.example', verified('else.example'))
  await deliver(request, 'From a forged Zoe', 'zoe@cards.example')
  await deliver(request, 'From Zoe', 'zoe@cards.example', verified('cards.example'))
  await login(page)
  await choose(page, 'From people I know')
  await page.evaluate(() => {
    location.hash = '#/settings/images'
  })
  await expect(page.getByText('only for mail that passed sender checks')).toBeVisible()
  await fitsWidth(page)
  await shot(page, info, 'settings')
  await page.evaluate(() => {
    location.hash = '#/'
  })
  await loaded(await open(page, 'From Zoe'))
  await page.goBack()
  await expect(await open(page, 'From a forged Zoe')).not.toHaveAttribute('src', /.+/)
  await expect(page.locator('.remote-bar')).toBeVisible()
  await page.goBack()
  await expect(await open(page, 'From a stranger')).not.toHaveAttribute('src', /.+/)
  await expect(page.locator('.remote-bar')).toBeVisible()
})

test('Always load from a sender: the list keeps the address for verified mail, Settings removes it', async ({
  page,
  request,
}, info) => {
  await deliver(request, 'Shop news one', 'news@shop.example', verified('shop.example'))
  await deliver(request, 'Shop news forged', 'news@shop.example')
  await deliver(request, 'Shop news two', 'news@shop.example', verified('shop.example'))
  await login(page)
  const first = await open(page, 'Shop news one')
  await page.getByRole('button', { name: 'Always load from news@shop.example' }).click()
  await loaded(first)
  await page.goBack()
  await loaded(await open(page, 'Shop news two'))
  await page.goBack()
  await expect(await open(page, 'Shop news forged')).not.toHaveAttribute('src', /.+/)
  await page.evaluate(() => {
    location.hash = '#/settings/images'
  })
  const entry = page.getByRole('listitem').filter({ hasText: 'news@shop.example' })
  await expect(entry).toBeVisible()
  await shot(page, info, 'settings-allow-list')
  await entry.getByRole('button', { name: 'Remove news@shop.example' }).click()
  await expect(entry).toHaveCount(0)
  await expect(page.getByText('None', { exact: true })).toBeVisible()
})
