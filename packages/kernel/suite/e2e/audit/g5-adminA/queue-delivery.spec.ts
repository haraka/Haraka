import { expect } from '@playwright/test'
import { newAccount, openView, serverTest, startStallServer, submit, unique } from './support/ops.ts'

let stall: Awaited<ReturnType<typeof startStallServer>>
const { test, suite } = serverTest(
  async () => {
    stall = await startStallServer()
    return { config: { outbound: { relay: { host: '127.0.0.1', port: stall.port } } } }
  },
  () => stall.close(),
)

test('P-16: the queue badge of an item under delivery says so when the list is of those; unfiltered, a note says it reads ready', async ({
  page,
}) => {
  const sender = await newAccount(suite().url, 'p16')
  await submit(suite(), sender, [`one@${unique('u')}.example`])
  await openView(page, suite(), 'queue')
  const filter = page.getByRole('search', { name: 'Queue filter' })
  const note = page.getByText('A message being delivered shows as ready here.')
  await expect(note).toBeVisible()
  await filter.getByLabel('Sender').fill(sender.name)
  await filter.getByLabel('State').selectOption('leased')
  const row = page.getByRole('table', { name: 'Queue items' }).locator('tbody tr')
  await expect(async () => {
    await filter.getByRole('button', { name: 'Filter' }).click()
    await expect(row).toHaveCount(1, { timeout: 1000 })
  }).toPass({ timeout: 20_000 })
  await expect(row.locator('td').nth(2)).toHaveText('being delivered')
  await expect(note).toHaveCount(0)
})
