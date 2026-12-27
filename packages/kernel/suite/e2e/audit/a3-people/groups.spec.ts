import { expect, type Page, test } from '@playwright/test'
import { sendMail } from '../../../test/admin-ui/support/smtp.ts'
import {
  freshServer,
  Mailbox,
  OPERATOR,
  operatorApi,
  person,
  post,
  signIn,
  TENANT,
  TENANT_ADMIN,
  unique,
  url,
  watchErrors,
} from './support.ts'

const toast = (page: Page, text: string | RegExp) => page.getByRole('status').filter({ hasText: text })
const asOperator = (page: Page) => signIn(page, OPERATOR.username, OPERATOR.password)
const groupsTable = (page: Page) => page.getByRole('table', { name: 'Groups and lists' })
const newForm = (page: Page) => page.getByRole('region', { name: 'New group or list' })
const groupPage = (page: Page, id: string) => page.goto(`/admin/#/groups/${encodeURIComponent(id)}`)
const idOf = (page: Page) => decodeURIComponent(page.url().split('/').at(-1) as string)

test.describe('groups and lists', () => {
  test('AD-GRP-001: the list explains groups and lists, sorts by name the way the language does, pages with More, and says when empty', async ({
    page,
    browser,
  }) => {
    test.setTimeout(150_000)
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const stamp = unique('s').toLowerCase()
    const mk = (kind: 'group' | 'list', local: string) =>
      directory.createPrincipal({
        kind,
        name: `${stamp}-${local}@admin.test`,
        emails: [`${stamp}-${local}@admin.test`],
      })
    const made = await Promise.all([
      mk('group', 'fete'),
      mk('list', 'école'),
      mk('group', 'ecole'),
      mk('list', 'b'),
      mk('group', 'a'),
    ])
    const extra = Array.from({ length: 505 }, (_, i) => `${stamp}-bulk${String(i).padStart(3, '0')}@admin.test`)
    try {
      await asOperator(page)
      await page.getByRole('link', { name: 'Groups & lists' }).click()
      await expect(page.getByText("A group shares its members' permissions and delivers to all of them;")).toBeVisible()
      const table = groupsTable(page)
      await expect(table.getByRole('columnheader')).toHaveText(['Name', 'Display name', 'Tenant', 'Members'])
      const names = await table.locator('tbody th a').allTextContents()
      const mine = names.filter((n) => n.startsWith(`${stamp}-`)).map((n) => n.slice(stamp.length + 1, n.indexOf('@')))
      // the accent does not put école last: a < b < ecole < école < fete
      expect(mine).toEqual(['a', 'b', 'ecole', 'école', 'fete'])
      const kinds = Object.fromEntries(
        await Promise.all(
          made.map(
            async (p) =>
              [
                p.name,
                await table.getByRole('row').filter({ hasText: p.name }).locator('td').last().textContent(),
              ] as const,
          ),
        ),
      )
      expect(kinds[`${stamp}-fete@admin.test`]).toMatch(/group\s*0 members/)
      expect(kinds[`${stamp}-école@admin.test`]).toMatch(/list\s*0 members/)

      // more than a page of one kind
      for (let i = 0; i < extra.length; i += 12)
        await Promise.all(
          extra.slice(i, i + 12).map((n) => directory.createPrincipal({ kind: 'group', name: n, emails: [n] })),
        )
      await page.reload()
      const more = page.getByRole('button', { name: 'More', exact: true })
      await expect(more).toBeVisible()
      await more.click()
      await expect(more).toHaveCount(0)
      await expect(table.locator('tbody th a').filter({ hasText: `${stamp}-bulk` })).toHaveCount(extra.length)
      expect(errors).toEqual([])
    } finally {
      for (let i = 0; i < extra.length; i += 12) {
        const found = await Promise.all(
          extra.slice(i, i + 12).map((n) => directory.principals({ kind: 'group', search: n })),
        )
        await Promise.all(found.flatMap((f) => f.items.map((p) => directory.deletePrincipal(p.id))))
      }
      for (const p of made) await directory.deletePrincipal(p.id)
    }

    // nothing at all: a server with an empty directory
    const empty = await freshServer()
    try {
      const context = await browser.newContext({ baseURL: empty.url })
      const fresh = await context.newPage()
      await signIn(fresh, OPERATOR.username, OPERATOR.password)
      await fresh.getByRole('link', { name: 'Groups & lists' }).click()
      await expect(fresh.getByText('None found.')).toBeVisible()
      await expect(groupsTable(fresh)).toHaveCount(0)
      await expect(newForm(fresh)).toBeVisible()
      await context.close()
    } finally {
      await empty.close()
    }
  })

  test('AD-GRP-004: a group or a mailing list is created from its address, with or without a display name', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    await asOperator(page)
    await page.getByRole('link', { name: 'Groups & lists' }).click()
    const form = newForm(page)
    expect(await form.getByLabel('Kind').locator('option').allTextContents()).toEqual(['Group', 'Mailing list'])
    await form.getByLabel('Address').fill('nope@localhost')
    await form.getByRole('button', { name: 'Create' }).click()
    await expect(form.getByRole('alert')).toHaveText('The address is not a valid email address.')

    const group = `${unique('grp')}@admin.test`
    await form.getByLabel('Address').fill(group)
    await form.getByLabel('Display name').fill('The Group')
    await form.getByRole('button', { name: 'Create' }).click()
    await expect(toast(page, `Created ${group}`)).toBeVisible()
    await expect(page.getByRole('heading', { level: 1, name: `The Group <${group}>` })).toBeVisible()
    await expect(page.locator('.subbar')).toContainText('group')
    expect(await directory.principal(idOf(page))).toMatchObject({
      kind: 'group',
      displayName: 'The Group',
      emails: [group],
    })
    await expect(page.getByRole('region', { name: 'Mailing list' })).toHaveCount(0)

    await page.getByRole('link', { name: '← All groups and lists' }).click()
    const list = `${unique('lst')}@admin.test`
    await form.getByLabel('Kind').selectOption({ label: 'Mailing list' })
    await form.getByLabel('Address').fill(list)
    await form.getByRole('button', { name: 'Create' }).click()
    await expect(page.getByRole('heading', { level: 1, name: list })).toBeVisible()
    await expect(page.locator('.subbar')).toContainText('list')
    expect((await directory.principal(idOf(page))).kind).toBe('list')
    await page.getByRole('link', { name: '← All groups and lists' }).click()
    await expect(groupsTable(page).getByRole('row').filter({ hasText: group })).toContainText('The Group')
    // the same address again
    await form.getByLabel('Address').fill(group)
    await form.getByRole('button', { name: 'Create' }).click()
    await expect(form.getByRole('alert')).toContainText('That already exists.')
    expect(errors).toEqual([])
    for (const n of [group, list])
      await directory.deletePrincipal((await directory.principals({ search: n })).items[0]?.id as string)
  })

  test('AD-GRP-005: a group page shows its place in the list, its kind and members of every kind, or "No members yet."', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const ann = await person('m-ann')
    const shared = await directory.createPrincipal({
      kind: 'shared',
      name: `${unique('m-box')}@admin.test`,
      emails: [`${unique('m-box')}@admin.test`],
    })
    const inner = await directory.createPrincipal({
      kind: 'group',
      name: `${unique('inner')}@admin.test`,
      emails: [`${unique('inner')}@admin.test`],
    })
    const empty = await directory.createPrincipal({
      kind: 'group',
      name: `${unique('void')}@admin.test`,
      emails: [`${unique('void')}@admin.test`],
    })
    const name = `${unique('outer')}@admin.test`
    const outer = await directory.createPrincipal({
      kind: 'group',
      name,
      emails: [name],
      displayName: 'Outer team',
      members: [ann.id, shared.id, inner.id],
    })
    await asOperator(page)
    await groupPage(page, outer.id)
    await expect(page.getByRole('heading', { level: 1, name: `Outer team <${name}>` })).toBeVisible()
    await expect(page.getByRole('link', { name: '← All groups and lists' })).toBeVisible()
    await expect(page.locator('.subbar')).toContainText(name)
    const members = page.getByRole('table', { name: 'Members' })
    await expect(members.getByRole('columnheader')).toHaveText(['Member', 'Kind', 'Actions'])
    await expect(members.getByRole('row').filter({ hasText: ann.name })).toContainText('individual')
    await expect(members.getByRole('row').filter({ hasText: shared.name })).toContainText('shared')
    await expect(members.getByRole('row').filter({ hasText: inner.name })).toContainText('group')
    await page.getByRole('link', { name: '← All groups and lists' }).click()
    await expect(groupsTable(page).getByRole('row').filter({ hasText: name })).toContainText('3 members')
    await groupPage(page, empty.id)
    await expect(page.getByText('No members yet.')).toBeVisible()
    await expect(page.getByRole('table', { name: 'Members' })).toHaveCount(0)
    await expect(page.getByLabel('Add member by address')).toBeVisible()
    expect(errors).toEqual([])
    for (const p of [outer, inner, empty, shared]) await directory.deletePrincipal(p.id)
  })

  test('AD-GRP-006: a member is added by address; unknown, repeated and malformed addresses are told apart; a tenant admin reaches its own people only', async ({
    page,
    browser,
  }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const ann = await person('add-ann')
    const name = `${unique('add')}@admin.test`
    const group = await directory.createPrincipal({ kind: 'group', name, emails: [name] })
    await asOperator(page)
    await groupPage(page, group.id)
    const input = page.getByLabel('Add member by address')
    const add = page.getByRole('button', { name: 'Add member' })
    const alert = page.getByRole('alert')
    await input.fill('bad@localhost')
    await add.click()
    await expect(alert).toHaveText('Enter the member’s email address.')
    await input.fill(`nobody-${unique('x')}@admin.test`)
    await add.click()
    await expect(alert).toContainText('No account has the address')
    await input.fill(ann.name.toUpperCase())
    await add.click()
    await expect(toast(page, `Added ${ann.name}`)).toBeVisible()
    await expect(page.getByRole('table', { name: 'Members' })).toContainText(ann.name)
    await expect(input).toHaveValue('')
    await input.fill(ann.name)
    await add.click()
    await expect(alert).toHaveText(`${ann.name} is already a member.`)
    expect((await directory.principal(group.id)).members).toEqual([ann.id])

    // a tenant admin: its tenant's accounts only, and the server says the same
    const other = unique('g').toLowerCase()
    await directory.putTenant({ id: other, name: 'Group other' })
    await directory.putDomain({ name: `${other}.test`, tenant: other, kind: 'local' })
    const foreign = await directory.createPrincipal({
      name: `f@${other}.test`,
      emails: [`f@${other}.test`],
      tenant: other,
    })
    const mine = `${unique('tgroup')}@${TENANT.domain}`
    const tgroup = await directory.createPrincipal({ kind: 'group', name: mine, emails: [mine], tenant: TENANT.id })
    const context = await browser.newContext({ baseURL: url() })
    const admin = await context.newPage()
    await signIn(admin, TENANT_ADMIN.username, TENANT_ADMIN.password)
    await groupPage(admin, tgroup.id)
    await admin.getByLabel('Add member by address').fill(foreign.name)
    await admin.getByRole('button', { name: 'Add member' }).click()
    await expect(admin.getByRole('alert')).toContainText('No account has the address')
    await admin.getByLabel('Add member by address').fill('worker@acme.test')
    await admin.getByRole('button', { name: 'Add member' }).click()
    await expect(admin.getByRole('table', { name: 'Members' })).toContainText('worker@acme.test')
    const asAdmin = await operatorApi(TENANT_ADMIN)
    await expect(asAdmin.directory.updatePrincipal(tgroup.id, { members: [foreign.id] })).rejects.toMatchObject({
      status: 404,
    })
    expect((await directory.principal(tgroup.id)).members).toHaveLength(1)
    expect(errors).toEqual([])
    await context.close()
    for (const p of [group, tgroup, foreign]) await directory.deletePrincipal(p.id)
    await directory.deleteDomain(`${other}.test`)
    await directory.deleteTenant(other)
  })

  test('AD-GRP-007: Remove takes a member out at once, with no question, and says so', async ({ page }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const [ann, bob] = [await person('rm-ann'), await person('rm-bob')]
    const name = `${unique('rm')}@admin.test`
    const group = await directory.createPrincipal({ kind: 'group', name, emails: [name], members: [ann.id, bob.id] })
    await asOperator(page)
    await groupPage(page, group.id)
    const members = page.getByRole('table', { name: 'Members' })
    const remove = page.getByRole('button', { name: `Remove ${ann.name}` })
    await expect(remove).toHaveText('Remove')
    await remove.click()
    await expect(toast(page, `Removed ${ann.name}`)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Confirm' })).toHaveCount(0)
    await expect(members).not.toContainText(ann.name)
    await expect(members).toContainText(bob.name)
    expect((await directory.principal(group.id)).members).toEqual([bob.id])
    await page.getByRole('button', { name: `Remove ${bob.name}` }).click()
    await expect(page.getByText('No members yet.')).toBeVisible()
    expect((await directory.principal(group.id)).members).toEqual([])
    expect(errors).toEqual([])
    await directory.deletePrincipal(group.id)
  })

  test('AD-GRP-008: Delete group asks first, then removes the group and returns to the list', async ({ page }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const name = `${unique('doomed')}@admin.test`
    const group = await directory.createPrincipal({ kind: 'group', name, emails: [name] })
    await asOperator(page)
    await groupPage(page, group.id)
    const card = page.getByRole('region', { name: 'Delete', exact: true })
    await card.getByRole('button', { name: 'Delete group' }).click()
    await expect(card).toContainText(`Delete ${name}?`)
    await card.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible()
    await card.getByRole('button', { name: 'Delete group' }).click()
    await card.getByRole('button', { name: 'Confirm' }).click()
    await expect(toast(page, `Deleted ${name}`)).toBeVisible()
    await expect(page.getByRole('heading', { level: 1, name: 'Groups & lists' })).toBeVisible()
    await expect(page.getByText(name)).toHaveCount(0)
    expect((await directory.principals({ kind: 'group', search: name })).items).toEqual([])
    expect(errors).toEqual([])
  })

  test('AD-GRP-009: mail to a group or a list address reaches each member', async ({ page }) => {
    const { directory } = await operatorApi()
    const ann = await person('d-ann')
    const bob = await person('d-bob')
    const from = await person('d-from')
    const mk = (kind: 'group' | 'list') => {
      const name = `${unique(`d-${kind}`)}@admin.test`
      return directory.createPrincipal({ kind, name, emails: [name], members: [ann.id, bob.id] })
    }
    const group = await mk('group')
    const list = await mk('list')
    await post(from, [group.name], 'to the group')
    await post(from, [list.name], 'to the list')
    await sendMail({
      port: Number(process.env.ADMIN_E2E_MX),
      from: 'outside@ext.test',
      to: [group.name],
      subject: 'outside to group',
    })
    for (const who of [ann, bob]) {
      const mail = new Mailbox(who)
      for (const subject of ['to the group', 'to the list', 'outside to group']) await mail.waitFor(subject)
    }
    expect(page).toBeDefined()
    for (const p of [group, list]) await directory.deletePrincipal(p.id)
  })

  test("AD-GRP-011: a tenant admin sees its tenant's groups and lists only, with no held-post counts, filter or mailing-list card", async ({
    browser,
  }) => {
    const { directory } = await operatorApi()
    const other = unique('h').toLowerCase()
    await directory.putTenant({ id: other, name: 'Hidden' })
    await directory.putDomain({ name: `${other}.test`, tenant: other, kind: 'local' })
    const make = (kind: 'group' | 'list', domain: string, tenant: string | null) => {
      const name = `${unique(`t-${kind}`)}@${domain}`
      return directory.createPrincipal({ kind, name, emails: [name], tenant })
    }
    const mine = await make('group', TENANT.domain, TENANT.id)
    const myList = await make('list', TENANT.domain, TENANT.id)
    const theirs = await make('group', `${other}.test`, other)
    const untenanted = await make('list', 'admin.test', null)
    const context = await browser.newContext({ baseURL: url() })
    const page = await context.newPage()
    const errors = watchErrors(page)
    await signIn(page, TENANT_ADMIN.username, TENANT_ADMIN.password)
    await page.getByRole('link', { name: 'Groups & lists' }).click()
    const table = groupsTable(page)
    await expect(table).toContainText(mine.name)
    await expect(table).toContainText(myList.name)
    await expect(table).not.toContainText(theirs.name)
    await expect(table).not.toContainText(untenanted.name)
    await expect(page.getByRole('button', { name: /^Held: / })).toHaveCount(0)
    await expect(table.getByRole('link', { name: /held posts? to decide/ })).toHaveCount(0)
    await groupPage(page, myList.id)
    await expect(page.getByRole('heading', { level: 1, name: myList.name })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Mailing list', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Make it a mailing list' })).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Subscribers' })).toHaveCount(0)
    await groupPage(page, theirs.id)
    await expect(page.getByRole('alert')).toHaveText(
      'Not found. It may have been deleted, or it belongs to another tenant.',
    )
    expect(errors).toEqual([])
    await context.close()
    for (const p of [mine, myList, theirs, untenanted]) await directory.deletePrincipal(p.id)
    await directory.deleteDomain(`${other}.test`)
    await directory.deleteTenant(other)
  })
})
