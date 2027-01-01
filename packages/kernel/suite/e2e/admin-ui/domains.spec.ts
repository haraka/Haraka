import { expect, test } from '@playwright/test'
import { reverseName } from '#onboard'
import { ME, SERVER_IP } from '../../test/admin-ui/support/server.ts'
import { nav, OPERATOR, operatorApi, publish, signIn, unique, watchErrors } from './support.ts'

test.beforeEach(async ({ page }) => signIn(page, OPERATOR.username, OPERATOR.password))

test('add a domain and walk the onboarding wizard through the DNS check', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const errors = watchErrors(page)
  const domain = `${unique('wiz')}.test`
  await nav(page).getByRole('link', { name: 'Domains' }).click()
  await page.getByRole('link', { name: 'Add domain' }).click()
  const steps = page.getByRole('list', { name: 'Setup steps' })
  await expect(steps.locator('[aria-current=step]')).toHaveText('Domain')
  await page.getByLabel('Domain name').fill('not a domain')
  await page.getByRole('button', { name: 'Create domain' }).click()
  await expect(page.getByRole('alert')).toContainText('not a valid domain')
  await page.getByLabel('Domain name').fill(domain)
  await page.getByRole('button', { name: 'Create domain' }).click()
  await expect(steps.locator('[aria-current=step]')).toHaveText('DKIM key')
  await expect(page).toHaveURL(new RegExp(`#/domains/${domain}/setup$`))
  await page.getByRole('button', { name: 'Next: DNS records' }).click()
  await expect(page.getByRole('alert')).toContainText('DKIM key first')
  await page.getByLabel('Algorithm').selectOption('ed25519-sha256')
  await page.getByRole('button', { name: 'Generate DKIM key' }).click()
  await expect(page.getByRole('list', { name: 'DKIM keys' })).toContainText('active')
  await page.getByRole('button', { name: 'Next: DNS records' }).click()
  await expect(steps.locator('[aria-current=step]')).toHaveText('DNS records')
  const records = page.getByRole('table', { name: 'DNS records to publish' })
  const mx = records.locator('[data-record=mx]')
  await expect(mx).toContainText(`10 ${ME}`)
  await mx.getByRole('button', { name: 'Copy MX value' }).click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`10 ${ME}`)
  await page.getByRole('button', { name: 'Copy all records as a zone file' }).click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(`${domain}. 3600 IN MX 10 ${ME}.`)

  await page.getByRole('button', { name: 'Next: check DNS' }).click()
  await expect(steps.locator('[aria-current=step]')).toHaveText('DNS check')
  const check = page.getByRole('table', { name: 'DNS check' })
  await expect(check.locator('[data-check=mx]')).toHaveAttribute('data-status', 'missing')
  await expect(page.getByRole('button', { name: 'Finish anyway' })).toBeVisible()

  // publish what the records step listed, then re-check
  const recs = await page.evaluate(async (d) => {
    const r = await fetch(`/api/v1/onboard/domains/${d}/records`)
    return ((await r.json()) as { records: { name: string; type: string; value: string }[] }).records
  }, domain)
  await publish([...recs, { name: reverseName(SERVER_IP), type: 'PTR', value: ME }])
  await page.getByRole('button', { name: 'Re-check' }).click()
  await expect(check.locator('[data-check=mx]')).toHaveAttribute('data-status', 'ok')
  await expect(page.getByRole('status').filter({ hasText: 'All required records are right' })).toBeVisible()
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(steps.locator('[aria-current=step]')).toHaveText('Done')
  await page.getByRole('link', { name: 'Domain page' }).click()
  await expect(page.getByRole('heading', { level: 1, name: domain })).toBeVisible()
  expect(errors).toEqual([])
})

