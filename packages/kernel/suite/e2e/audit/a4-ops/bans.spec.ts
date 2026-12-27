import { expect, type Page } from '@playwright/test'
import { newAccount, openView, serverTest } from './support/ops.ts'

const { test, suite } = serverTest({})
const auto = serverTest({ config: { ban: { main: { allowlist: [], ip_threshold: 3 } } } })

const table = (page: Page) => page.getByRole('table', { name: 'Active bans' })
const banForm = (page: Page) => page.getByRole('region', { name: 'Ban an address' })

async function ban(page: Page, target: string, duration?: string, reason?: string) {
  const form = banForm(page)
  await form.getByLabel('Address or CIDR range').fill(target)
  await form.getByLabel('Duration').fill(duration ?? '1h')
  await form.getByLabel('Reason').fill(reason ?? '')
  await form.getByRole('button', { name: 'Ban' }).click()
}

test('AD-BAN-001: the table shows the address, its end in UTC with a relative time, the reason and Unban', async ({
  page,
}) => {
  await openView(page, suite(), 'bans')
  await expect(page.getByText('No active bans.')).toBeVisible()
  await expect(page.getByText('Addresses are banned automatically after repeated failed sign-ins')).toBeVisible()
  await ban(page, '198.51.100.7', '90m', 'scanner')
  await expect(table(page).getByRole('columnheader')).toHaveText(['Address or range', 'Until', 'Reason', 'Actions'])
  const row = table(page).locator('tbody tr').filter({ hasText: '198.51.100.7' })
  await expect(row.locator('th')).toHaveText('198.51.100.7')
  await expect(row.locator('td').nth(0)).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC \(in (1|2) h\)$/)
  await expect(row.locator('td').nth(1)).toHaveText('scanner')
  // an IPv6 address is banned as its /64
  await ban(page, '2001:db8:5:6:7:8:9:a', '1h', 'v6')
  await expect(table(page).locator('tbody tr').filter({ hasText: 'v6' }).locator('th')).toHaveText('2001:db8:5:6::/64')
})

test('AD-BAN-002: a ban takes the durations the field names, a default reason, and refuses a bad target or duration', async ({
  page,
}) => {
  await openView(page, suite(), 'bans')
  const form = banForm(page)
  await expect(form.getByLabel('Duration')).toHaveValue('1h')
  await ban(page, 'not-an-address')
  await expect(form.getByRole('alert')).toHaveText(
    'Enter an IPv4 or IPv6 address, or a CIDR range such as 192.0.2.0/24.',
  )
  await ban(page, '203.0.113.0/33')
  await expect(form.getByRole('alert')).toContainText('Enter an IPv4 or IPv6 address')
  for (const bad of ['soon', '0h', '1.5h', '-5m']) {
    await ban(page, '203.0.113.9', bad)
    await expect(form.getByRole('alert')).toHaveText('Enter a duration such as 15m, 2h or 7d.')
  }
  await expect(table(page).locator('tbody tr').filter({ hasText: '203.0.113.9' })).toHaveCount(0)
  const cases: [string, string, RegExp][] = [
    ['203.0.113.1', '15m', /in (14|15) min/],
    ['203.0.113.2', '2h', /in (1|2) h/],
    ['203.0.113.3', '7d', /in (6|7) d/],
    ['203.0.113.4', '1w', /in (6|7) d/],
    ['203.0.113.5', '2j', /in (1|2) d/],
    ['203.0.113.6', '1sem', /in (6|7) d/],
    ['203.0.113.7', '30 min', /in (29|30) min/],
  ]
  for (const [target, duration, until] of cases) {
    await ban(page, target, duration)
    await expect(page.getByRole('status').filter({ hasText: `Banned ${target}` })).toBeVisible()
    await expect(
      table(page).locator('tbody tr').filter({ hasText: target }).locator('td').nth(0),
      `${duration}`,
    ).toHaveText(until)
  }
  // the reason defaults to "admin"
  await expect(table(page).locator('tbody tr').filter({ hasText: '203.0.113.1' }).locator('td').nth(1)).toHaveText(
    'admin',
  )
})

test('AD-BAN-002: banning an allowlisted address (loopback) is refused with a reason a person can read', async ({
  page,
  errors,
}) => {
  test.fail(true, 'BUG a4-ops-03: PUT /api/v1/bans/<allowlisted address> answers 500 "internal error"')
  errors.allow(/500/)
  await openView(page, suite(), 'bans')
  await ban(page, '127.0.0.1')
  const alert = banForm(page).getByRole('alert')
  await expect(alert).toBeVisible()
  await expect(alert).not.toContainText('internal error')
  await expect(alert).toContainText(/allowlist/i)
  await expect(table(page).locator('tbody tr').filter({ hasText: '127.0.0.1' })).toHaveCount(0)
})

test('AD-BAN-003: Unban asks first and lifts the ban', async ({ page }) => {
  await openView(page, suite(), 'bans')
  await ban(page, '192.0.2.44', '1h', 'unban me')
  const row = table(page).locator('tbody tr').filter({ hasText: '192.0.2.44' })
  await row.getByRole('button', { name: 'Unban' }).click()
  await expect(row).toContainText('Lift the ban on 192.0.2.44?')
  await row.getByRole('button', { name: 'Cancel' }).click()
  await expect(row).toHaveCount(1)
  await row.getByRole('button', { name: 'Unban' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Unbanned 192.0.2.44' })).toBeVisible()
  await expect(row).toHaveCount(0)
})

auto.test(
  'AD-BAN-005: repeated failed sign-ins ban the address automatically and the table shows it',
  async ({ page }) => {
    const user = await newAccount(auto.suite().url, 'auto')
    const attempt = (password: string) =>
      fetch(`${auto.suite().url}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: user.name, password }),
      })
    await openView(page, auto.suite(), 'bans')
    await expect(page.getByText('No active bans.')).toBeVisible()
    // ban.ini ip_threshold is 3 here and the allowlist is empty (loopback is allowlisted by default)
    for (let i = 0; i < 3; i++) expect((await attempt('wrong-password')).status).toBe(401)
    await page.reload()
    const row = table(page).locator('tbody tr')
    await expect(row).toHaveCount(1)
    await expect(row.locator('th')).toHaveText('127.0.0.1')
    await expect(row.locator('td').nth(0)).toHaveText(/\(in 1[45] min\)$/)
    await expect(row.locator('td').nth(1)).not.toHaveText('')
    // the banned address is refused even with the right password
    expect((await attempt(user.password)).status).not.toBe(200)
    await row.getByRole('button', { name: 'Unban' }).click()
    await row.getByRole('button', { name: 'Confirm' }).click()
    await expect(page.getByText('No active bans.')).toBeVisible()
    expect((await attempt(user.password)).status).toBe(200)
  },
)
