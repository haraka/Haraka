import { expect, OPERATOR, signIn, TENANT_ADMIN, test } from './fixtures.ts'
import { ADDRESS, CLEAN, V6, ZEN, ZEN_REMOVAL, banner, card, listings, options, row, utc } from './support/blocklist.ts'

test.use({ auditOptions: { ...options, label: 'listed' } })

test.beforeAll(async ({ suite, operator }) => {
  await listings(suite)
  const res = await operator.raw('POST', '/onboard/blocklists/check')
  expect(res.status).toBe(200)
})
test.beforeEach(async ({ page }) => signIn(page, OPERATOR.username, OPERATOR.password))

test('AD-BLK-003 / AD-BLK-004: a listed address and one the list would not answer, the clean ones, the skipped private address', async ({
  page,
}) => {
  await page.goto('/admin/#/domains')
  const table = card(page).getByRole('table', { name: 'Blocklist listings' })
  await expect(table.getByRole('columnheader')).toHaveText(['Address', 'List', 'Status', 'Answer', 'Actions'])
  const listed = row(page, ADDRESS, ZEN)
  await expect(listed.getByText('Listed', { exact: true })).toBeVisible()
  await expect(listed).toContainText('127.0.0.2 (SBL: a spam source or spam operation)')
  await expect(listed).toContainText(/since \d{4}-\d\d-\d\d \d\d:\d\d UTC/)
  const unknown = row(page, CLEAN, ZEN)
  await expect(unknown.getByText('Could not check', { exact: true })).toBeVisible()
  await expect(unknown).toContainText('Latest check: ')
  await expect(unknown).not.toContainText('Ask for removal')
  // addresses with no listing and no trouble are one line each
  await expect(card(page).locator(`li[data-address="${V6}"]`)).toContainText(/not listed on \d+ lists?/)
  await expect(card(page)).toContainText(`${ADDRESS}`)
  await expect(card(page)).toContainText('Not checked: 10.0.0.1 (not a public address).')
  await expect(card(page).locator('[data-note=spamhaus]')).toContainText('[dnsbl] dqs_key')
  // the addresses of one family are checked on that family's lists only
  await expect(card(page).locator(`tr[data-address="${V6}"]`)).toHaveCount(0)
})

test('AD-BLK-008: the banner on every page: head, address on list, answer, removal link, the count on Domains', async ({
  page,
}) => {
  for (const where of ['/admin/#/dashboard', '/admin/#/accounts', '/admin/#/queue']) {
    await page.goto(where)
    await expect(banner(page)).toHaveClass(/dns-banner-error/)
    await expect(banner(page)).toContainText(
      'A sending address of this server is on a DNS blocklist: receivers that use it reject the mail, or file it as spam.',
    )
    await expect(banner(page).locator('li')).toHaveCount(1)
    await expect(banner(page)).toContainText(`${ADDRESS} on ${ZEN}`)
    await expect(banner(page)).toContainText('127.0.0.2 (SBL: a spam source or spam operation)')
  }
  await expect(page.getByRole('img', { name: /1 listing of a sending address on a DNS blocklist/ })).toBeVisible()
  await banner(page).getByRole('link', { name: 'See the blocklists' }).click()
  await expect(page).toHaveURL(/#\/domains$/)
  await expect(card(page)).toBeVisible()
})

test('AD-BLK-005: Ask for removal opens the list’s own page in a new tab, with no opener', async ({
  page,
  context,
}) => {
  await context.route(`${ZEN_REMOVAL}**`, (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<title>removal</title>' }),
  )
  await page.goto('/admin/#/domains')
  for (const link of [
    banner(page).getByRole('link', { name: 'Ask for removal' }),
    row(page, ADDRESS, ZEN).getByRole('link', { name: 'Ask for removal' }),
  ]) {
    await expect(link).toHaveAttribute('href', ZEN_REMOVAL)
    await expect(link).toHaveAttribute('target', '_blank')
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  }
  const opened = context.waitForEvent('page')
  await row(page, ADDRESS, ZEN).getByRole('link', { name: 'Ask for removal' }).click()
  const tab = await opened
  await tab.waitForLoadState()
  expect(tab.url()).toBe(ZEN_REMOVAL)
  expect(await tab.evaluate(() => window.opener)).toBeNull()
  await tab.close()
})

for (const days of [1, 7, 30]) {
  test(`AD-BLK-006: muting a listing for ${days} day(s) hides the banner and the count; Unmute brings them back`, async ({
    page,
  }) => {
    await page.goto('/admin/#/domains')
    const listed = row(page, ADDRESS, ZEN)
    const at = Date.now() + days * 86_400_000
    await card(page)
      .getByRole('combobox', { name: `Mute ${ADDRESS} on ${ZEN} for` })
      .selectOption(String(days))
    const badge = listed.getByText(/^Muted until /)
    await expect(badge).toBeVisible()
    const shown = (await badge.textContent())?.replace('Muted until ', '').replace(' UTC', '') as string
    expect(Math.abs(Date.parse(`${shown.replace(' ', 'T')}:00Z`) - at)).toBeLessThan(5 * 60_000)
    expect([utc(at), utc(at - 60_000), utc(at + 60_000), utc(at - 120_000)]).toContain(shown)
    await expect(banner(page)).toHaveCount(0)
    await expect(page.getByRole('img', { name: /DNS blocklist/ })).toHaveCount(0)
    await page.reload()
    await expect(listed).toContainText('Muted until')
    await expect(banner(page)).toHaveCount(0)
    await listed.getByRole('button', { name: 'Unmute' }).click()
    await expect(banner(page)).toBeVisible()
    await expect(listed.getByText('Listed', { exact: true })).toBeVisible()
  })
}

test('AD-BLK-007: Check now too soon after the last check: the refusal says when to try again', async ({ page }) => {
  await page.goto('/admin/#/domains')
  await card(page).getByRole('button', { name: 'Check now' }).click()
  await expect(card(page).getByRole('alert')).toContainText(/checked moments ago: try again in \d+ s/)
  await expect(card(page).getByRole('button', { name: 'Check now' })).toBeEnabled()
  await expect(row(page, ADDRESS, ZEN)).toBeVisible()
})

test('AD-BLK-009: a tenant admin has no card and no banner, and the server refuses its requests', async ({
  browser,
  suite,
}) => {
  const context = await browser.newContext({ baseURL: suite.url })
  const page = await context.newPage()
  const calls: string[] = []
  page.on('request', (r) => r.url().includes('/blocklists') && calls.push(r.url()))
  await signIn(page, TENANT_ADMIN.username, TENANT_ADMIN.password)
  await page.goto('/admin/#/domains')
  await expect(page.getByRole('heading', { level: 1, name: 'Domains' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Blocklists' })).toHaveCount(0)
  await expect(banner(page)).toHaveCount(0)
  await expect(page.getByRole('img', { name: /DNS blocklist/ })).toHaveCount(0)
  expect(calls).toEqual([])
  const status = await page.evaluate(async () => (await fetch('/api/v1/onboard/blocklists')).status)
  expect(status).toBe(403)
  await context.close()
})
