import { expect } from '@playwright/test'
import { openView, operatorApiAt, serverTest, unique } from './support/ops.ts'

const { test, suite } = serverTest({})

test("P-13: an operator changes a domain's tenant from its page, and back to none", async ({ page }) => {
  const { directory } = await operatorApiAt(suite().url)
  const [name, tenant] = [`${unique('d')}.example.org`, unique('ten')]
  await directory.putTenant({ id: tenant, name: 'Moved to' })
  await directory.putDomain({ name, tenant: null, kind: 'local' })
  await openView(page, suite(), `domains/${name}`)
  const card = page.getByRole('region', { name: 'Tenant', exact: true })
  await expect(card.getByLabel('Tenant')).toHaveValue('')
  await card.getByLabel('Tenant').selectOption(tenant)
  await card.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Saved the tenant of ${name}` })).toBeVisible()
  await expect(page.getByText(`Tenant: ${tenant}`)).toBeVisible()
  expect((await directory.domain(name)).tenant).toBe(tenant)
  await card.getByLabel('Tenant').selectOption('')
  await card.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByText('Tenant: none')).toBeVisible()
  expect((await directory.domain(name)).tenant).toBeNull()
})
