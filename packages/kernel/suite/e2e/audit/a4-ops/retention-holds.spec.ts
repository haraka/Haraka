import fs from 'node:fs'
import { expect, type Page } from '@playwright/test'
import { appendMessage, DAY, newAccount, openView, serverTest, skewTime, unique, withStore } from './support/ops.ts'

const { test, suite } = serverTest({})
test.afterEach(() => skewTime(0))

const region = (page: Page, name: string) => page.getByRole('region', { name })
const policyRows = (page: Page) =>
  region(page, 'Policies').getByRole('table', { name: 'Retention policies' }).locator('tbody tr')
const holdRows = (page: Page) =>
  region(page, 'Legal holds').getByRole('table', { name: 'Legal holds' }).locator('tbody tr')
const audit = (page: Page) =>
  region(page, 'Audit trail').getByRole('table', { name: 'Audit trail' }).locator('tbody tr')

async function place(page: Page, on: 'principal' | 'tenant', target: string, reason: string) {
  const holds = region(page, 'Legal holds')
  await holds.locator('select[name=scope]').selectOption(on)
  await holds.getByLabel(on === 'tenant' ? 'Tenant id' : 'Account (login or address)').fill(target)
  await holds.getByLabel('Reason').fill(reason)
  await holds.getByRole('button', { name: 'Place hold' }).click()
}

const trash = (address: string) =>
  withStore(suite(), address, async (s) => {
    const m = (await s.mailboxes()).find((x) => x.name === 'Trash')
    return (await s.status(m?.id as never)).messages
  })

