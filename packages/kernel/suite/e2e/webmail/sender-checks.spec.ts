import { type APIRequestContext, expect, type Page, type TestInfo, test } from '@playwright/test'
import { assertWcagContrast, login, reset, rows } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

const HOP = (proto: string) =>
  ` from mta.shop.example (mta.shop.example [192.0.2.7])\r\n\tby mail.example (Haraka) with ${proto} id 6F1B;\r\n\tThu, 31 Dec 2026 09:00:00 +0000`
const PASSING =
  ' mail.example;\r\n\tdkim=pass header.d=shop.example header.s=s1;\r\n\tspf=pass smtp.mailfrom=bounce@shop.example;\r\n\tdmarc=pass header.from=shop.example'
const FAILING =
  ' mail.example;\r\n\tspf=fail smtp.mailfrom=shop.example;\r\n\tdkim=none;\r\n\tdmarc=fail header.from=shop.example'
const CLAIM =
  'dkim=pass header.d=shop.example; spf=pass smtp.mailfrom=shop.example; dmarc=pass header.from=shop.example'

const PASS = 'Checks pass'
const FAIL = 'Checks fail'
const NONE = 'No results'
const FORGED = 'Checks forged'
const PARTIAL = 'Checks partial'

async function seed(request: APIRequestContext): Promise<void> {
  const deliver = (subject: string, authResults: string[] | undefined, received: string[] | undefined) =>
    request.post('/__test/deliver', { data: { subject, fromEmail: 'news@shop.example', authResults, received } })
  for (const r of [
    await deliver(PASS, [PASSING], [HOP('ESMTPS')]),
    await deliver(FAIL, [FAILING], [HOP('ESMTP')]),
    await deliver(NONE, undefined, undefined),
    // a sender's own field, claiming another server, and a Received field that names a host that is not ours
    await deliver(
      FORGED,
      [` evil.example; ${CLAIM}`, ` mail.example; ${CLAIM}`],
      [HOP('ESMTPS').replace('mail.example', 'evil.example')],
    ),
    await deliver(PARTIAL, [' mail.example; spf=pass smtp.mailfrom=bounce@esp.example'], [HOP('ESMTPS')]),
  ])
    expect(r.ok()).toBe(true)
}

const isPhone = (info: TestInfo) => info.project.name !== 'chromium'

/** Clicks with a mouse, taps on a phone. */
const press = (info: TestInfo, target: ReturnType<Page['locator']>) => (isPhone(info) ? target.tap() : target.click())

async function open(page: Page, subject: string) {
  await rows(page).filter({ hasText: subject }).first().click()
  const message = page.locator('.message.expanded').first()
  await expect(message).toBeVisible()
  return { message, badge: message.getByRole('button', { name: /^Sender checks/ }) }
}

const popover = (page: Page) => page.getByRole('dialog', { name: /./ }).filter({ has: page.locator('.sec-rows') })
const row = (page: Page, name: string) => popover(page).locator('.sec-rows > div').filter({ hasText: name })

test.beforeEach(async ({ request, page }) => {
  await seed(request)
  await login(page)
})

test('passing checks: verified, with what each method checked and the connection', async ({ page }, info) => {
  const { badge } = await open(page, PASS)
  await expect(badge).toHaveAccessibleName('Sender checks: Sender domain verified')
  await press(info, badge)
  const pop = popover(page)
  await expect(pop).toBeVisible()
  await expect(pop.getByRole('heading')).toHaveText('Sender domain verified')
  await expect(row(page, 'SPF')).toContainText('Pass for shop.example')
  await expect(row(page, 'DKIM')).toContainText('Pass for shop.example')
  await expect(row(page, 'DMARC')).toContainText('Pass for shop.example')
  await expect(row(page, 'Connection')).toContainText('Delivered over an encrypted connection between servers')
  await expect(pop).toContainText('Checked by your server when the message arrived.')
  await expect(pop).toContainText('They do not mean the message is safe or trustworthy.')
  await expect(pop).not.toContainText(/end-to-end/i)
  await expect(pop).not.toContainText(/\bencrypted\b.*\b(message|mail)\b.*\bcontent/i)
})

test('failing checks: failed, and a connection without TLS is said so', async ({ page }, info) => {
  const { badge } = await open(page, FAIL)
  await expect(badge).toHaveAccessibleName('Sender checks: Sender domain check failed')
  await press(info, badge)
  await expect(popover(page).getByRole('heading')).toHaveText('Sender domain check failed')
  await expect(row(page, 'SPF')).toContainText('Fail for shop.example')
  await expect(row(page, 'DKIM')).toHaveText(/None found/)
  await expect(row(page, 'DMARC')).toContainText('Fail for shop.example')
  await expect(row(page, 'Connection')).toContainText('was not encrypted')
})

test('no results: no result recorded, never a failure', async ({ page }, info) => {
  const { badge } = await open(page, NONE)
  await expect(badge).toHaveAccessibleName('Sender checks: No result recorded')
  await press(info, badge)
  const pop = popover(page)
  await expect(pop.getByRole('heading')).toHaveText('No result recorded')
  for (const name of ['SPF', 'DKIM', 'DMARC', 'Connection'])
    await expect(row(page, name)).toHaveText(/No result recorded/)
  await expect(pop).not.toContainText(/fail/i)
})

