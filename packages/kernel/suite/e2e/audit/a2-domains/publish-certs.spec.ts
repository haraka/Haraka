import { evidence, expect, publishAll, route53Domain, test } from './fixtures.ts'

test.use({ auditOptions: { acme: true, ipv4: ['203.0.114.7'], label: 'publish-certs' } })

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
  await expect(row).toContainText('could not reach this server over HTTP on port 80')
  await expect(row).toContainText('The server tries again at')
  await expect(row.getByText('fetching the challenge failed')).toBeHidden()
  await row.getByText('Details', { exact: true }).click()
  await expect(row.getByText('fetching the challenge failed')).toBeVisible()
  // every record is visible: the wait ends, and the failed certificates stay listed with their reason
  await expect(wait.locator(`tr[data-certificate="mta-sts.${domain}"]`)).toHaveAttribute('data-state', 'failed')
  await expect(wait.locator(`tr[data-certificate="autodiscover.${domain}"]`)).toHaveAttribute('data-state', 'failed')
  await evidence(page, 'a2-domains-obs-wait-failed-certificates')
})
