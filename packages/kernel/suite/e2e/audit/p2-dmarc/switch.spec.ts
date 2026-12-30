import { ACME, addDomain, apiAs, expect, GLOBEX, OPERATOR, seed, signIn, test } from './fixtures.ts'

const card = (page: import('@playwright/test').Page) => page.getByRole('region', { name: 'DMARC reports', exact: true })

test('AD-DMARC-001: the domain page has a Process DMARC reports switch, off until it is saved on, and a link to the page', async ({
  page,
  bed,
}) => {
  const domain = 'switch.test'
  await addDomain(bed, domain, { reports: false })
  await signIn(page, OPERATOR)
  await page.goto(`/admin/#/domains/${domain}`)
  const box = card(page).getByLabel('Process DMARC reports')
  await expect(box).not.toBeChecked()
  await box.check()
  await card(page).getByRole('button', { name: 'Save' }).click()
  await expect(
    page.getByRole('status').filter({ hasText: `Saved the DMARC reports setting of ${domain}` }),
  ).toBeVisible()
  expect((await bed.operator.directory.domain(domain)).dmarcReports).toBe(true)
  await page.reload()
  await expect(card(page).getByLabel('Process DMARC reports')).toBeChecked()
  await card(page).getByLabel('Process DMARC reports').uncheck()
  await card(page).getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await bed.operator.directory.domain(domain)).dmarcReports).toBeUndefined()
  await card(page).getByRole('link', { name: 'Open the DMARC reports' }).click()
  await expect(page).toHaveURL(new RegExp(`#/domains/${domain}/dmarc$`))
  await expect(page.getByRole('heading', { level: 1, name: `DMARC reports of ${domain}` })).toBeVisible()
})

test('AD-DMARC-002: with the domain switch off the page says how to turn it on, and that link leads to the switch', async ({
  page,
  bed,
}) => {
  const domain = 'off.test'
  await addDomain(bed, domain, { reports: false })
  await signIn(page, OPERATOR)
  await page.goto(`/admin/#/domains/${domain}/dmarc`)
  await expect(page.getByText('DMARC reports are off for this domain')).toBeVisible()
  await expect(page.getByText(/Switch on “Process DMARC reports” on the domain page/)).toBeVisible()
  await expect(page.locator('[data-kpi]')).toHaveCount(0)
  await page.getByRole('link', { name: 'Go to the setting' }).click()
  await expect(card(page).getByLabel('Process DMARC reports')).toBeInViewport()
})

test('AD-DMARC-003: on but no report yet, the page names the address in the domain DMARC record', async ({
  page,
  bed,
}) => {
  const domain = 'empty.test'
  await addDomain(bed, domain)
  await bed.operator.onboard.doctor(domain)
  await signIn(page, OPERATOR)
  await page.goto(`/admin/#/domains/${domain}/dmarc`)
  await expect(page.getByText('No report has arrived yet')).toBeVisible()
  await expect(
    page.getByText(`Reports arrive at the address in the domain’s DMARC record: postmaster@${domain}.`),
  ).toBeVisible()
  await expect(page.locator('[data-kpi]')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Alerts' })).toBeVisible()
  await expect(page.getByText('No open alerts.')).toBeVisible()
})

test('AD-DMARC-004: a record without rua= is said to send no reports; with no check yet the page still says where they go', async ({
  page,
  bed,
}) => {
  const bare = 'norua.test'
  await addDomain(bed, bare, { rua: false })
  bed.zone.publish(`_dmarc.${bare}`, 'TXT', 'v=DMARC1; p=none')
  await bed.operator.onboard.doctor(bare)
  const unchecked = 'unchecked.test'
  await addDomain(bed, unchecked)
  await signIn(page, OPERATOR)
  await page.goto(`/admin/#/domains/${bare}/dmarc`)
  await expect(page.getByText('has no rua= address, so no provider sends reports')).toBeVisible()
  await page.goto(`/admin/#/domains/${unchecked}/dmarc`)
  await expect(
    page.getByText('Reports arrive at the address in the domain’s DMARC record.', { exact: false }),
  ).toBeVisible()
})

test('AD-DMARC-005: a tenant admin reads and switches its own domain, and another tenant domain is not there', async ({
  page,
  bed,
}) => {
  const own = 'acme-own.test'
  const other = 'globex-own.test'
  await addDomain(bed, own, { tenant: ACME.tenant, reports: false })
  await addDomain(bed, other, { tenant: GLOBEX.tenant })
  await seed(bed, other)
  await signIn(page, ACME.admin)
  await page.goto(`/admin/#/domains/${own}`)
  await card(page).getByLabel('Process DMARC reports').check()
  await card(page).getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await bed.operator.directory.domain(own)).dmarcReports).toBe(true)
  await card(page).getByRole('link', { name: 'Open the DMARC reports' }).click()
  await expect(page.getByText('No report has arrived yet')).toBeVisible()

  await page.goto(`/admin/#/domains/${other}/dmarc`)
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.locator('[data-kpi]')).toHaveCount(0)
  await expect(page.getByText('google.com')).toHaveCount(0)
  const tenant = await apiAs(bed.url, ACME.admin)
  expect((await tenant.raw('GET', `/directory/domains/${other}/dmarc/summary`)).status).toBe(404)
  expect((await tenant.raw('GET', `/directory/domains/${own}/dmarc/summary`)).status).toBe(200)
})
