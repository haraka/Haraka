import fs from 'node:fs'
import { expect, type Page } from '@playwright/test'
import { newAccount, openView, serverTest, sendMail, submit, unique } from './support/ops.ts'

const { test, suite } = serverTest({})
const off = serverTest({ suppression: false })

const filter = (page: Page) => page.getByRole('search', { name: 'Suppression filter' })
const table = (page: Page) => page.getByRole('table', { name: 'Suppressed addresses' })
const add = (page: Page) => page.getByRole('region', { name: 'Suppress an address' })
const upload = (page: Page) => page.getByRole('region', { name: 'Import CSV' })

async function show(page: Page, f: { tenant?: string; reason?: string; search?: string }) {
  await filter(page)
    .getByLabel('Tenant')
    .fill(f.tenant ?? '')
  await filter(page)
    .getByRole('combobox', { name: 'Reason' })
    .selectOption(f.reason ?? '')
  await filter(page)
    .getByLabel('Address or domain contains')
    .fill(f.search ?? '')
  await filter(page).getByRole('button', { name: 'Show' }).click()
}

async function suppress(page: Page, target: string, reason?: string, expires?: string) {
  await add(page).getByLabel('Address or domain').fill(target)
  await add(page)
    .getByRole('combobox', { name: 'Reason' })
    .selectOption(reason ?? 'manual')
  await add(page)
    .getByLabel('Expires (optional)')
    .fill(expires ?? '')
  await add(page).getByRole('button', { name: 'Suppress' }).click()
}

const csv = (name: string, text: string) => ({ name, mimeType: 'text/csv', buffer: Buffer.from(text) })

test('AD-SUP-001: the page has an intro, a filter, the table and its forms', async ({ page }) => {
  await openView(page, suite(), 'suppression')
  await expect(page.getByRole('heading', { level: 1, name: 'Suppression' })).toBeVisible()
  await expect(page.getByText('Mail is not sent to these addresses and domains', { exact: false })).toBeVisible()
  await expect(filter(page)).toBeVisible()
  await expect(filter(page).getByLabel('Tenant')).toHaveAttribute('placeholder', '(this server)')
  await expect(filter(page).getByRole('combobox', { name: 'Reason' }).locator('option')).toHaveText([
    'Any',
    'Hard bounce',
    'Complaint',
    'Unsubscribed',
    'Added by hand',
  ])
  await expect(page.getByRole('button', { name: 'Export CSV' })).toBeVisible()
  await expect(add(page)).toBeVisible()
  await expect(upload(page)).toBeVisible()
})

off.test('AD-SUP-001: without the suppression service the page says how to turn it on', async ({ page, errors }) => {
  errors.allow(/404/)
  await openView(page, off.suite(), 'suppression')
  await expect(page.getByText('Suppression is off. Add suppression to config/services and restart.')).toBeVisible()
  await expect(filter(page)).toHaveCount(0)
})

test('AD-SUP-002: the search text narrows the list and More appends the next page', async ({ page }) => {
  const tenant = unique('t')
  const lines = [
    'target,reason',
    ...Array.from({ length: 130 }, (_, i) => `user${String(i).padStart(3, '0')}@bulk${i % 2}.example,bounce`),
  ]
  await openView(page, suite(), 'suppression')
  await show(page, { tenant })
  await expect(page.getByText('Nothing is suppressed.')).toBeVisible()
  await upload(page)
    .getByLabel('CSV file')
    .setInputFiles(csv('many.csv', lines.join('\n')))
  await upload(page).getByRole('button', { name: 'Import' }).click()
  await expect(page.getByRole('status').filter({ hasText: '130 entries added' })).toBeVisible()
  const rows = table(page).locator('tbody tr')
  await expect(rows).toHaveCount(100)
  await page.getByRole('button', { name: 'More' }).click()
  await expect(rows).toHaveCount(130)
  await expect(page.getByRole('button', { name: 'More' })).toHaveCount(0)
  await show(page, { tenant, search: 'bulk1.example' })
  await expect(rows).toHaveCount(65)
  await show(page, { tenant, search: 'user007@' })
  await expect(rows).toHaveCount(1)
  await show(page, { tenant, search: 'no-such-text' })
  await expect(page.getByText('Nothing is suppressed.')).toBeVisible()
  // the blank tenant is this server's own list
  await show(page, { tenant: '' })
  await expect(table(page).getByText('user007@bulk1.example')).toHaveCount(0)
})

test('AD-SUP-003: an address or domain is suppressed in lower case with its reason, source, date and expiry', async ({
  page,
}) => {
  const tenant = unique('t')
  await openView(page, suite(), 'suppression')
  await show(page, { tenant })
  await suppress(page, 'nodot')
  await expect(add(page).getByRole('alert')).toHaveText(
    'Enter an address (user@example.com) or a domain (example.com).',
  )
  await suppress(page, 'Mixed.Case@Example.ORG', 'unsubscribe')
  await expect(page.getByRole('status').filter({ hasText: 'Suppressed mixed.case@example.org' })).toBeVisible()
  const row = table(page).locator('tbody tr').filter({ hasText: 'mixed.case@example.org' })
  await expect(row.locator('td').nth(0)).toHaveText('Unsubscribed')
  await expect(row.locator('td').nth(1)).toHaveText('admin')
  await expect(row.locator('td').nth(2)).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/)
  await expect(row.locator('td').nth(3)).toHaveText('Never')
  await suppress(page, 'Whole-Domain.example', 'manual', '2099-03-04')
  const domain = table(page).locator('tbody tr').filter({ hasText: 'whole-domain.example' })
  await expect(domain.locator('td').nth(0)).toHaveText('Added by hand')
  await expect(domain.locator('td').nth(3)).toHaveText(/^2099-03-0[34] .* UTC$/)
  // the entry belongs to the tenant being shown
  await show(page, { tenant: '' })
  await expect(table(page).getByText('mixed.case@example.org')).toHaveCount(0)
})

