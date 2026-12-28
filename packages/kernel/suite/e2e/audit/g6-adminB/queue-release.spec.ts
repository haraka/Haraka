import { expect, type Page } from '@playwright/test'
import { enqueue, openView, serverTest, unique } from '../a4-ops/support/ops.ts'

const { test, suite } = serverTest({})

const table = (page: Page) => page.getByRole('table', { name: 'Queue items' })

async function filterBy(page: Page, f: { from: string; state?: string }) {
  const form = page.getByRole('search', { name: 'Queue filter' })
  await form.getByLabel('Sender').fill(f.from)
  await form.getByLabel('State').selectOption(f.state ?? '')
  await form.getByRole('button', { name: 'Filter' }).click()
}

test('P-07: a quarantined item is released from the list, and only that one', async ({ page }) => {
  const from = `${unique('rel')}@release.example`
  const [held, other] = [`${unique('h')}.defer.test`, `${unique('o')}.defer.test`]
  await enqueue(suite().url, { from, rcpts: [`a@${held}`], quarantine: 'held by rule x' })
  await enqueue(suite().url, { from, rcpts: [`a@${other}`], quarantine: 'held by rule y' })
  await openView(page, suite(), 'queue')
  await filterBy(page, { from, state: 'quarantined' })
  await expect(table(page).locator('tbody tr')).toHaveCount(2)
  const row = table(page).locator('tbody tr', { hasText: held })
  await expect(row.getByRole('button', { name: 'Release' })).toBeVisible()

  await row.getByRole('button', { name: 'Release' }).click()
  await expect(row).toContainText('Release this message from quarantine?')
  await row.getByRole('button', { name: 'Cancel' }).click()
  await expect(table(page).locator('tbody tr')).toHaveCount(2)

  await row.getByRole('button', { name: 'Release' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByText('Released the item from quarantine. Retrying it now.')).toBeVisible()
  await expect(table(page).locator('tbody tr')).toHaveCount(1)
  await expect(table(page).locator('tbody tr')).toContainText(other)

  await filterBy(page, { from })
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect(table(page).locator('tbody tr', { hasText: held }).locator('td:nth-child(4)')).toHaveText(
      /deferred|ready/,
      { timeout: 1000 },
    )
  }).toPass({ timeout: 20_000 })
  await expect(
    table(page).locator('tbody tr', { hasText: other }).getByRole('button', { name: 'Release' }),
  ).toBeVisible()
  await expect(table(page).locator('tbody tr', { hasText: held }).getByRole('button', { name: 'Release' })).toHaveCount(
    0,
  )
})

test('P-07: the item page of a quarantined item offers Release', async ({ page }) => {
  const from = `${unique('rel')}@release.example`
  const domain = `${unique('d')}.defer.test`
  const { ids } = await enqueue(suite().url, { from, rcpts: [`a@${domain}`], quarantine: 'held by rule z' })
  await openView(page, suite(), `queue/${ids[0]}`)
  await expect(page.getByText('held by rule z')).toBeVisible()
  await page.getByRole('button', { name: 'Release' }).click()
  await page.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByText('Released the item from quarantine. Retrying it now.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Release' })).toHaveCount(0)
  await expect(page.getByText('held by rule z')).toHaveCount(0)
})

test('P-07: the release button and its question are in French', async ({ page }) => {
  const from = `${unique('rel')}@release.example`
  const domain = `${unique('d')}.defer.test`
  await enqueue(suite().url, { from, rcpts: [`a@${domain}`], quarantine: 'held by rule f' })
  await openView(page, suite(), 'queue')
  await page.goto(`${suite().url}/admin/?lang=fr-CA#/queue`)
  const row = page.locator('tbody tr', { hasText: domain })
  await row.getByRole('button', { name: 'Lever la quarantaine' }).click()
  await expect(row).toContainText(
    'Lever la quarantaine de ce message? Une nouvelle tentative de livraison a lieu maintenant.',
  )
})
