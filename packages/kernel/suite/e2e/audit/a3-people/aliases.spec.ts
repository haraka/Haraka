import { expect, type Page, test } from '@playwright/test'
import { sendMail } from '../../../test/admin-ui/support/smtp.ts'
import {
  Mailbox,
  OPERATOR,
  operatorApi,
  person,
  signIn,
  TENANT,
  TENANT_ADMIN,
  unique,
  url,
  watchErrors,
} from './support.ts'

const toast = (page: Page, text: string | RegExp) => page.getByRole('status').filter({ hasText: text })
const aliasTable = (page: Page) => page.getByRole('table', { name: 'Aliases' })
const aliasForm = (page: Page) => page.getByRole('region', { name: 'Add or change an alias' })
const asOperator = (page: Page) => signIn(page, OPERATOR.username, OPERATOR.password)

async function saveAlias(page: Page, address: string, targets: string) {
  const form = aliasForm(page)
  await form.getByLabel('Alias address').fill(address)
  await form.getByLabel(/^Targets/).fill(targets)
  await form.getByRole('button', { name: 'Save alias' }).click()
}

test.describe('aliases', () => {
  test('AD-ALI-001: the list shows every alias, narrows to one domain, says when there are none, and a tenant admin sees its own', async ({
    page,
    browser,
  }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const stamp = unique('al').toLowerCase()
    const second = `${stamp}.test`
    const empty = `${stamp}-empty.test`
    await directory.putDomain({ name: second, tenant: null, kind: 'local' })
    // a local domain starts with its postmaster@ and abuse@ aliases; a relay domain has none
    await directory.putDomain({ name: empty, tenant: null, kind: 'relay' })
    const a = `one@${second}`
    const b = `two@admin.test`
    const c = `three@${TENANT.domain}`
    await directory.putAlias(a, [`target@${second}`])
    await directory.putAlias(b, [`x@admin.test`, `y@admin.test`])
    await directory.putAlias(c, [`worker@${TENANT.domain}`])
    await asOperator(page)
    await page.getByRole('link', { name: 'Aliases' }).click()
    const table = aliasTable(page)
    await expect(table.getByRole('columnheader')).toHaveText(['Alias', 'Delivers to', 'Actions'])
    const row = (address: string) => table.getByRole('row').filter({ hasText: address })
    await expect(row(a)).toBeVisible()
    await expect(row(b)).toContainText('x@admin.test, y@admin.test')
    await expect(row(c)).toBeVisible()
    const domain = page.getByRole('combobox', { name: 'Domain' })
    await expect(domain).toHaveValue('')
    expect(await domain.locator('option').first().textContent()).toBe('All')
    await domain.selectOption(second)
    await expect(row(a)).toBeVisible()
    await expect(row(b)).toHaveCount(0)
    await expect(row(c)).toHaveCount(0)
    await domain.selectOption(TENANT.domain)
    await expect(row(c)).toBeVisible()
    await expect(row(a)).toHaveCount(0)
    await domain.selectOption(empty)
    await expect(page.getByText('No aliases.')).toBeVisible()
    await expect(table).toHaveCount(0)
    await domain.selectOption('')
    await expect(row(a)).toBeVisible()
    expect(errors).toEqual([])

    // a tenant admin: its tenant's aliases only
    const context = await browser.newContext({ baseURL: url() })
    const admin = await context.newPage()
    await signIn(admin, TENANT_ADMIN.username, TENANT_ADMIN.password)
    await admin.getByRole('link', { name: 'Aliases' }).click()
    await expect(aliasTable(admin).getByRole('row').filter({ hasText: c })).toBeVisible()
    await expect(aliasTable(admin)).not.toContainText(a)
    await expect(aliasTable(admin)).not.toContainText(b)
    await context.close()
    for (const x of [a, b, c]) await directory.deleteAlias(x)
    for (const d of [second, empty]) await directory.deleteDomain(d)
  })

  test('AD-ALI-002: an alias is checked, saved, and saving it again replaces its targets', async ({ page }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const alias = `${unique('sales')}@admin.test`
    await asOperator(page)
    await page.getByRole('link', { name: 'Aliases' }).click()
    const form = aliasForm(page)
    const alert = form.getByRole('alert')
    await saveAlias(page, 'nope@localhost', 'a@admin.test')
    await expect(alert).toHaveText('The alias is not a valid email address.')
    await saveAlias(page, alias, 'a@admin.test, bogus')
    await expect(alert).toHaveText('Not valid targets: bogus')
    await saveAlias(page, alias, ' , ')
    await expect(alert).toHaveText('Give at least one target address.')
    expect(await directory.aliases()).not.toContainEqual(expect.objectContaining({ address: alias }))

    const [one, two, three] = ['one', 'two', 'three'].map((n) => `${n}-${unique('t')}@admin.test`) as [
      string,
      string,
      string,
    ]
    await saveAlias(page, alias, `${one}\n${two}`)
    await expect(toast(page, `Saved alias ${alias}`)).toBeVisible()
    await expect(form.getByLabel('Alias address')).toHaveValue('')
    await expect(form.getByLabel(/^Targets/)).toHaveValue('')
    await expect(alert).toHaveCount(0)
    const row = aliasTable(page).getByRole('row').filter({ hasText: alias })
    await expect(row).toContainText(`${one}, ${two}`)
    // there is no Edit button: the same address saved again replaces its targets
    await expect(row.getByRole('button')).toHaveText(['Delete'])
    await saveAlias(page, alias, three)
    await expect(row).toContainText(three)
    await expect(row).not.toContainText(one)
    expect((await directory.aliases()).filter((a) => a.address === alias)).toEqual([
      expect.objectContaining({ address: alias, targets: [three] }),
    ])
    expect(errors).toEqual([])
    await directory.deleteAlias(alias)
  })

  test("AD-ALI-003: an alias on a domain that is not local, or not the tenant admin's, is refused with a message", async ({
    page,
    browser,
  }) => {
    const { directory } = await operatorApi()
    await asOperator(page)
    await page.getByRole('link', { name: 'Aliases' }).click()
    const alert = page.getByRole('alert')
    const nowhere = `${unique('nowhere')}.test`
    await saveAlias(page, `a@${nowhere}`, 'b@admin.test')
    await expect(alert).toContainText('not a local domain')
    expect((await directory.aliases()).map((a) => a.address)).not.toContain(`a@${nowhere}`)

    const other = unique('o').toLowerCase()
    await directory.putTenant({ id: other, name: 'Other' })
    await directory.putDomain({ name: `${other}.test`, tenant: other, kind: 'local' })
    const context = await browser.newContext({ baseURL: url() })
    const admin = await context.newPage()
    await signIn(admin, TENANT_ADMIN.username, TENANT_ADMIN.password)
    await admin.getByRole('link', { name: 'Aliases' }).click()
    for (const address of [`a@${other}.test`, `a@${nowhere}`, 'a@admin.test']) {
      await saveAlias(admin, address, `worker@${TENANT.domain}`)
      await expect(admin.getByRole('alert')).toHaveText('You do not have permission to do that.')
    }
    expect((await directory.aliases()).map((a) => a.address)).not.toContain(`a@${other}.test`)
    // its own domain works and lands in its tenant
    const mine = `${unique('mine')}@${TENANT.domain}`
    await saveAlias(admin, mine, `worker@${TENANT.domain}`)
    await expect(aliasTable(admin).getByRole('row').filter({ hasText: mine })).toBeVisible()
    expect((await directory.aliases()).find((a) => a.address === mine)?.tenant).toBe(TENANT.id)
    await context.close()
    await directory.deleteAlias(mine)
    await directory.deleteDomain(`${other}.test`)
    await directory.deleteTenant(other)
  })

  test('AD-ALI-004: Delete asks first, then removes the alias and says so', async ({ page }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const alias = `${unique('gone')}@admin.test`
    await directory.putAlias(alias, ['x@admin.test'])
    await asOperator(page)
    await page.getByRole('link', { name: 'Aliases' }).click()
    const row = aliasTable(page).getByRole('row').filter({ hasText: alias })
    await row.getByRole('button', { name: 'Delete' }).click()
    await expect(row).toContainText(`Delete alias ${alias}?`)
    await row.getByRole('button', { name: 'Cancel' }).click()
    await expect(row).toBeVisible()
    await row.getByRole('button', { name: 'Delete' }).click()
    await row.getByRole('button', { name: 'Confirm' }).click()
    await expect(toast(page, `Deleted alias ${alias}`)).toBeVisible()
    await expect(row).toHaveCount(0)
    expect((await directory.aliases()).map((a) => a.address)).not.toContain(alias)
    expect(errors).toEqual([])
  })

  test('AD-ALI-005: mail to an alias reaches every target, a local mailbox or an outside address', async () => {
    const { directory, fetch } = await operatorApi()
    const one = await person('al-one')
    const two = await person('al-two')
    const alias = `${unique('desk')}@admin.test`
    const away = `someone@defer.test`
    await directory.putAlias(alias, [one.name, two.name, away])
    await sendMail({
      port: Number(process.env.ADMIN_E2E_MX),
      from: 'outside@ext.test',
      to: [alias],
      subject: 'to the alias',
    })
    for (const who of [one, two]) {
      const got = await new Mailbox(who).waitFor('to the alias', undefined, ['To'])
      expect(got.headers.To).toBe(alias)
    }
    // the outside target is queued for its own domain (names under defer.test fail temporarily, so the item stays)
    await expect
      .poll(async () => {
        const res = await fetch('/api/v1/queue?domain=defer.test&limit=1000')
        const { items } = (await res.json()) as { items: { rcpts: { address: unknown }[] }[] }
        return items.some((i) => JSON.stringify(i.rcpts).includes(away))
      })
      .toBe(true)
    await directory.deleteAlias(alias)
    // once deleted the address is not accepted
    await expect(
      sendMail({
        port: Number(process.env.ADMIN_E2E_MX),
        from: 'outside@ext.test',
        to: [alias],
        subject: 'after delete',
      }),
    ).rejects.toThrow(/RCPT: 5/)
  })
})
