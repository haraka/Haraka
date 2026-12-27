import { expect, type Page } from '@playwright/test'
import { appendMessage, DAY, newAccount, openView, serverTest, skewTime, unique, withStore } from './support/ops.ts'
import fs from 'node:fs'

const { test, suite } = serverTest({})
test.afterEach(() => skewTime(0))
const off = serverTest({ retention: false })

const region = (page: Page, name: string) => page.getByRole('region', { name })

async function addPolicy(
  page: Page,
  f: { scope?: string; target?: string; mailbox?: string; name?: string; days?: string; archive?: boolean },
) {
  const policies = region(page, 'Policies')
  await policies.locator('select[name=scope]').selectOption(f.scope ?? 'install')
  if (f.target !== undefined)
    await policies.getByLabel(f.scope === 'tenant' ? 'Tenant id' : 'Account (login or address)').fill(f.target)
  await policies.getByRole('combobox', { name: 'Mailbox', exact: true }).selectOption(f.mailbox ?? 'Trash')
  if (f.name !== undefined) await policies.getByLabel('Mailbox name').fill(f.name)
  await policies.getByLabel('Delete messages older than (days)').fill(f.days ?? '30')
  await policies.getByLabel('Archive each message before deleting it').setChecked(f.archive ?? false)
  await policies.getByRole('button', { name: 'Add policy' }).click()
}

test('AD-RET-001: the header names the archive, the schedule and the change-log age', async ({ page }) => {
  await openView(page, suite(), 'retention')
  await expect(page.getByRole('heading', { level: 1, name: 'Retention' })).toBeVisible()
  await expect(page.locator('main p.muted').first()).toHaveText(
    /^Archive: \/.+\. Runs every \d+ h, next \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\.( Change logs are kept \d+ days?\.)?$/,
  )
  for (const card of ['Runs', 'Policies', 'Legal holds', 'Exports', 'Audit trail'])
    await expect(region(page, card)).toBeVisible()
})

off.test('AD-RET-001: with retention off the page says how to turn it on', async ({ page, errors }) => {
  errors.allow(/404/)
  await openView(page, off.suite(), 'retention')
  await expect(page.getByText('Retention is off. Set [main] enabled=true in retention.ini and restart.')).toBeVisible()
  await expect(region(page, 'Policies')).toHaveCount(0)
})

test('AD-RET-002: a dry run counts what a run would delete and a run deletes and archives it', async ({ page }) => {
  const user = await newAccount(suite().url, 'ret')
  for (const i of [0, 1, 2]) await appendMessage(suite(), user.name, 'Trash', { subject: `old ${i}` })
  await appendMessage(suite(), user.name, 'INBOX', { subject: 'old but not in Trash' })
  // 40 days later, with the policy at 30 days: what was saved before is old, what is saved now is not
  skewTime(40 * DAY)
  await appendMessage(suite(), user.name, 'Trash', { subject: 'recent' })
  const count = (mailbox: string) =>
    withStore(suite(), user.name, async (s) => {
      const m = (await s.mailboxes()).find((x) => x.name === mailbox)
      return (await s.status(m?.id as never)).messages
    })
  await openView(page, suite(), 'retention')
  await addPolicy(page, { mailbox: 'Trash', days: '30', archive: true })
  await expect(page.getByRole('status').filter({ hasText: 'Policy added' })).toBeVisible()
  const runs = region(page, 'Runs')

  await runs.getByRole('button', { name: 'Dry run' }).click()
  await expect(runs).toContainText(
    /Dry run \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC: Would delete 3 messages \(.+\) in \d+ accounts\./,
  )
  const byMailbox = runs.getByRole('table', { name: 'By mailbox' })
  await expect(byMailbox.getByRole('columnheader')).toHaveText(['Account', 'Mailbox', 'Messages', 'Size'])
  const row = byMailbox.locator('tbody tr')
  await expect(row).toHaveCount(1)
  await expect(row.locator('td').nth(0)).toHaveText('Trash')
  await expect(row.locator('td').nth(1)).toHaveText('3')
  await expect(row.locator('td').nth(2)).toHaveText(/^\d+ B$/)
  expect(await count('Trash')).toBe(4)

  await runs.getByRole('button', { name: 'Run now' }).click()
  await expect(runs).toContainText('Delete every message the policies say is old now?')
  await runs.getByRole('button', { name: 'Cancel' }).click()
  expect(await count('Trash')).toBe(4)
  await runs.getByRole('button', { name: 'Run now' }).click()
  await runs.getByRole('button', { name: 'Confirm' }).click()
  await expect(runs).toContainText(/Last run .* UTC: Deleted 3 messages \(.+\) in \d+ accounts, 3 archived\./)
  await expect(page.getByRole('status').filter({ hasText: /^Deleted 3 messages/ })).toBeVisible()
  expect(await count('Trash')).toBe(1)
  expect(await count('INBOX')).toBe(1)
  // each deleted message was written to the archive first
  const dir = ((await page.getByText(/^Archive: /).textContent()) ?? '').match(/^Archive: (.+?)\. Runs/)?.[1] as string
  const files = fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.eml'))
  expect(files).toHaveLength(3)
  // a second run finds nothing
  await runs.getByRole('button', { name: 'Dry run' }).click()
  await expect(runs).toContainText('Would delete 0 messages')
})

