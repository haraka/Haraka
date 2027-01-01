import type { Locator, Page } from '@playwright/test'
import { addDomain, expect, OPERATOR, seed, signIn, test } from './fixtures.ts'

const domain = 'data.test'
const NB = '\u00a0'

test.beforeAll(async ({ bed }) => {
  await addDomain(bed, domain)
  await seed(bed, domain)
})

test.beforeEach(async ({ page }) => {
  await signIn(page, OPERATOR)
  await page.goto(`/admin/#/domains/${domain}/dmarc`)
  await expect(page.locator('[data-kpi=messages]')).toBeVisible()
})

const tile = (page: Page, name: string) => page.locator(`[data-kpi=${name}]`)
const sources = (page: Page) => page.getByRole('table', { name: 'Sources', exact: true })
const sourceIps = async (page: Page) =>
  sources(page)
    .locator('tbody th[scope=row]')
    .evaluateAll((cells) => cells.map((c) => c.textContent?.split(' ')[0]))

/** Presses Tab until `target` has the focus: a control that cannot be reached from the keyboard fails here. */
async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press('Tab')
    if (await target.evaluate((el) => el === document.activeElement)) return
  }
  throw new Error(`the keyboard never reached ${target}`)
}

test('AD-DMARC-010: the summary tiles equal the numbers of the reports that were delivered', async ({ page, bed }) => {
  await expect(page.getByRole('button', { name: '30 days', exact: true })).toHaveAttribute('aria-pressed', 'true')
  const api = (await (await bed.operator.raw('GET', `/directory/domains/${domain}/dmarc/summary?days=30`)).json()) as {
    messages: number
    reports: number
    dispositions: Record<string, number>
  }
  expect(api.messages).toBe(160)
  await expect(tile(page, 'messages')).toContainText('160')
  await expect(tile(page, 'messages')).toContainText('2 reports')
  await expect(tile(page, 'aligned')).toContainText('95%')
  await expect(tile(page, 'aligned')).toContainText('152 of 160 messages')
  await expect(tile(page, 'dkim')).toContainText('95%')
  await expect(tile(page, 'spf')).toContainText('87.5%')
  const dispositions = tile(page, 'dispositions')
  await expect(dispositions.getByText('None', { exact: true })).toBeVisible()
  await expect(dispositions).toContainText(
    `None${api.dispositions.none}Quarantine${api.dispositions.quarantine}Reject${api.dispositions.reject}`,
  )
  expect(api.dispositions).toMatchObject({ none: 152, quarantine: 8, reject: 0 })
})

