import { fakeTest as test, evidence, expect, knownBug } from './fixtures.ts'
import { login, reset, rows, serverState } from '../../webmail/support.ts'
import { openTab } from './suite.ts'
import type { APIRequestContext, Page } from '@playwright/test'

test.beforeEach(async ({ request }) => reset(request))

const verified = (domain: string) => [` mail.example; dmarc=pass header.from=${domain}`]

async function deliver(
  request: APIRequestContext,
  baseUrl: string,
  subject: string,
  fromEmail: string,
  authResults?: string[],
): Promise<void> {
  const html = `<p>${subject}</p><img alt="banner" src="${baseUrl}/__test/pixel.png">`
  const r = await request.post('/__test/deliver', { data: { subject, fromEmail, html, authResults } })
  expect(r.ok()).toBe(true)
}

async function open(page: Page, subject: string) {
  await rows(page).filter({ hasText: subject }).first().click()
  const body = page.frameLocator('.html-body iframe').first()
  await expect(body.getByText(subject)).toBeVisible()
  return body.locator('img')
}

const IMAGES = '/webmail/#/settings/images'

test('WM-IMG-001: the Remote images tab: Ask, Always, From people I know, the help line and the sender list', async ({
  page,
}) => {
  await login(page)
  await openTab(page, 'Remote images', '#/settings/images')
  await expect(page.getByRole('heading', { name: 'Load remote images' })).toBeVisible()
  await expect(page.getByRole('radio')).toHaveCount(3)
  for (const name of ['Ask', 'Always', 'From people I know'])
    await expect(page.getByRole('radio', { name, exact: true })).toBeVisible()
  await expect(page.getByRole('radio', { name: 'Ask', exact: true })).toBeChecked()
  await expect(
    page.getByText('People you know and the senders below count only for mail that passed sender checks.'),
  ).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Always load from' })).toBeVisible()
  await expect(page.getByText('None', { exact: true })).toBeVisible()
})

test('WM-IMG-002 and WM-IMG-016 and WM-IMR-006: a server without the webmail capability: no buttons in the bar, a sentence in Settings', async ({
  page,
  startFake,
}) => {
  const fake = await startFake({ noImageProxy: true })
  const html = `<p>No proxy here</p><img alt="banner" src="${fake.url}/__test/pixel.png">`
  const delivered = await page.request.post(`${fake.url}/__test/deliver`, {
    data: { subject: 'No proxy here', fromEmail: 'news@shop.example', html, authResults: verified('shop.example') },
  })
  expect(delivered.ok()).toBe(true)
  await page.goto(`${fake.url}/webmail/`)
  await page.getByLabel('Email address').fill('alice@example.com')
  await page.getByLabel('Password').fill('alice-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  const img = await open(page, 'No proxy here')
  const bar = page.locator('.remote-bar')
  await expect(bar).toContainText('Remote images are blocked to protect your privacy.')
  await expect(bar.getByRole('button')).toHaveCount(0)
  await expect(img).not.toHaveAttribute('src', /.+/)
  await page.goto(`${fake.url}${IMAGES}`)
  await expect(page.getByText('This server does not load remote images.')).toBeVisible()
  await expect(page.getByRole('radio')).toHaveCount(0)
})

test('WM-IMR-005: when the server will not sign the images the reader says so', async ({ page, request, baseURL }) => {
  await deliver(request, baseURL as string, 'Unsignable', 'news@shop.example', verified('shop.example'))
  await login(page)
  const img = await open(page, 'Unsignable')
  await page.route('**/jmap/api', async (route) => {
    const body = route.request().postDataJSON() as { methodCalls: [string, unknown, string][] }
    const call = body.methodCalls.find((c) => c[0] === 'ImageProxy/sign')
    if (call === undefined) return route.fallback()
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        methodResponses: [['error', { type: 'serverFail', description: 'The signing key is gone' }, call[2]]],
        sessionState: 'x',
      }),
    })
  })
  await page.locator('.remote-bar').getByRole('button', { name: 'Load images' }).click()
  await expect(page.locator('.toast.error')).toContainText('Images did not load: ')
  await expect(page.locator('.toast.error')).toContainText('The signing key is gone')
  await expect(img).not.toHaveAttribute('src', /.+/)
})