test('AD-RET-003: policies by scope and mailbox, their validation and the duplicate refusal', async ({
  page,
  errors,
}) => {
  errors.allow(/409/)
  await openView(page, suite(), 'retention')
  const policies = region(page, 'Policies')
  const rows = policies.getByRole('table', { name: 'Retention policies' }).locator('tbody tr')
  const tag = unique('t')
  await addPolicy(page, { scope: 'tenant', target: 'acme', mailbox: 'Junk', days: '14' })
  await expect(rows.filter({ hasText: 'Tenant acme' })).toContainText('Junk (special use)')
  await expect(rows.filter({ hasText: 'Tenant acme' })).toContainText('14 days')
  await expect(rows.filter({ hasText: 'Tenant acme' }).locator('td').nth(2)).toHaveText('No')
  await addPolicy(page, { scope: 'principal', target: 'worker@acme.test', mailbox: 'all', days: '1', archive: true })
  await expect(rows.filter({ hasText: 'worker@acme.test' })).toContainText('All mailboxes')
  await expect(rows.filter({ hasText: 'worker@acme.test' })).toContainText('1 day')
  await addPolicy(page, { scope: 'install', mailbox: 'name', name: `Lists/${tag}`, days: '90' })
  await expect(rows.filter({ hasText: `Lists/${tag}` }).locator('th')).toHaveText('Everyone')
  // the same scope and mailbox twice
  await addPolicy(page, { scope: 'install', mailbox: 'name', name: `Lists/${tag}`, days: '10' })
  await expect(policies.getByRole('alert')).toContainText(/policy .* covers that scope and mailbox/)
  await expect(rows.filter({ hasText: `Lists/${tag}` })).toHaveCount(1)
  // client-side checks
  // the browser's own check (min 1, whole number) stops a bad number before the page's sentence could
  await addPolicy(page, { scope: 'tenant', target: 'x', mailbox: 'Trash', days: '0' })
  await expect(policies.getByLabel('Delete messages older than (days)')).toHaveJSProperty('validity.valid', false)
  await expect(rows.filter({ hasText: 'Tenant x' })).toHaveCount(0)
  await addPolicy(page, { scope: 'install', mailbox: 'name', name: ' ', days: '5' })
  await expect(policies.getByText('Enter the mailbox name, such as Lists/haraka.')).toBeVisible()
  await policies.locator('select[name=scope]').selectOption('principal')
  await expect(policies.getByLabel('Account (login or address)')).toHaveAttribute('required', '')
})
