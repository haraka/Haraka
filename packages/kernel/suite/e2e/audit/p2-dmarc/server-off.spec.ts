import { addDomain, expect, OPERATOR, signIn, test } from './fixtures.ts'

test.use({ bedOptions: { enabled: false } })

test('AD-DMARC-006: while the server switch is off, the card and the page say that no report is read', async ({
  page,
  bed,
}) => {
  const domain = 'serveroff.test'
  await addDomain(bed, domain)
  await signIn(page, OPERATOR)
  await page.goto(`/admin/#/domains/${domain}`)
  const card = page.getByRole('region', { name: 'DMARC reports', exact: true })
  await expect(card.getByLabel('Process DMARC reports')).toBeChecked()
  await expect(card).toContainText('enabled = true in dmarc_reports.ini')
  await card.getByRole('link', { name: 'Open the DMARC reports' }).click()
  await expect(page.getByText('The server does not read DMARC reports')).toBeVisible()
  await expect(page.locator('[data-kpi]')).toHaveCount(0)
  await expect(page.getByText('No report has arrived yet')).toHaveCount(0)
})

test('AD-DMARC-007: with no open alert the dashboard shows no DMARC marker', async ({ page, bed }) => {
  await addDomain(bed, 'quiet.test')
  await signIn(page, OPERATOR)
  await page.goto('/admin/#/dashboard')
  await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible()
  await expect(page.locator('.kpi-strip')).toBeVisible()
  await expect(page.locator('.dmarc-marker')).toHaveCount(0)
})
