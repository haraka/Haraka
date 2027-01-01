import type { Page } from '@playwright/test'
import { expectFits, fitProblems, measureFit } from '../../support/fit.ts'
import { addDomain, expect, OPERATOR, seed, signIn, test } from './fixtures.ts'

const domain = 'phone.test'

test.beforeAll(async ({ bed }) => {
  await addDomain(bed, domain)
  await seed(bed, domain)
})

/** The page never scrolls sideways and no control or heading is cut. */
async function fits(page: Page, where: string) {
  expectFits(fitProblems(await measureFit(page)).map((p) => `${where}: ${p}`))
}

for (const lang of ['en', 'fr-CA'] as const) {
  test(`AD-DMARC-030 (phone, ${lang}): the DMARC page, its alerts, tables and one report fit the screen`, async ({
    page,
    bed,
  }) => {
    await addDomain(bed, 'switch-phone.test', { reports: false })
    await signIn(page, OPERATOR, lang)
    await page.goto(`/admin/?lang=${lang}#/domains/${domain}/dmarc`)
    await expect(page.locator('[data-kpi=messages]')).toBeVisible()
    await expect(page.locator('svg.dmarc-chart')).toBeVisible()
    await fits(page, 'overview')
    await page.locator('details.dmarc-days > summary').tap()
    await fits(page, 'days table')
    const period = page.locator('.period button').nth(0)
    expect((await period.boundingBox())?.height).toBeGreaterThanOrEqual(44)
    await period.tap()
    await fits(page, '7 days')
    await page.locator('table tbody tr a').first().tap()
    await expect(page.locator('table[aria-label]').first()).toBeVisible()
    await fits(page, 'report')
    await page.goto(`/admin/?lang=${lang}#/domains/switch-phone.test/dmarc`)
    await expect(page.locator('[data-state=off]')).toBeVisible()
    await fits(page, 'off')
    await page.goto(`/admin/?lang=${lang}#/domains/${domain}`)
    await expect(page.getByRole('tab', { name: 'DMARC', exact: true })).toBeVisible()
    await fits(page, 'domain tabs')
    await page.getByRole('tab', { name: 'DMARC', exact: true }).tap()
    await expect(page.locator('#card-dmarc')).toBeVisible()
    await fits(page, 'domain card')
  })
}

test('AD-DMARC-031 (phone): the dashboard marker fits and is a touch target', async ({ page }) => {
  await signIn(page, OPERATOR, 'fr-CA')
  await page.goto('/admin/?lang=fr-CA#/dashboard')
  const marker = page.locator('.dmarc-marker')
  await expect(marker).toBeVisible()
  expect((await marker.boundingBox())?.height).toBeGreaterThanOrEqual(44)
  await fits(page, 'dashboard')
})