test('AD-DMARC-011: the period selector changes every number and the number of days drawn', async ({ page }) => {
  await page.getByRole('button', { name: '7 days', exact: true }).click()
  await expect(page.getByRole('button', { name: '7 days', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(tile(page, 'messages')).toContainText('120')
  await expect(tile(page, 'messages')).toContainText('1 report')
  await expect(tile(page, 'aligned')).toContainText('93.3%')
  await expect(tile(page, 'spf')).toContainText('83.3%')
  await expect(page.locator('svg.dmarc-chart g[data-day]')).toHaveCount(7)
  await page.getByRole('button', { name: '90 days', exact: true }).click()
  await expect(tile(page, 'messages')).toContainText('160')
  await expect(page.locator('svg.dmarc-chart g[data-day]')).toHaveCount(90)
  await page.getByRole('button', { name: '30 days', exact: true }).click()
  await expect(page.locator('svg.dmarc-chart g[data-day]')).toHaveCount(30)
})

test('AD-DMARC-012: the chart has a title per day and a table with the same numbers', async ({ page }) => {
  const chart = page.getByRole('img', { name: 'Messages per day' })
  await expect(chart).toBeVisible()
  const day = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10)
  await expect(chart.locator(`g[data-day="${day}"] title`)).toHaveText(`${day}: 112 aligned, 8 failing, 0 unknown`)
  await expect(page.getByText('Failing', { exact: true }).first()).toBeVisible()
  await page.getByText('Show as a table').click()
  const row = page.getByRole('table', { name: 'Messages per day' }).getByRole('row', { name: new RegExp(day) })
  await expect(row.getByRole('cell')).toHaveText(['112', '8', '0'])
  const empty = new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10)
  await expect(
    page
      .getByRole('table', { name: 'Messages per day' })
      .getByRole('row', { name: new RegExp(empty) })
      .getByRole('cell'),
  ).toHaveText(['0', '0', '0'])
})

test('AD-DMARC-013: sources: the busiest first, the failing one marked with text, sortable, and a failing-only filter', async ({
  page,
}) => {
  expect(await sourceIps(page)).toEqual(['203.0.113.7', '192.0.2.44', '198.51.100.23'])
  const failing = sources(page).getByRole('row').filter({ hasText: '198.51.100.23' })
  await expect(failing).toContainText('failing')
  await expect(failing.getByRole('cell').nth(0)).toHaveText('8')
  await expect(sources(page).getByRole('row').filter({ hasText: '203.0.113.7' })).not.toContainText('failing')
  await expect(sources(page).getByRole('columnheader', { name: 'Messages' })).toHaveAttribute('aria-sort', 'descending')
  await sources(page).getByRole('button', { name: 'Sort by Failing' }).click()
  expect((await sourceIps(page))[0]).toBe('198.51.100.23')
  await expect(sources(page).getByRole('columnheader', { name: 'Failing' })).toHaveAttribute('aria-sort', 'descending')
  await page.getByLabel('Failing only').check()
  expect(await sourceIps(page)).toEqual(['198.51.100.23'])
  await page.getByLabel('Failing only').uncheck()
  expect(await sourceIps(page)).toHaveLength(3)
  await page.getByRole('button', { name: '7 days', exact: true }).click()
  await expect(sources(page).getByRole('row').filter({ hasText: '203.0.113.7' }).getByRole('cell').first()).toHaveText(
    '100',
  )
})

test('AD-DMARC-014: reports: newest first, with the policy and whether authenticated; one opens with its rows', async ({
  page,
}) => {
  const list = page.getByRole('table', { name: 'Reports', exact: true })
  const rows = list.locator('tbody tr')
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0)).toContainText('google.com')
  await expect(rows.nth(0)).toContainText('p=none')
  await expect(rows.nth(0)).toContainText('120')
  await expect(rows.nth(1)).toContainText('Yahoo')
  await expect(rows.nth(1)).toContainText('40')
  await expect(rows.nth(0)).toContainText(/authenticated/)
  await rows.nth(0).getByRole('link').click()
  await expect(page).toHaveURL(new RegExp(`#/domains/${domain}/dmarc/[^/]+$`))
  await expect(page.getByRole('heading', { level: 2, name: 'Report of google.com' })).toBeVisible()
  const detail = page.getByRole('table', { name: 'Rows of the report' })
  await expect(detail.locator('tbody tr')).toHaveCount(3)
  const quarantined = detail.getByRole('row').filter({ hasText: '198.51.100.23' })
  await expect(quarantined).toContainText('quarantine')
  await expect(quarantined).toContainText('dkim data.test (s1) fail')
  await expect(page.getByText(`g-${domain}`).first()).toBeVisible()
  await page.getByRole('link', { name: 'Back to the reports' }).click()
  await expect(page).toHaveURL(new RegExp(`#/domains/${domain}/dmarc$`))
  await expect(page.locator('[data-kpi=messages]')).toBeVisible()
})

test('AD-DMARC-015: an unknown report id says it is not stored', async ({ page }) => {
  await page.goto(`/admin/#/domains/${domain}/dmarc/nope`)
  await expect(page.getByRole('alert')).toHaveText('This report is not stored.')
})

test('AD-DMARC-016: everything on the page is reachable and usable from the keyboard', async ({ page }) => {
  await page.getByRole('heading', { level: 1 }).focus()
  const week = page.getByRole('button', { name: '7 days', exact: true })
  await tabTo(page, week)
  await page.keyboard.press('Enter')
  await expect(tile(page, 'messages')).toContainText('120')
  await tabTo(page, page.getByText('Show as a table'))
  await page.keyboard.press('Enter')
  await expect(page.getByRole('table', { name: 'Messages per day' })).toBeVisible()
  await tabTo(page, page.getByLabel('Failing only'))
  await page.keyboard.press('Space')
  expect(await sourceIps(page)).toEqual(['198.51.100.23'])
  await tabTo(page, sources(page).getByRole('button', { name: 'Sort by Messages' }))
  await page.keyboard.press('Enter')
  await tabTo(page, page.getByRole('table', { name: 'Reports', exact: true }).getByRole('link').first())
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { level: 2, name: 'Report of google.com' })).toBeVisible()
})

test('AD-DMARC-017: in French the labels, the numbers and the sentences are French', async ({ page }) => {
  await page.goto(`/admin/?lang=fr-CA#/domains/${domain}/dmarc`)
  await expect(page.getByRole('tab', { name: 'DMARC', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('region', { name: 'Rapports DMARC', exact: true })).toBeVisible()
  await expect(tile(page, 'dkim')).toContainText('Alignés DKIM')
  await expect(tile(page, 'dkim')).toContainText(`95${NB}%`)
  await expect(tile(page, 'spf')).toContainText(`87,5${NB}%`)
  await expect(page.getByRole('button', { name: '7 jours', exact: true })).toBeVisible()
  await expect(page.getByRole('table', { name: 'Sources', exact: true })).toBeVisible()
  await expect(page.getByLabel('En échec seulement')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Alertes', exact: true })).toBeVisible()
  await expect(page.getByRole('list', { name: 'Alertes ouvertes' }).getByRole('listitem')).toHaveCount(2)
})
