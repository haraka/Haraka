import { adminSignIn, expect, IDN, knownBug, test } from './fixtures.ts'
import { OPERATOR } from '../../../test/idn/support/bed.ts'

/** Area A in the admin app: registering and showing an IDN domain. */

test.beforeEach(async ({ page }) => {
  await adminSignIn(page, OPERATOR)
})

const domainNames = async (bed: { operator: { raw: (m: string, p: string) => Promise<Response> } }) =>
  ((await (await bed.operator.raw('GET', '/directory/domains')).json()) as { items: { name: string }[] }).items.map(
    (d) => d.name,
  )

async function addDomain(page: import('@playwright/test').Page, name: string): Promise<void> {
  await page.goto('/admin/#/domains/new')
  await page.getByLabel('Domain name').fill(name)
  await page.getByRole('button', { name: 'Create domain' }).click()
}

test('AD-IDN-001: the wizard creates a domain typed as its A-label and goes on to its setup', async ({ page, bed }) => {
  const name = 'xn--mnchen-3ya.example'
  await addDomain(page, name)
  await expect(page).toHaveURL(new RegExp(`#/domains/${name}/setup$`))
  expect(await domainNames(bed)).toContain(name)
})

for (const [label, typed] of [
  ['the U-label', 'bücher2.example'],
  ['the upper-case U-label', 'BÜCHER3.example'],
  ['the NFD U-label', 'bu\u0308cher4.example'],
  ['a CJK domain', '例え.テスト'],
  ['an Arabic domain', 'مثال.إختبار'],
] as const) {
  test(`AD-IDN-002: the wizard creates a domain typed as ${label} and stores its A-label`, async ({ page, bed }) => {
    knownBug('IDN-DOM-1', 'the wizard answers "<name> is not a valid domain name" for a valid U-label domain')
    await addDomain(page, typed)
    const a = new URL(`http://${typed}`).hostname
    await expect(page).toHaveURL(new RegExp(`#/domains/${a}/setup$`))
    expect(await domainNames(bed)).toContain(a)
  })
}

test('AD-IDN-003: the wizard refuses a space, a 64-octet label and a trailing hyphen pair, and creates nothing', async ({
  page,
  bed,
}) => {
  const before = await domainNames(bed)
  for (const bad of ['ex ample.com', `${'a'.repeat(64)}.example`, 'xn--zz--.example']) {
    await addDomain(page, bad)
    await expect(page.getByRole('alert')).toContainText('is not a valid domain name')
    await expect(page).toHaveURL(/#\/domains\/new$/)
  }
  expect(await domainNames(bed)).toEqual(before)
})

test('AD-IDN-004: the wizard refuses an xn-- label that is not valid Punycode', async ({ page, bed }) => {
  knownBug('IDN-DOM-4', 'xn--a.example is accepted and stored although it does not decode')
  await addDomain(page, 'xn--a.example')
  await expect(page.getByRole('alert')).toBeVisible()
  expect(await domainNames(bed)).not.toContain('xn--a.example')
})

test('AD-IDN-005: the domain list names an IDN domain by its U-label', async ({ page }) => {
  knownBug('IDN-UI-1', 'the Domains list shows only the A-label xn--bcher-kva.example')
  await page.goto('/admin/#/domains')
  const table = page.getByRole('table', { name: 'Domains' })
  await expect(table.getByRole('link', { name: IDN.u })).toBeVisible()
})

test('AD-IDN-006: the domain page title shows the U-label with the A-label', async ({ page }) => {
  knownBug('IDN-UI-1', 'the domain page shows only the A-label')
  await page.goto(`/admin/#/domains/${IDN.a}`)
  await expect(page.getByRole('heading', { level: 1 })).toContainText(IDN.u)
})

test('AD-IDN-007: the DNS records page names every record by the A-label', async ({ page }) => {
  await page.goto(`/admin/#/domains/${IDN.a}/dns`)
  await expect(page.getByText(`_dmarc.${IDN.a}`).first()).toBeVisible()
  await expect(page.getByText(`_mta-sts.${IDN.a}`).first()).toBeVisible()
  const text = (await page.locator('main').textContent()) ?? ''
  expect(text).not.toMatch(/bücher/)
})

test('AD-IDN-008: a domain page opened by its U-label address finds the domain', async ({ page }) => {
  knownBug('IDN-DOM-2', 'the page for #/domains/bücher.example shows an error or an empty page')
  await page.goto(`/admin/#/domains/${encodeURIComponent(IDN.u)}`)
  await expect(page.getByRole('heading', { level: 1 })).toContainText(/bücher\.example|xn--bcher-kva\.example/)
  await expect(page.getByText('Mail handling')).toBeVisible()
})

// Chromium's type=email fields send the Punycode form of the domain; the API and CLI refuse the U-label (IDN-ACC-1, IDN-ACC-4)
test('AD-IDN-009: the Accounts form creates an account for the U-label address and stores the A-label one', async ({
  page,
  bed,
}) => {
  await page.getByRole('link', { name: 'Accounts', exact: true }).click()
  const form = page.getByRole('region', { name: 'New account' })
  await form.getByLabel('Email address').fill(`uiuser@${IDN.u}`)
  await form.getByLabel('Password', { exact: true }).fill('long-enough-1')
  await form.getByLabel('Repeat password').fill('long-enough-1')
  await form.getByRole('button', { name: 'Create account' }).click()
  await expect(page).toHaveURL(/#\/accounts\/.+/)
  const found = await bed.operator.directory.findAddress(`uiuser@${IDN.a}`)
  expect(found).toBeDefined()
})

test('AD-IDN-010: the Aliases form saves an alias under the U-label address', async ({ page, bed }) => {
  await page.getByRole('link', { name: 'Aliases' }).click()
  const form = page.getByRole('region', { name: 'Add or change an alias' })
  await form.getByLabel('Alias address').fill(`uialias@${IDN.u}`)
  await form.getByLabel(/^Targets/).fill(`anna@${IDN.a}`)
  await form.getByRole('button', { name: 'Save alias' }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect((await bed.operator.directory.aliases()).some((a) => a.address === `uialias@${IDN.a}`)).toBe(true)
})