test('a sender-written field and a Received field of another host are not believed', async ({ page }, info) => {
  const { badge } = await open(page, FORGED)
  await expect(badge).toHaveAccessibleName('Sender checks: No result recorded')
  await press(info, badge)
  for (const name of ['SPF', 'DKIM', 'DMARC', 'Connection'])
    await expect(row(page, name)).toHaveText(/No result recorded/)
})

test('a pass for another domain is partial', async ({ page }, info) => {
  const { badge } = await open(page, PARTIAL)
  await expect(badge).toHaveAccessibleName('Sender checks: Sender domain partly verified')
  await press(info, badge)
  await expect(row(page, 'SPF')).toContainText('Pass for esp.example')
})

test('the four states differ in shape, not only in colour', async ({ page }) => {
  const shapes: string[] = []
  for (const subject of [PASS, PARTIAL, FAIL, NONE]) {
    const { badge } = await open(page, subject)
    shapes.push((await badge.locator('path').last().getAttribute('d')) ?? '')
    await page.evaluate(() => {
      location.hash = '#/'
    })
    await expect(rows(page).first()).toBeVisible()
  }
  expect(new Set(shapes).size).toBe(4)
})

test('keyboard only: Enter opens, focus moves in, Escape closes and gives the focus back', async ({ page }, info) => {
  test.skip(isPhone(info), 'a phone has no keyboard')
  const { badge } = await open(page, PASS)
  await badge.focus()
  await page.keyboard.press('Enter')
  const pop = popover(page)
  await expect(pop).toBeVisible()
  await expect(pop).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(pop).toBeHidden()
  await expect(badge).toBeFocused()
  await page.keyboard.press('Space')
  await expect(pop).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(pop.getByRole('button', { name: 'Details' })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(pop.getByRole('button', { name: 'Close' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(pop).toBeHidden()
  await expect(badge).toBeFocused()
})

test('Details opens the message source; a click or tap outside closes the popover', async ({ page }, info) => {
  const { badge } = await open(page, PASS)
  await press(info, badge)
  await press(info, popover(page).getByRole('button', { name: 'Details' }))
  await expect(popover(page)).toBeHidden()
  const source = page.getByRole('dialog', { name: 'Message source' })
  await expect(source.locator('.source-view')).toContainText(PASS)
  await source.getByRole('button', { name: 'Close' }).click()

  await press(info, badge)
  await expect(popover(page)).toBeVisible()
  await press(info, page.locator('.thread-subject'))
  await expect(popover(page)).toBeHidden()
})

test('the popover stays on the screen and the badge is a 44px target on a phone', async ({ page }, info) => {
  const { message, badge } = await open(page, PASS)
  const box = (await badge.boundingBox()) as { width: number; height: number }
  if (isPhone(info)) {
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44)
    await expect(message.locator('.message-head').getByRole('button', { name: /Sender checks/ })).toHaveCount(0)
  }
  await press(info, badge)
  const pop = (await popover(page).boundingBox()) as { x: number; y: number; width: number; height: number }
  const { width, height } = page.viewportSize() as { width: number; height: number }
  expect(pop.x).toBeGreaterThanOrEqual(0)
  expect(pop.y).toBeGreaterThanOrEqual(0)
  expect(pop.x + pop.width).toBeLessThanOrEqual(width)
  expect(pop.y + pop.height).toBeLessThanOrEqual(height)
  await fitsNarrow(page)
})

async function fitsNarrow(page: Page): Promise<void> {
  const { scroll, width } = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    width: innerWidth,
  }))
  expect(scroll).toBeLessThanOrEqual(width)
}

for (const scheme of ['light', 'dark'] as const)
  test(`contrast and screenshots, ${scheme}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme })
    for (const [subject, name] of [
      [PASS, 'pass'],
      [FAIL, 'fail'],
      [NONE, 'unknown'],
      [PARTIAL, 'partial'],
    ] as const) {
      const { badge } = await open(page, subject)
      await press(info, badge)
      await expect(popover(page)).toBeVisible()
      await assertWcagContrast(page, `sender checks ${name}, ${scheme}`)
      const dir = process.env.SEC_SHOTS
      const file = `${info.project.name}-${scheme}-${name}.png`
      await page.screenshot({ path: dir ? `${dir}/${file}` : info.outputPath(file) })
      await page.keyboard.press('Escape')
      await expect(popover(page)).toBeHidden()
      await page.evaluate(() => {
        location.hash = '#/'
      })
      await expect(rows(page).first()).toBeVisible()
    }
  })

test('French: the words and the spacing', async ({ page }, info) => {
  await page.goto('/webmail/?lang=fr-CA')
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await rows(page).filter({ hasText: PASS }).first().click()
  const badge = page
    .locator('.message.expanded')
    .first()
    .getByRole('button', { name: /^Vérifications de l’expéditeur/ })
  await expect(badge).toHaveAccessibleName('Vérifications de l’expéditeur\u00a0: Domaine de l’expéditeur vérifié')
  await press(info, badge)
  await expect(popover(page).getByRole('heading')).toHaveText('Domaine de l’expéditeur vérifié')
  await expect(row(page, 'DMARC')).toContainText('Réussite pour shop.example')
  await expect(popover(page)).toContainText('Vérifié par votre serveur à l’arrivée du message.')
})
