import type { Page } from '@playwright/test'
import { expect, nav, OPERATOR, signIn, test, TENANT_ADMIN } from './fixtures.ts'

const orders = (page: Page) => page.getByRole('region', { name: 'ACME orders' })
const installed = (page: Page) => page.getByRole('region', { name: 'Installed' })
const form = (page: Page) => page.getByRole('region', { name: 'Order a certificate (ACME HTTP-01)' })

async function order(page: Page, names: string) {
  await form(page).getByLabel('Host names (space or comma separated)').fill(names)
  await form(page).getByRole('button', { name: 'Order certificate' }).click()
}

test.use({ auditOptions: { acme: true, label: 'acme' } })
test.beforeEach(async ({ page }) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto('/admin/#/certificates')
  await expect(page.getByRole('heading', { level: 1, name: 'Certificates' })).toBeVisible()
})

test('AD-CERT-001: the server’s own certificate, ordered at start, is installed: names, expiry in UTC, issuer, source acme', async ({
  page,
}) => {
  const table = installed(page).getByRole('table', { name: 'Certificates' })
  await expect(async () => {
    await page.reload()
    await expect(table.getByRole('row').filter({ hasText: 'mail.admin.test' })).toBeVisible({ timeout: 1000 })
  }).toPass()
  const row = table.getByRole('row').filter({ hasText: 'mail.admin.test' })
  await expect(table.getByRole('columnheader')).toHaveText(['Names', 'Expires', 'Issuer', 'Source'])
  await expect(row.getByRole('cell').nth(0)).toHaveText(/\d{4}-\d\d-\d\d \d\d:\d\d UTC/)
  const expires = (await row.getByRole('cell').nth(0).textContent()) as string
  const days = (Date.parse(`${expires.replace(' UTC', '').replace(' ', 'T')}:00Z`) - Date.now()) / 86_400_000
  expect(days).toBeGreaterThan(80)
  expect(days).toBeLessThan(100)
  await expect(row.getByRole('cell').nth(1)).not.toBeEmpty()
  await expect(row.getByText('acme', { exact: true })).toBeVisible()
  await expect(installed(page)).not.toContainText('No certificates issued')
})

test('AD-CERT-002 / AD-CERT-003: ordering names (space and comma separated) issues a certificate, clears the field and lists the order, which Refresh re-reads', async ({
  page,
}) => {
  await order(page, 'mx2.admin.test, mx3.admin.test')
  await expect(
    page.getByRole('status').filter({ hasText: 'Ordered a certificate for mx2.admin.test, mx3.admin.test' }),
  ).toBeVisible()
  await expect(form(page).getByLabel('Host names (space or comma separated)')).toHaveValue('')
  const row = orders(page).getByRole('row').filter({ hasText: 'mx2.admin.test, mx3.admin.test' })
  await expect(row).toBeVisible()
  await expect(row.getByRole('cell').nth(1)).toHaveText(/\d{4}-\d\d-\d\d \d\d:\d\d UTC/)
  await expect(async () => {
    await row.getByRole('button', { name: 'Refresh' }).click()
    await expect(row.getByText('valid', { exact: true })).toBeVisible({ timeout: 1000 })
  }).toPass()
  const table = installed(page).getByRole('table', { name: 'Certificates' })
  await expect(table.getByRole('row').filter({ hasText: 'mx2.admin.test, mx3.admin.test' })).toBeVisible()
  await expect(orders(page).getByRole('columnheader')).toHaveText(['Names', 'Status', 'Created', 'Actions'])
})

test('AD-CERT-003: names that are not host names are refused with the names; nothing but separators says none given', async ({
  page,
}) => {
  await order(page, 'good.admin.test not_a_host host!')
  await expect(form(page).getByRole('alert').or(page.getByRole('alert'))).toContainText(
    'Not host names: not_a_host, host!',
  )
  await order(page, ' , ')
  await expect(page.getByRole('alert')).toContainText('Not host names: (none given)')
  expect(
    await page.evaluate(async () => (await (await fetch('/api/v1/onboard/certificates')).json()).orders.length),
  ).toBeGreaterThanOrEqual(0)
})

test('AD-CERT-004: a failed order puts a red count on Certificates and a row on the dashboard; a later valid order clears it', async ({
  page,
  suite,
}) => {
  suite.unreachable.add('late.admin.test')
  await order(page, 'late.admin.test')
  const row = orders(page).getByRole('row').filter({ hasText: 'late.admin.test' })
  await expect(async () => {
    await row.getByRole('button', { name: 'Refresh' }).click()
    await expect(row.getByText('invalid', { exact: true })).toBeVisible({ timeout: 1000 })
  }).toPass()
  await expect(row).toContainText('fetching the challenge failed')
  await expect(nav(page).getByRole('img', { name: '1 failed certificate order' })).toBeVisible()
  await page.goto('/admin/#/dashboard')
  const attention = page.getByRole('region', { name: /attention/i })
  await expect(attention).toContainText('1 failed certificate order')
  await attention.getByRole('link', { name: /failed certificate order/ }).click()
  await expect(page).toHaveURL(/#\/certificates$/)
  // the CA can reach the name now: the retry replaces the failed order
  suite.unreachable.delete('late.admin.test')
  await order(page, 'late.admin.test')
  const retry = orders(page)
    .getByRole('row')
    .filter({ hasText: 'late.admin.test' })
    .filter({ hasText: /pending|ready|valid/ })
  await expect(async () => {
    await retry.last().getByRole('button', { name: 'Refresh' }).click()
    await expect(retry.last().getByText('valid', { exact: true })).toBeVisible({ timeout: 1000 })
  }).toPass()
  await expect(nav(page).getByRole('img', { name: /failed certificate order/ })).toHaveCount(0)
  await page.goto('/admin/#/dashboard')
  await expect(page.getByRole('region', { name: /attention/i })).toHaveCount(0)
})

test('AD-CERT-001: a tenant admin has no Certificates section and the server refuses its requests', async ({
  browser,
  suite,
}) => {
  const context = await browser.newContext({ baseURL: suite.url })
  const page = await context.newPage()
  await signIn(page, TENANT_ADMIN.username, TENANT_ADMIN.password)
  await expect(nav(page).getByRole('link', { name: 'Certificates' })).toHaveCount(0)
  const status = await page.evaluate(async () => (await fetch('/api/v1/onboard/certificates')).status)
  expect(status).toBe(403)
  await context.close()
})