test('DKIM rotation: generate pending, activation refused until published, activate, the retired key is kept', async ({
  page,
}) => {
  const domain = `${unique('rot')}.test`
  // activation asks the zone's name servers, so the zone must exist
  await publish([{ name: domain, type: 'SOA', value: 'ns1.example.test hostmaster.example.test 1 900' }])
  await page.goto('/admin/#/domains/new')
  await page.getByLabel('Domain name').fill(domain)
  await page.getByRole('button', { name: 'Create domain' }).click()
  await page.getByRole('button', { name: 'Generate DKIM key' }).click()
  await expect(page.getByRole('list', { name: 'DKIM keys' })).toContainText('active')
  await page.goto(`/admin/#/domains/${domain}/dns`)
  const keys = page.getByRole('table', { name: 'DKIM keys' })
  await expect(keys.locator('tbody tr')).toHaveCount(1)
  const first = (await keys.locator('tbody tr').getAttribute('data-selector')) as string
  await page.getByRole('button', { name: 'Generate new key (pending)' }).click()
  await expect(keys.locator('tbody tr')).toHaveCount(2)
  const pending = keys.locator('tr[data-state=pending]')
  const second = (await pending.getAttribute('data-selector')) as string
  await pending.getByRole('button', { name: 'Activate' }).click()
  await expect(page.getByRole('alert')).toContainText('not visible in DNS')
  await expect(page.getByRole('button', { name: `Activate ${second} anyway` })).toBeVisible()
  // the domain page's records include the pending key; publish it and activate again
  const record = await page.evaluate(
    async ([d, s]) => {
      const r = await fetch(`/api/v1/onboard/domains/${d}/dkim`)
      return (
        (await r.json()) as { keys: { selector: string; record: { name: string; type: string; value: string } }[] }
      ).keys.find((k) => k.selector === s)?.record
    },
    [domain, second],
  )
  expect(record).toBeTruthy()
  await publish([record as { name: string; type: string; value: string }])
  await pending.getByRole('button', { name: 'Activate' }).click()
  await expect(keys.locator(`tr[data-selector="${second}"]`)).toHaveAttribute('data-state', 'active')
  const retired = keys.locator(`tr[data-selector="${first}"]`)
  await expect(retired).toHaveAttribute('data-state', 'retired')
  // mail signed with the retired key may still be verified: it stays, with its record, for retire_after
  await expect(retired).toContainText('kept until')
  await expect(retired.getByRole('button', { name: 'Delete' })).toHaveCount(0)

  await page.getByRole('button', { name: 'Check DNS' }).click()
  await expect(page.getByRole('table', { name: 'DNS check' })).toBeVisible()

  await page.getByRole('link', { name: '← All domains' }).click()
  const row = page.getByRole('row').filter({ hasText: domain })
  await row.getByRole('button', { name: 'Delete' }).click()
  await row.getByRole('button', { name: 'Cancel' }).click()
  await row.getByRole('button', { name: 'Delete' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('table', { name: 'Domains' })).not.toContainText(domain)
})

test('certificates: ordering reports that ACME is off', async ({ page }) => {
  await page.getByRole('link', { name: 'Certificates' }).click()
  await expect(page.getByText('No certificates issued')).toBeVisible()
  await page.getByLabel('Host names').fill('mail.admin.test')
  await page.getByRole('button', { name: 'Order certificate' }).click()
  await expect(page.getByRole('alert')).toContainText('ACME is not enabled')
})

test("a domain's subaddress separators: its own, none, then the server default again", async ({ page }) => {
  const errors = watchErrors(page)
  const domain = `${unique('sep')}.test`
  const { directory } = await operatorApi()
  await directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  await page.goto(`/admin/#/domains/${domain}`)
  const card = page.getByRole('region', { name: 'Subaddresses' })
  const field = card.getByLabel('Subaddress separators')
  const unset = card.getByLabel('Unset (server default)')
  await expect(card).toContainText('matt+news@ and matt-news@ reach matt@')
  await expect(unset).toBeChecked()
  await expect(field).toBeDisabled()
  await unset.uncheck()
  await field.fill('+#')
  await card.getByRole('button', { name: 'Save' }).click()
  await expect(card.getByRole('alert')).toContainText('separators must be some of +-_=.')
  await field.fill('+-')
  await card.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await directory.domain(domain)).separators).toBe('+-')
  await field.fill('')
  await card.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await directory.domain(domain)).separators).toBe('')
  await unset.check()
  await card.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await directory.domain(domain)).separators).toBeUndefined()
  expect(errors).toEqual([])
})
