import type { Page } from '@playwright/test'
import { expect, OPERATOR, signIn, test } from './fixtures.ts'

const orders = (page: Page) => page.getByRole('region', { name: 'ACME orders' })
const installed = (page: Page) => page.getByRole('region', { name: 'Installed' })
const form = (page: Page) => page.getByRole('region', { name: 'Order a certificate (ACME HTTP-01)' })

async function order(page: Page, names: string) {
  await form(page).getByLabel('Host names (space or comma separated)').fill(names)
  await form(page).getByRole('button', { name: 'Order certificate' }).click()
}

test.use({ auditOptions: { label: 'no-acme' }, expectedErrors: { patterns: [/http 503/, /status of 503/] } })

test('AD-CERT-001 / AD-CERT-003: no certificates through the admin API says where the listeners get theirs; ordering says ACME is off', async ({
  page,
}) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto('/admin/#/certificates')
  await expect(installed(page)).toContainText('No certificates issued through the admin API.')
  await expect(installed(page)).toContainText('Listeners use the files in tls.ini.')
  await expect(orders(page)).toContainText('No orders.')
  await order(page, 'mail.admin.test')
  await expect(page.getByRole('alert')).toContainText('ACME is not enabled')
  await expect(page.getByRole('alert')).toContainText('[acme] enabled=true')
})