test('WM-IMG-008: a person I have written to counts as known', async ({ page, request, baseURL }) => {
  await deliver(request, baseURL as string, 'From a correspondent', 'bob@example.net', verified('example.net'))
  await login(page)
  await page.evaluate(() => {
    location.hash = '#/settings/images'
  })
  await page.getByRole('radio', { name: 'From people I know', exact: true }).check()
  await expect(page.getByRole('radio', { name: 'From people I know', exact: true })).toBeChecked()
  await page.evaluate(() => {
    location.hash = '#/'
  })
  // not yet written to: asks (bob@example.net is a stranger to this fake)
  const first = await open(page, 'From a correspondent')
  await expect(first).not.toHaveAttribute('src', /.+/)
  await expect(page.locator('.remote-bar')).toBeVisible()
  // now write to him
  await page.keyboard.press('Escape')
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.getByRole('combobox', { name: 'To' }).fill('bob@example.net')
  await compose.getByLabel('Subject').fill('Hello Bob')
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('Message sent', { timeout: 20_000 })
  expect((await serverState(request)).outbox.map((o) => o.rcpt)).toEqual([['bob@example.net']])
  // a fresh session looks the address up again
  await page.reload()
  await expect(rows(page).first()).toBeVisible()
  const second = await open(page, 'From a correspondent')
  await expect(second).toHaveAttribute('src', /^\/webmail\/image\//)
  await expect(page.locator('.remote-bar')).toHaveCount(0)
})

test('WM-IMG-011: after Remove the sender asks again', async ({ page, request, baseURL }) => {
  await deliver(request, baseURL as string, 'Shop one', 'news@shop.example', verified('shop.example'))
  await deliver(request, baseURL as string, 'Shop two', 'news@shop.example', verified('shop.example'))
  await login(page)
  await open(page, 'Shop one')
  await page.getByRole('button', { name: 'Always load from news@shop.example' }).click()
  await expect(page.locator('.remote-bar')).toHaveCount(0)
  await page.evaluate(() => {
    location.hash = '#/settings/images'
  })
  await page.getByRole('button', { name: 'Remove news@shop.example' }).click()
  await expect(page.getByText('None', { exact: true })).toBeVisible()
  await page.evaluate(() => {
    location.hash = '#/'
  })
  const img = await open(page, 'Shop two')
  await expect(img).not.toHaveAttribute('src', /.+/)
  await expect(page.locator('.remote-bar')).toBeVisible()
})

test('WM-IMG-013: a setting the server will not save says why and the radio stays where it was', async ({ page }) => {
  knownBug('BUG w2-read-05: after a refused save the radio shows the new choice, which was not saved')
  await login(page)
  await page.evaluate(() => {
    location.hash = '#/settings/images'
  })
  await expect(page.getByRole('radio', { name: 'Ask', exact: true })).toBeChecked()
  await page.route('**/jmap/api', async (route) => {
    const body = route.request().postDataJSON() as { methodCalls: [string, { accountId: string }, string][] }
    const call = body.methodCalls.find((c) => c[0] === 'WebmailSettings/set')
    if (call === undefined) return route.fallback()
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        methodResponses: [
          [
            'WebmailSettings/set',
            {
              accountId: call[1].accountId,
              oldState: '1',
              newState: '1',
              notUpdated: { singleton: { type: 'serverFail', description: 'Settings are read-only today' } },
            },
            call[2],
          ],
        ],
        sessionState: 'x',
      }),
    })
  })
  await page.getByRole('radio', { name: 'Always', exact: true }).click()
  await expect(page.locator('.toast.error')).toContainText('Settings are read-only today')
  try {
    await expect(page.getByRole('radio', { name: 'Ask', exact: true })).toBeChecked({ timeout: 2000 })
    await expect(page.getByRole('radio', { name: 'Always', exact: true })).not.toBeChecked({ timeout: 2000 })
  } catch (err) {
    await evidence(page, 'w2-read-05')
    throw err
  }
})
