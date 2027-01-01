import { addDomain, ACME, expect, OPERATOR, seed, signIn, test } from './fixtures.ts'

const NB = '\u00a0'

// the dashboard counts the alerts of every domain here
test.describe.configure({ mode: 'serial' })

test('AD-DMARC-020: the alerts panel words each open alert, and acknowledging one keeps it listed as acknowledged', async ({
  page,
  bed,
}) => {
  const domain = 'alerts.test'
  await addDomain(bed, domain)
  await seed(bed, domain)
  await signIn(page, OPERATOR)
  await page.goto(`/admin/#/domains/${domain}/dmarc`)
  const list = page.getByRole('list', { name: 'Open alerts' })
  await expect(list.getByRole('listitem')).toHaveCount(2)
  await expect(list.locator('[data-alert=failing-source]')).toContainText(
    '198.51.100.23: 8 messages in the last 7 days failed DMARC alignment, and this address never passed.',
  )
  await expect(list.locator('[data-alert=enforcement]')).toContainText(
    '8 messages in the last 7 days were quarantined or rejected because of the DMARC policy.',
  )
  await expect(list.locator('[data-alert=enforcement]')).toContainText('Warning')
  const ack = list.locator('[data-alert=enforcement]').getByRole('button', { name: /^Acknowledge: / })
  await ack.click()
  await expect(list.locator('[data-alert=enforcement]')).toContainText('Acknowledged')
  await expect(ack).toHaveCount(0)
  await expect(
    list.locator('[data-alert=failing-source]').getByRole('button', { name: /^Acknowledge: / }),
  ).toBeVisible()
  const open = (await (await bed.operator.raw('GET', `/directory/domains/${domain}/dmarc/alerts?open=1`)).json()) as {
    items: { kind: string; ackedAt: number | null }[]
  }
  expect(open.items.find((a) => a.kind === 'enforcement')?.ackedAt).not.toBeNull()
})

test('AD-DMARC-021: the dashboard marker counts the open alerts nobody acknowledged and opens the first domain', async ({
  page,
  bed,
}) => {
  const domain = 'marker.test'
  await addDomain(bed, domain)
  await seed(bed, domain)
  await signIn(page, OPERATOR)
  await page.goto('/admin/#/dashboard')
  const marker = page.getByRole('link', { name: /open DMARC alerts?$/ })
  await expect(marker).toBeVisible()
  const count = Number((await marker.getAttribute('aria-label'))?.split(' ')[0])
  expect(count).toBeGreaterThanOrEqual(2)
  await expect(marker).toContainText(`DMARC${count}`)
  await marker.click()
  await expect(page).toHaveURL(/#\/domains\/[^/]+\/dmarc$/)
  const here = decodeURIComponent(new URL(page.url()).hash.split('/')[2] ?? '')
  const open = (await (await bed.operator.raw('GET', '/directory/dmarc/alerts?open=1')).json()) as {
    items: { domain: string }[]
  }
  expect(here).toBe(open.items[0]?.domain)
  await expect(page.getByRole('heading', { level: 1, name: here })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'DMARC', exact: true })).toHaveAttribute('aria-selected', 'true')
})

test('AD-DMARC-022: the marker is gone once every alert is acknowledged', async ({ page, bed }) => {
  const op = bed.operator
  for (const d of ['marker.test', 'alerts.test']) {
    const alerts = (await (await op.raw('GET', `/directory/domains/${d}/dmarc/alerts?open=1`)).json()) as {
      items: { id: string }[]
    }
    for (const a of alerts.items) await op.raw('POST', `/directory/domains/${d}/dmarc/alerts/${a.id}/ack`)
  }
  await signIn(page, OPERATOR)
  await page.goto('/admin/#/dashboard')
  await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible()
  await expect(page.locator('.dmarc-marker')).toHaveCount(0)
})

test('AD-DMARC-023: French wording of the alerts and the marker, with the typography of the language', async ({
  page,
  bed,
}) => {
  const domain = 'alertes.test'
  await addDomain(bed, domain)
  await seed(bed, domain)
  await signIn(page, OPERATOR, 'fr-CA')
  await page.goto(`/admin/?lang=fr-CA#/domains/${domain}/dmarc`)
  const list = page.getByRole('list', { name: 'Alertes ouvertes' })
  await expect(list.locator('[data-alert=failing-source]')).toContainText(
    `198.51.100.23${NB}: 8 messages des 7 derniers jours ont échoué à l’alignement DMARC`,
  )
  await expect(list.getByRole('button', { name: /^Prendre en compte/ }).first()).toBeVisible()
  await page.goto('/admin/?lang=fr-CA#/dashboard')
  await expect(page.getByRole('link', { name: /alertes? DMARC ouvertes?$/ })).toBeVisible()
})

test('AD-DMARC-024: a tenant admin sees the alerts of its own domain in the panel', async ({ page, bed }) => {
  const own = 'acme-alerts.test'
  await addDomain(bed, own, { tenant: ACME.tenant })
  await seed(bed, own)
  await signIn(page, ACME.admin)
  await page.goto(`/admin/#/domains/${own}/dmarc`)
  await expect(page.getByRole('list', { name: 'Open alerts' }).getByRole('listitem')).toHaveCount(2)
})
