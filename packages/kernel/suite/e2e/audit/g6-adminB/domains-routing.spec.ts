import { expect, type Page } from '@playwright/test'
import { sendMail } from '../../../test/admin-ui/support/smtp.ts'
import { messagesOf, newAccount, openView, operatorApiAt, serverTest, unique } from '../a4-ops/support/ops.ts'

const { test, suite } = serverTest({})

const domainsTable = (page: Page) => page.getByRole('table', { name: 'Domains' })

async function addDomain(page: Page, f: { name: string; kind?: string; aliasOf?: string }) {
  await page.goto(`${suite().url}/admin/#/domains`)
  await page.goto(`${suite().url}/admin/#/domains/new`)
  await page.getByLabel('Domain name').fill(f.name)
  if (f.kind) await page.getByLabel('Kind').selectOption(f.kind)
  if (f.aliasOf) await page.getByLabel('Alias of').fill(f.aliasOf)
  await page.getByRole('button', { name: 'Create domain' }).click()
}

const stored = async (name: string) => (await operatorApiAt(suite().url)).directory.domain(name)

test('P-06: a relay domain is added from the Add domain page and listed as relay', async ({ page }) => {
  const name = `${unique('relay')}.example`
  await openView(page, suite(), 'domains')
  await addDomain(page, { name, kind: 'relay' })
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible()
  await expect(page.getByRole('status').filter({ hasText: `Added the domain ${name}` })).toBeVisible()
  expect(await stored(name)).toMatchObject({ name, kind: 'relay' })
  await page.goto(`${suite().url}/admin/#/domains`)
  await expect(domainsTable(page).locator('tr', { hasText: name }).locator('td').nth(0)).toHaveText('relay')
})

test('P-06: an alias domain names the domain it delivers to, and a bad or taken name says so', async ({ page }) => {
  const name = `${unique('alias')}.example`
  await openView(page, suite(), 'domains')
  await addDomain(page, { name, kind: 'alias', aliasOf: 'admin.test' })
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible()
  expect(await stored(name)).toMatchObject({ kind: 'alias', aliasOf: 'admin.test' })
  await page.goto(`${suite().url}/admin/#/domains`)
  await expect(domainsTable(page).locator('tr', { hasText: name }).locator('td').nth(0)).toHaveText(
    'alias of admin.test',
  )

  await addDomain(page, { name: `${unique('bad')}.example`, kind: 'alias', aliasOf: 'not a domain' })
  await expect(page.getByRole('alert')).toContainText('not a domain is not a valid domain name.')
  await addDomain(page, { name, kind: 'relay' })
  await expect(page.getByRole('alert')).toContainText(`${name} already exists.`)
  expect(await stored(name)).toMatchObject({ kind: 'alias' })
})

test('P-06: the domain page changes a domain between local, relay and alias', async ({ page }) => {
  const name = `${unique('kind')}.example`
  await (await operatorApiAt(suite().url)).directory.putDomain({ name, tenant: null, kind: 'local' })
  await openView(page, suite(), `domains/${name}`)
  const card = page.getByRole('region', { name: 'Mail handling' })
  await card.getByLabel('Kind').selectOption('alias')
  await card.getByLabel('Alias of').fill('admin.test')
  await card.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Saved the mail handling of ${name}` })).toBeVisible()
  expect(await stored(name)).toMatchObject({ kind: 'alias', aliasOf: 'admin.test' })
  await expect(page.getByRole('region', { name: 'Catch-all' })).toHaveCount(0)

  await card.getByLabel('Kind').selectOption('relay')
  await card.getByRole('button', { name: 'Save' }).click()
  await expect(async () => expect((await stored(name)).kind).toBe('relay')).toPass()
  expect((await stored(name)).aliasOf).toBeUndefined()
  await card.getByLabel('Kind').selectOption('local')
  await card.getByRole('button', { name: 'Save' }).click()
  await expect(async () => expect((await stored(name)).kind).toBe('local')).toPass()
  await expect(page.getByRole('region', { name: 'Catch-all' })).toBeVisible()
})

test('P-06: a catch-all account is set, receives mail for any address of the domain, and is cleared', async ({
  page,
}) => {
  const name = `${unique('catch')}.example`
  await (await operatorApiAt(suite().url)).directory.putDomain({ name, tenant: null, kind: 'local' })
  const account = await newAccount(suite().url, 'ca')
  await openView(page, suite(), `domains/${name}`)
  const card = page.getByRole('region', { name: 'Catch-all' })
  await expect(card.getByRole('button', { name: 'Clear' })).toHaveCount(0)

  await card.getByLabel('Catch-all account (login or address)').fill(`nobody-${unique('x')}@admin.test`)
  await card.getByRole('button', { name: 'Save' }).click()
  await expect(card.getByRole('alert')).toContainText('No account has the address')

  await card.getByLabel('Catch-all account (login or address)').fill(account.name)
  await card.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Saved the catch-all of ${name}` })).toBeVisible()
  await expect(page.getByText(`Catch-all: ${account.name}`)).toBeVisible()
  const subject = unique('caught')
  await sendMail({ port: suite().smtp.mx, from: 'someone@elsewhere.test', to: [`whoever@${name}`], subject })
  await expect(async () => expect((await messagesOf(suite(), account.name)).join()).toContain(subject)).toPass()

  await card.getByRole('button', { name: 'Clear' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Cleared the catch-all of ${name}` })).toBeVisible()
  await expect(page.getByText('Catch-all:')).toHaveCount(0)
  expect((await stored(name)).catchAll).toBeUndefined()
  await expect(
    sendMail({ port: suite().smtp.mx, from: 'someone@elsewhere.test', to: [`whoever@${name}`] }),
  ).rejects.toThrow(/RCPT/)
})

test('P-06: the new controls are in French', async ({ page }) => {
  const name = `${unique('fr')}.example`
  await (await operatorApiAt(suite().url)).directory.putDomain({ name, tenant: null, kind: 'local' })
  await openView(page, suite(), 'domains')
  await page.goto(`${suite().url}/admin/?lang=fr-CA#/domains/${name}`)
  await expect(page.getByRole('region', { name: 'Traitement du courrier' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Adresse fourre-tout' })).toBeVisible()
  await page.getByRole('region', { name: 'Traitement du courrier' }).getByLabel('Type').selectOption('alias')
  await expect(page.getByLabel('Alias du domaine')).toBeVisible()
  await page.goto(`${suite().url}/admin/?lang=fr-CA#/domains/new`)
  await expect(page.getByLabel('Type')).toContainText('Relais\u00a0: le courrier du domaine est accepté puis transmis')
})
