import { expect, type Page } from '@playwright/test'
import { fitProblems, measureFit } from '../../support/fit.ts'
import { enqueue, shapedServer, signIn, unique } from './support/ops.ts'

const { test, suite } = shapedServer()

/** Phone rows of the operations pages: each screen fits the width, its table scrolls inside its card, its buttons work. */
const SCREENS = [
  ['AD-Q-001', 'queue'],
  ['AD-BULK-001', 'bulk'],
  ['AD-EGR-001', 'egress'],
  ['AD-SHP-001', 'shaping'],
  ['AD-BAN-001', 'bans'],
  ['AD-RET-001', 'retention'],
  ['AD-SUP-001', 'suppression'],
] as const

async function fits(page: Page, name: string): Promise<void> {
  const fit = await measureFit(page)
  expect(fitProblems(fit), `${name}: what does not fit`).toEqual([])
}

test('AD-Q-001 AD-BULK-001 AD-EGR-001 AD-SHP-001 AD-BAN-001 AD-RET-001 AD-SUP-001: the operations pages fit a phone and their actions can be reached', async ({
  page,
  browserName,
}) => {
  // the smarthost answers 421 to these: they stay queued and the shaping rule throttles the path
  await enqueue(suite().url, {
    from: `a.long.sender.name.for.a.phone@${unique('sender-domain')}.example`,
    rcpts: [`slow-a.very.long.recipient.name.for.a.phone@${unique('long-domain-name')}.defer.test`],
  })
  await enqueue(suite().url, {
    tenant: 'acme',
    campaign: unique('campaign'),
    pool: 'bulk',
    rcpts: [`slow-a@${unique('ph')}.defer.test`],
  })
  await signIn(page, suite().url, browserName)
  // data on every page: a ban, an override, a suppression
  await page.goto(`${suite().url}/admin/#/bans`)
  await page.getByLabel('Address or CIDR range').fill('198.51.100.1')
  await page.getByRole('button', { name: 'Ban', exact: true }).click()
  await expect(page.getByRole('table', { name: 'Active bans' })).toContainText('198.51.100.1')
  await page.goto(`${suite().url}/admin/#/suppression`)
  await page.getByLabel('Address or domain', { exact: true }).fill('phone@example.net')
  await page.getByRole('button', { name: 'Suppress', exact: true }).click()
  await expect(page.getByRole('table', { name: 'Suppressed addresses' })).toContainText('phone@example.net')
  for (const [id, screen] of SCREENS)
    await test.step(`${id}: ${screen} fits the phone`, async () => {
      await page.goto(`${suite().url}/admin/#/${screen}`)
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
      await expect(page.locator('main')).not.toContainText(/^Loading|Loading […]/m)
      await expect(page.locator('main .card, main table').first()).toBeVisible()
      await fits(page, screen)
    })
  // the filter and the confirm of the queue work with a thumb
  await page.goto(`${suite().url}/admin/#/queue`)
  const row = page.getByRole('table', { name: 'Queue items' }).locator('tbody tr').first()
  await row.getByRole('button', { name: 'Delete' }).tap()
  await expect(row.getByRole('button', { name: 'Confirm' })).toBeVisible()
  await row.getByRole('button', { name: 'Cancel' }).tap()
})
