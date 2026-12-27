import type { Page } from '@playwright/test'
import { evidence, expect, OPERATOR, publish, signIn, test, unique, zoneRecords } from './fixtures.ts'
import { ROUTE53_KEY } from './support/suite.ts'

test.use({ auditOptions: { acme: true, ipv4: ['203.0.114.7'], label: 'publish-certs' } })

const card = (page: Page) => page.getByRole('region', { name: 'Publish DNS records' })

async function publishAll(page: Page, domain: string) {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/domains/${domain}`)
  await card(page).getByLabel('Access key ID').fill(ROUTE53_KEY.accessKeyId)
  await card(page).getByLabel('Secret access key').fill(ROUTE53_KEY.secretAccessKey)
  await card(page).getByRole('button', { name: 'Save credentials' }).click()
  await card(page).getByRole('button', { name: 'Preview changes' }).click()
  await card(page)
    .getByRole('button', { name: /^Apply \d+ changes?$/ })
    .click()
  return page.getByRole('dialog', { name: 'Publishing DNS records' })
}

async function route53Domain(suite: import('./support/suite.ts').AuditSuite, operator: import('./fixtures.ts').Api) {
  const domain = `${unique('cert')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await operator.onboard.generateDkim(domain, 'ed25519-sha256')
  await publish(suite, zoneRecords(domain, 'ns-7.awsdns-07.com'))
  expect((await operator.raw('DELETE', `/onboard/domains/${domain}/publish/credentials`)).status).toBe(204)
  const zone = { id: `Z${unique('')}`.toUpperCase(), name: domain, sets: [] }
  expect((await fetch(`${suite.url}/__test/route53`, { method: 'POST', body: JSON.stringify(zone) })).ok).toBe(true)
  return domain
}

test('AD-DNS-015: after a publish the wait lists a certificate for each client host and ends when they are issued', async ({
  page,
  operator,
  suite,
}) => {
  const domain = await route53Domain(suite, operator)
  const wait = await publishAll(page, domain)
  for (const host of ['mta-sts', 'autoconfig', 'autodiscover']) {
    const row = wait.locator(`tr[data-certificate="${host}.${domain}"]`)
    await expect(row).toBeVisible()
    await expect(row.getByRole('rowheader')).toContainText(`Certificate ${host}.${domain}`)
  }
  for (const host of ['mta-sts', 'autoconfig', 'autodiscover'])
    await expect(wait.locator(`tr[data-certificate="${host}.${domain}"]`)).toHaveAttribute('data-state', 'issued', {
      timeout: 30_000,
    })
  await expect(
    wait.locator(`tr[data-certificate="mta-sts.${domain}"]`).getByText('Issued', { exact: true }),
  ).toBeVisible()
  await expect(wait).toContainText('Every record is published and visible')
  await wait.getByRole('button', { name: 'Done' }).click()
  expect((await operator.onboard.certificates()).certificates.some((c) => c.names.includes(`mta-sts.${domain}`))).toBe(
    true,
  )
})

test('AD-DNS-015: a client host the CA cannot reach shows Failed with the reason (the wait still says every record is visible)', async ({
  page,
  operator,
  suite,
}) => {
  const domain = await route53Domain(suite, operator)
  suite.unreachable.add(`autoconfig.${domain}`)
  suite.unreachable.add(`mta-sts.${domain}`)
  suite.unreachable.add(`autodiscover.${domain}`)
  const wait = await publishAll(page, domain)
  const row = wait.locator(`tr[data-certificate="autoconfig.${domain}"]`)
  await expect(row).toHaveAttribute('data-state', 'failed', { timeout: 30_000 })
  await expect(row.getByText('Failed', { exact: true })).toBeVisible()
  await expect(row).toContainText('fetching the challenge failed')
  // every record is visible: the wait ends, and the failed certificates stay listed with their reason
  await expect(wait.locator(`tr[data-certificate="mta-sts.${domain}"]`)).toHaveAttribute('data-state', 'failed')
  await expect(wait.locator(`tr[data-certificate="autodiscover.${domain}"]`)).toHaveAttribute('data-state', 'failed')
  await evidence(page, 'a2-domains-obs-wait-failed-certificates')
})