test('AD-RET-004: a policy is deleted after a question; there is no edit', async ({ page }) => {
  await openView(page, suite(), 'retention')
  const policies = region(page, 'Policies')
  await expect(policies.getByText('No policies: nothing is deleted.')).toBeVisible()
  await policies.getByLabel('Delete messages older than (days)').fill('77')
  await policies.getByRole('button', { name: 'Add policy' }).click()
  const row = policyRows(page).filter({ hasText: '77 days' })
  await expect(row).toHaveCount(1)
  await expect(row.getByRole('button')).toHaveText(['Delete'])
  await row.getByRole('button', { name: 'Delete' }).click()
  await expect(row).toContainText('Delete this policy?')
  await row.getByRole('button', { name: 'Cancel' }).click()
  await expect(row).toHaveCount(1)
  await row.getByRole('button', { name: 'Delete' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Policy deleted' })).toBeVisible()
  await expect(policies.getByText('No policies: nothing is deleted.')).toBeVisible()
  await page.reload()
  await expect(audit(page).first()).toBeVisible()
  const actions = await audit(page).locator('td:nth-child(3)').allTextContents()
  expect(actions.indexOf('policy-delete')).toBeGreaterThanOrEqual(0)
  expect(actions.indexOf('policy-delete')).toBeLessThan(actions.indexOf('policy-create'))
})

test('AD-RET-005: a hold on a tenant and on an account is placed, shown as active and released', async ({ page }) => {
  await openView(page, suite(), 'retention')
  const holds = region(page, 'Legal holds')
  await expect(holds.getByText('No holds.')).toBeVisible()
  await expect(
    holds.getByText('While a hold is active nothing of the account or tenant is deleted', { exact: false }),
  ).toBeVisible()
  await place(page, 'tenant', 'acme', 'case 12')
  await expect(page.getByRole('status').filter({ hasText: 'Hold placed on acme' })).toBeVisible()
  const row = holdRows(page).filter({ hasText: 'Tenant acme' })
  await expect(row.locator('td').nth(0)).toHaveText('case 12')
  await expect(row.locator('td').nth(1)).toContainText('by root@admin.test')
  await expect(row.locator('td').nth(2)).toHaveText('Active')
  await row.getByRole('button', { name: 'Release' }).click()
  await expect(row).toContainText(
    'Release the hold on Tenant acme? Retention resumes and the kept copies are deleted at the next run.',
  )
  await row.getByRole('button', { name: 'Cancel' }).click()
  await expect(row.locator('td').nth(2)).toHaveText('Active')
  await row.getByRole('button', { name: 'Release' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Hold released' })).toBeVisible()
  await expect(row.locator('td').nth(2)).toContainText('by root@admin.test')
  await expect(row.getByRole('button', { name: 'Release' })).toHaveCount(0)
})

test('AD-RET-006: a held account is skipped by a run and cannot be deleted, and what its user deletes is kept', async ({
  page,
  errors,
}) => {
  errors.allow(/409/)
  const user = await newAccount(suite().url, 'held')
  for (const i of [0, 1]) await appendMessage(suite(), user.name, 'Trash', { subject: `old ${i}` })
  skewTime(40 * DAY)
  await openView(page, suite(), 'retention')
  const policies = region(page, 'Policies')
  await policies.getByLabel('Delete messages older than (days)').fill('30')
  await policies.getByRole('button', { name: 'Add policy' }).click()
  await expect(policyRows(page)).toHaveCount(1)
  await place(page, 'principal', user.name, 'litigation')
  await expect(holdRows(page).filter({ hasText: user.name })).toContainText('Active')

  const runs = region(page, 'Runs')
  await runs.getByRole('button', { name: 'Run now' }).click()
  await runs.getByRole('button', { name: 'Confirm' }).click()
  await expect(runs).toContainText(/Deleted 0 messages \(0 B\) in \d+ accounts, 1 account on hold skipped/)
  expect(await trash(user.name)).toBe(2)

  // the account cannot be deleted while the hold lasts
  await page.goto(`${suite().url}/admin/#/accounts/${user.id}`)
  await page.getByRole('button', { name: 'Delete account' }).click()
  await page.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('alert')).toContainText(/legal hold/)
  await page.goto(`${suite().url}/admin/#/accounts`)
  await expect(page.getByRole('table').getByText(user.name)).toBeVisible()

  // what the user deletes meanwhile is kept hidden in the archive
  await withStore(suite(), user.name, async (s) => {
    const id = (await s.mailboxes()).find((x) => x.name === 'Trash')?.id as never
    await s.store(id, { ranges: [[1, 1]] }, { op: 'add', flags: ['\\Deleted'] }, null, {
      protocol: 'imap',
      session: null,
    })
    await s.expunge(id, null, { protocol: 'imap', session: null })
  })
  expect(await trash(user.name)).toBe(1)
  await page.goto(`${suite().url}/admin/#/retention`)
  await expect(page.getByRole('heading', { level: 1, name: 'Retention' })).toBeVisible()
  const dir = ((await page.getByText(/^Archive: /).textContent()) ?? '').match(/^Archive: (.+?)\. Runs/)?.[1] as string
  const kept = () =>
    fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.includes('held') && f.endsWith('.eml'))
  expect(kept()).toHaveLength(1)

  // after the release the next run deletes the old mail and the kept copy
  const hold = holdRows(page).filter({ hasText: user.name })
  await hold.getByRole('button', { name: 'Release' }).click()
  await hold.getByRole('button', { name: 'Confirm' }).click()
  await expect(hold.locator('td').nth(2)).toContainText('by root@admin.test')
  await runs.getByRole('button', { name: 'Run now' }).click()
  await runs.getByRole('button', { name: 'Confirm' }).click()
  await expect(runs).toContainText(/Deleted 1 message \(.+\)/)
  expect(await trash(user.name)).toBe(0)
  await expect.poll(kept).toHaveLength(0)
})

test("AD-RET-007: an export lists the account's mail and where it is, and a refused one says why", async ({
  page,
  errors,
}) => {
  errors.allow(/404|400/)
  const user = await newAccount(suite().url, 'exp')
  for (const i of [0, 1, 2]) await appendMessage(suite(), user.name, 'INBOX', { subject: `mail ${i}` })
  await openView(page, suite(), 'retention')
  const exports = region(page, 'Exports')
  await expect(exports.getByText('No exports.')).toBeVisible()
  await exports.getByLabel('Account (login or address)').fill(user.name)
  await exports.getByRole('button', { name: 'Export' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Export of ${user.name} started` })).toBeVisible()
  const table = exports.getByRole('table', { name: 'Mailbox exports' })
  await expect(table.getByRole('columnheader')).toHaveText(['Account', 'Status', 'Contents', 'Where'])
  const row = table.locator('tbody tr').filter({ hasText: user.name })
  await expect(async () => {
    await exports.getByRole('button', { name: 'Refresh' }).click()
    await expect(row.locator('td').nth(0)).toHaveText('done', { timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  await expect(row.locator('td').nth(1)).toHaveText(/^3 messages, 0 calendar and contact items, \d+ B$/)
  const where = (await row.locator('td').nth(2).locator('.mono').textContent()) ?? ''
  expect(fs.existsSync(where.trim())).toBe(true)
  // an unknown account
  await exports.getByLabel('Account (login or address)').fill(`nobody-${unique('x')}@admin.test`)
  await exports.getByRole('button', { name: 'Export' }).click()
  await expect(exports.getByRole('alert')).toBeVisible()
  await expect(table.locator('tbody tr')).toHaveCount(1)
})

test('AD-RET-008: the audit trail lists what the operator did, newest first', async ({ page }) => {
  const user = await newAccount(suite().url, 'aud')
  await openView(page, suite(), 'retention')
  await place(page, 'principal', user.name, 'audit case')
  const hold = holdRows(page).filter({ hasText: user.name })
  await expect(hold).toBeVisible()
  await hold.getByRole('button', { name: 'Release' }).click()
  await hold.getByRole('button', { name: 'Confirm' }).click()
  await region(page, 'Runs').getByRole('button', { name: 'Dry run' }).click()
  await expect(region(page, 'Runs')).toContainText('Dry run')
  await page.reload()
  const table = region(page, 'Audit trail').getByRole('table', { name: 'Audit trail' })
  await expect(table.getByRole('columnheader')).toHaveText(['When', 'Who', 'What', 'Detail'])
  const actions = await audit(page).locator('td:nth-child(3)').allTextContents()
  // newest first: the dry run, then the release, then the hold; the release may bring a `held-purge` entry between
  const newest = (action: string) => actions.indexOf(action)
  expect(newest('run')).toBeGreaterThanOrEqual(0)
  expect(newest('run')).toBeLessThan(newest('hold-release'))
  expect(newest('hold-release')).toBeLessThan(newest('hold-create'))
  await expect(audit(page).first().locator('td').nth(0)).toHaveText('root@admin.test')
  await expect(audit(page).first().locator('th')).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/)
  expect(await audit(page).count()).toBeLessThanOrEqual(100)
})