test('AD-SUP-004: an import adds the good lines and names the bad ones', async ({ page }) => {
  const tenant = unique('t')
  await openView(page, suite(), 'suppression')
  await show(page, { tenant })
  const text = [
    'target,reason',
    'good@example.net,complaint',
    'nodot,bounce',
    'also.good@example.net,nonsense-reason',
    'fine.example',
  ].join('\n')
  await upload(page).getByLabel('CSV file').setInputFiles(csv('mixed.csv', text))
  await upload(page).getByRole('button', { name: 'Import' }).click()
  await expect(page.getByRole('status').filter({ hasText: /^\d+ entries? added; \d+ lines? skipped$/ })).toBeVisible()
  const problem = add(page).getByRole('alert')
  await expect(problem).toContainText('nodot is neither an address nor a domain')
  await expect(problem).toContainText('reason must be one of bounce, complaint, unsubscribe, manual')
  await expect(table(page).getByText('good@example.net')).toBeVisible()
  await expect(table(page).getByText('fine.example')).toBeVisible()
  await expect(table(page).getByText('nodot')).toHaveCount(0)
})

test('AD-SUP-004: an invalid line is named by its line number in the file', async ({ page }) => {
  test.fail(
    true,
    'BUG a4-ops-04: the line numbers of an import skip the header line, so "nodot" on line 3 is reported as line 2',
  )
  const tenant = unique('t')
  await openView(page, suite(), 'suppression')
  await show(page, { tenant })
  await upload(page)
    .getByLabel('CSV file')
    .setInputFiles(csv('header.csv', 'target,reason\ngood@example.net,bounce\nnodot,bounce\n'))
  await upload(page).getByRole('button', { name: 'Import' }).click()
  await expect(add(page).getByRole('alert')).toHaveText(/^Line 3: nodot /)
})

test("AD-SUP-005: Export CSV downloads the shown tenant's list", async ({ page }) => {
  const tenant = unique('t')
  await openView(page, suite(), 'suppression')
  await show(page, { tenant })
  await suppress(page, 'exported@example.net', 'complaint')
  await expect(table(page).getByText('exported@example.net')).toBeVisible()
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export CSV' }).click()
  const file = await download
  expect(file.suggestedFilename()).toBe(`suppression-${tenant}.csv`)
  const content = fs.readFileSync(await file.path(), 'utf8')
  expect(content.split(/\r?\n/)[0]).toMatch(/target/)
  expect(content).toContain('exported@example.net')
  expect(content).toContain('complaint')
  // the blank tenant's file is named without one
  await show(page, { tenant: '' })
  const plain = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export CSV' }).click()
  expect((await plain).suggestedFilename()).toBe('suppression.csv')
})

test('AD-SUP-006: Remove asks first and says the address gets mail again', async ({ page }) => {
  const tenant = unique('t')
  await openView(page, suite(), 'suppression')
  await show(page, { tenant })
  await suppress(page, 'removable@example.net')
  const row = table(page).locator('tbody tr').filter({ hasText: 'removable@example.net' })
  await row.getByRole('button', { name: 'Remove' }).click()
  await expect(row).toContainText('Send mail to removable@example.net again?')
  await row.getByRole('button', { name: 'Cancel' }).click()
  await expect(row).toHaveCount(1)
  await row.getByRole('button', { name: 'Remove' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Removed removable@example.net' })).toBeVisible()
  await expect(page.getByText('Nothing is suppressed.')).toBeVisible()
})

test('AD-SUP-007: submitted mail to a suppressed address is refused at RCPT and goes again after Remove', async ({
  page,
}) => {
  const sender = await newAccount(suite().url, 'sup')
  const blocked = `${unique('blocked')}@suppressed.example`
  await openView(page, suite(), 'suppression')
  await suppress(page, blocked, 'complaint')
  await expect(table(page).getByText(blocked)).toBeVisible()
  await expect(submit(suite(), sender, [blocked])).rejects.toThrow(
    /RCPT.*550 5\.7\.1 .*is on the suppression list \(complaint\)/s,
  )
  // a recipient of the whole domain
  await suppress(page, 'suppressed.example')
  await expect(submit(suite(), sender, [`other@suppressed.example`])).rejects.toThrow(/550 5\.7\.1/)
  await expect(submit(suite(), sender, [`ok@${unique('fine')}.defer.test`])).resolves.toMatch(/^250/)
  for (const target of [blocked, 'suppressed.example']) {
    const row = table(page).locator('tbody tr').filter({ hasText: target })
    await row.getByRole('button', { name: 'Remove' }).click()
    await row.getByRole('button', { name: 'Confirm' }).click()
    await expect(row).toHaveCount(0)
  }
  await expect(submit(suite(), sender, [blocked])).resolves.toMatch(/^250/)
  // mail arriving from outside is not relayed mail: the list does not apply
  await expect(sendMail({ port: suite().smtp.mx, from: 'someone@example.org', to: [sender.name] })).resolves.toMatch(
    /^250/,
  )
})
