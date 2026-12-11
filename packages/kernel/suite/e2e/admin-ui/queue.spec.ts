import { expect, test } from '@playwright/test'
import { sendMail } from '../../test/admin-ui/support/smtp.ts'
import { newUser, OPERATOR, signIn, unique, watchErrors } from './support.ts'

test('queue: real deferred items listed, filtered, explained, retried and deleted', async ({ page }) => {
  const errors = watchErrors(page)
  const sender = await newUser('sender')
  const port = Number(process.env.ADMIN_E2E_SUBMISSION)
  const domains = [`${unique('a')}.defer.test`, `${unique('b')}.defer.test`]
  for (const d of domains)
    await sendMail({
      port,
      from: sender.name,
      to: [`rcpt@${d}`],
      auth: { username: sender.name, password: sender.password },
    })

  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.getByRole('link', { name: 'Queue', exact: true }).click()
  const filter = page.getByRole('search', { name: 'Queue filter' })
  await filter.getByLabel('Sender').fill(sender.name)
  await filter.getByLabel('State').selectOption('deferred')
  const table = page.getByRole('table', { name: 'Queue items' })
  // outbound tries once (the test zone fails DNS for *.defer.test) and defers
  await expect(async () => {
    await filter.getByRole('button', { name: 'Filter' }).click()
    await expect(table.locator('tbody tr')).toHaveCount(2, { timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  await expect(table).toContainText('451 4.4.3')
  await filter.getByLabel('Recipient domain').fill(domains[0] as string)
  await filter.getByRole('button', { name: 'Filter' }).click()
  await expect(table.locator('tbody tr')).toHaveCount(1)

  await page.getByRole('button', { name: 'Retry matching now' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Retrying 1 item now' })).toBeVisible()
  // retried items leave the deferred state until outbound defers them again
  await filter.getByLabel('State').selectOption('')
  await filter.getByRole('button', { name: 'Filter' }).click()

  await table.getByRole('link', { name: sender.name }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Queue item' })).toBeVisible()
  await expect(page.getByRole('table', { name: 'Recipients' })).toContainText(`rcpt@${domains[0]}`)
  await page.getByRole('link', { name: 'Explain' }).click()
  const decisions = page.getByRole('table', { name: 'Decisions' })
  await expect(decisions).toContainText('rcpt')
  await page.getByRole('button', { name: `Retry ${domains[0]} now` }).click()
  await expect(page.getByRole('status').filter({ hasText: `for ${domains[0]} now` })).toBeVisible()
  await page.getByRole('button', { name: 'Delete' }).click()
  await page.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Queue' })).toBeVisible()

  await filter.getByLabel('Sender').fill(sender.name)
  await filter.getByRole('button', { name: 'Filter' }).click()
  await expect(table.locator('tbody tr')).toHaveCount(1)
  const row = table.locator('tbody tr')
  await row.getByRole('button', { name: 'Delete' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByText('The queue has no matching items.')).toBeVisible()

  await page.getByRole('link', { name: 'Dashboard' }).click()
  await expect(page.locator('[data-metric=messages-in]')).not.toHaveText('0')
  expect(errors).toEqual([])
})

test('queue: Filter reads the queue again when the filter is unchanged', async ({ page }) => {
  const errors = watchErrors(page)
  const sender = await newUser('refilter')
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.getByRole('link', { name: 'Queue', exact: true }).click()
  const filter = page.getByRole('search', { name: 'Queue filter' })
  await filter.getByLabel('Sender').fill(sender.name)
  await filter.getByRole('button', { name: 'Filter' }).click()
  await expect(page.getByText('The queue has no matching items.')).toBeVisible()
  // the 250 comes once the message is queued
  await sendMail({
    port: Number(process.env.ADMIN_E2E_SUBMISSION),
    from: sender.name,
    to: [`rcpt@${unique('r')}.defer.test`],
    auth: { username: sender.name, password: sender.password },
  })
  await filter.getByRole('button', { name: 'Filter' }).click()
  await expect(page.getByRole('table', { name: 'Queue items' }).locator('tbody tr')).toHaveCount(1)
  expect(errors).toEqual([])
})
