import { expect, type Page, test } from '@playwright/test'
import { connectApp } from '../../../test/webmail/support/oauth-app.ts'
import {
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
  USER,
  watchErrors,
  withFrozenClock,
} from './support.ts'

const accountsTable = (page: Page) => page.getByRole('table', { name: 'Accounts' })
const newForm = (page: Page) => page.getByRole('region', { name: 'New account' })
const toast = (page: Page, text: string | RegExp) => page.getByRole('status').filter({ hasText: text })
const principalId = (page: Page) => decodeURIComponent(page.url().split('/').at(-1) as string)
const basic = (u: { name: string }, secret = '') => `Basic ${Buffer.from(`${u.name}:${secret}`).toString('base64')}`
const jmapStatus = async (name: string, secret: string) => {
  const res = await fetch(`${url()}/.well-known/jmap`, { headers: { authorization: basic({ name }, secret) } })
  return { status: res.status }
}
const asOperator = (page: Page) => signIn(page, OPERATOR.username, OPERATOR.password)

/** A web sign-in as `who` in a fresh browser context: the session the admin then ends. */
async function webSession(page: Page, who: { name: string; password: string }) {
  const context = await page.context().browser()?.newContext({ baseURL: url() })
  if (!context) throw new Error('no browser')
  const second = await context.newPage()
  await signIn(second, who.name, who.password)
  return { page: second, close: () => context.close() }
}

test.describe('accounts list', () => {
  test('AD-ACC-001: the list filters by kind and by a debounced server-side search, and says when nothing matches', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const stamp = unique('k')
    const name = (n: string) => `${stamp}-${n}@admin.test`
    await directory.createPrincipal({ name: name('ann'), emails: [name('ann')] })
    await directory.createPrincipal({ name: name('bob'), emails: [name('bob')], displayName: 'Bob Builder' })
    await directory.createPrincipal({ name: name('off'), emails: [name('off')], disabled: true })
    await directory.createPrincipal({ name: name('op'), emails: [name('op')], roles: ['operator'] })
    await directory.createPrincipal({ kind: 'shared', name: name('team'), emails: [name('team')] })
    await directory.createPrincipal({ kind: 'resource', name: name('room'), emails: [name('room')] })

    await asOperator(page)
    await page.getByRole('link', { name: 'Accounts', exact: true }).click()
    const toolbar = page.getByRole('search', { name: 'Find accounts' })
    const table = accountsTable(page)
    await expect(table.getByRole('columnheader')).toHaveText(['Name', 'Display name', 'Tenant', 'Status'])

    // the search is server-side and waits for a pause in typing: one request for the whole word
    const searches: string[] = []
    page.on('request', (r) => {
      const u = new URL(r.url())
      if (u.pathname.endsWith('/directory/principals')) searches.push(u.searchParams.get('search') ?? '')
    })
    await toolbar.getByLabel('Search').pressSequentially(stamp, { delay: 15 })
    await expect(table.getByRole('row')).toHaveCount(5)
    expect(searches.filter(Boolean)).toEqual([stamp])

    const row = (n: string) => table.getByRole('row').filter({ hasText: name(n) })
    await expect(row('ann')).toContainText('active')
    await expect(row('bob')).toContainText('Bob Builder')
    await expect(row('off')).toContainText('disabled')
    await expect(row('op')).toContainText('operator')
    await expect(table).not.toContainText(name('team'))
    await expect(table).not.toContainText(name('room'))

    await toolbar.getByLabel('Kind').selectOption({ label: 'Shared mailbox' })
    await expect(table.getByRole('row')).toHaveCount(2)
    await expect(row('team')).toBeVisible()
    await toolbar.getByLabel('Kind').selectOption({ label: 'Resource (room, equipment)' })
    await expect(table.getByRole('row')).toHaveCount(2)
    await expect(row('room')).toBeVisible()
    await toolbar.getByLabel('Kind').selectOption({ label: 'Person' })
    await toolbar.getByLabel('Search').fill(`${stamp}-bo`)
    await expect(table.getByRole('row')).toHaveCount(2)
    await expect(row('bob')).toBeVisible()

    await toolbar.getByLabel('Search').fill(`nobody-${stamp}`)
    await expect(page.getByText('None found.')).toBeVisible()
    await expect(table).toHaveCount(0)
    expect(errors).toEqual([])
  })

  test('AD-ACC-002: "More" appends the next page and goes away at the end', async ({ page }) => {
    test.setTimeout(120_000)
    const { directory } = await operatorApi()
    const stamp = unique('pg')
    const names = Array.from({ length: 203 }, (_, i) => `${stamp}-${String(i).padStart(3, '0')}@admin.test`)
    try {
      for (let i = 0; i < names.length; i += 10)
        await Promise.all(names.slice(i, i + 10).map((n) => directory.createPrincipal({ name: n, emails: [n] })))
      await asOperator(page)
      await page.goto('/admin/#/accounts')
      await page.getByRole('search', { name: 'Find accounts' }).getByLabel('Search').fill(stamp)
      const rows = accountsTable(page).locator('tbody tr')
      await expect(rows).toHaveCount(200)
      await expect(accountsTable(page).locator('tbody th a').filter({ hasNotText: stamp })).toHaveCount(0)
      const more = page.getByRole('button', { name: 'More', exact: true })
      await more.click()
      await expect(rows).toHaveCount(203)
      await expect(more).toHaveCount(0)
      // no row twice
      const shown = await accountsTable(page).locator('tbody th a').allTextContents()
      expect(new Set(shown).size).toBe(203)
    } finally {
      for (let i = 0; i < names.length; i += 10) {
        const found = await Promise.all(names.slice(i, i + 10).map((n) => directory.principals({ search: n })))
        await Promise.all(found.flatMap((f) => f.items.map((p) => directory.deletePrincipal(p.id))))
      }
    }
  })
})

test.describe('new account', () => {
  test('AD-ACC-003: bad address, short or different passwords and bad quotas are refused before anything is sent', async ({
    page,
  }) => {
    const { directory } = await operatorApi()
    const name = `${unique('val')}@admin.test`
    const posted: string[] = []
    page.on('request', (r) => {
      if (r.method() === 'POST' && r.url().endsWith('/directory/principals')) posted.push(r.url())
    })
    await asOperator(page)
    await page.getByRole('link', { name: 'Accounts', exact: true }).click()
    const form = newForm(page)
    const create = form.getByRole('button', { name: 'Create account' })
    const alert = form.getByRole('alert')
    await form.getByLabel('Email address').fill('nope@localhost')
    await create.click()
    await expect(alert).toHaveText('The address is not a valid email address.')
    await form.getByLabel('Email address').fill(name)
    await form.getByLabel('Password', { exact: true }).fill('short')
    await form.getByLabel('Repeat password').fill('short')
    await create.click()
    await expect(alert).toContainText('at least 8 characters')
    await form.getByLabel('Password', { exact: true }).fill('long-enough-1')
    await form.getByLabel('Repeat password').fill('long-enough-2')
    await create.click()
    await expect(alert).toHaveText('The two passwords differ.')
    await form.getByLabel('Repeat password').fill('long-enough-1')
    await form.getByLabel('Storage').fill('lots')
    await create.click()
    await expect(alert).toContainText('Storage quota: use a size like 2 GB')
    await form.getByLabel('Storage').fill('')
    await form.getByLabel('Messages').fill('many')
    await create.click()
    await expect(alert).toHaveText('Message and mailbox quotas are whole numbers.')
    await form.getByLabel('Messages').fill('')
    await form.getByLabel('Mailboxes').fill('-1')
    await create.click()
    await expect(alert).toHaveText('Message and mailbox quotas are whole numbers.')
    expect(posted).toEqual([])
    expect((await directory.principals({ search: name })).items).toEqual([])
  })

  test('AD-ACC-004: a person is created with a quota and lands on its page; the mailbox has its default folders', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const name = `${unique('new')}@admin.test`
    await asOperator(page)
    await page.getByRole('link', { name: 'Accounts', exact: true }).click()
    const form = newForm(page)
    await form.getByLabel('Email address').fill(name)
    await form.getByLabel('Display name').fill('Dana Example')
    await form.getByLabel('Password', { exact: true }).fill('dana-password-1')
    await form.getByLabel('Repeat password').fill('dana-password-1')
    await form.getByLabel('Storage').fill('2 GB')
    await form.getByLabel('Messages').fill('1000')
    await form.getByLabel('Mailboxes').fill('20')
    await form.getByRole('button', { name: 'Create account' }).click()
    await expect(toast(page, `Created ${name}`)).toBeVisible()
    await expect(page).toHaveURL(/#\/accounts\/.+/)
    await expect(page.getByRole('heading', { level: 1, name: `Dana Example <${name}>` })).toBeVisible()
    const profile = page.getByRole('region', { name: 'Profile' })
    await expect(profile.getByLabel('Storage')).toHaveValue('2 GB')
    await expect(profile.getByLabel('Messages')).toHaveValue('1000')
    await expect(profile.getByLabel('Mailboxes')).toHaveValue('20')
    const saved = await directory.principal(principalId(page))
    expect(saved.quota).toEqual({ storage: 2 * 1024 ** 3, messages: 1000, mailboxes: 20 })
    expect(saved.account).not.toBeNull()
    // the account exists with its default mailboxes and its owner can sign in
    const mail = new Mailbox({ name, password: 'dana-password-1' })
    const [, boxes] = (
      await mail.call([['Mailbox/get', { accountId: saved.account, properties: ['name', 'role'] }, 'm']])
    )[0] as [string, { list: { role: string | null }[] }, string]
    expect(boxes.list.map((b) => b.role)).toEqual(expect.arrayContaining(['inbox', 'sent', 'trash']))
    expect(errors).toEqual([])
  })

  test("AD-ACC-005 (server side): a tenant admin cannot make an operator, and cannot touch other tenants' accounts through the API either", async () => {
    const { directory } = await operatorApi()
    const other = unique('z').toLowerCase()
    await directory.putTenant({ id: other, name: 'Zed' })
    await directory.putDomain({ name: `${other}.test`, tenant: other, kind: 'local' })
    const foreign = await directory.createPrincipal({
      name: `f@${other}.test`,
      emails: [`f@${other}.test`],
      tenant: other,
      password: 'foreign-pass-1',
    })
    const worker = (await directory.principals({ search: USER.username })).items[0]
    const admin = await operatorApi(TENANT_ADMIN)
    const mine = `${unique('nop')}@${TENANT.domain}`
    await expect(
      admin.directory.createPrincipal({ name: mine, emails: [mine], roles: ['operator'] }),
    ).rejects.toMatchObject({ status: 403 })
    await expect(admin.directory.updatePrincipal(worker?.id as string, { roles: ['operator'] })).rejects.toMatchObject({
      status: 403,
    })
    expect((await directory.principal(worker?.id as string)).roles ?? []).toEqual([])
    for (const call of [
      () => admin.directory.updatePrincipal(foreign.id, { displayName: 'taken' }),
      () => admin.directory.setPassword(foreign.id, 'taken-over-1'),
      () => admin.directory.signOutEverywhere(foreign.id),
      () => admin.directory.credentials(foreign.id),
      () => admin.directory.deletePrincipal(foreign.id),
    ])
      await expect(call()).rejects.toMatchObject({ status: 404 })
    expect((await jmapStatus(foreign.name, 'foreign-pass-1')).status).toBe(200)
    expect((await directory.principal(foreign.id)).displayName).toBeUndefined()
    await directory.deletePrincipal(foreign.id)
    await directory.deleteDomain(`${other}.test`)
    await directory.deleteTenant(other)
  })

  test('AD-ACC-006: a shared mailbox and a resource are created without a password; a shared mailbox has no credential cards', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    await asOperator(page)
    await page.getByRole('link', { name: 'Accounts', exact: true }).click()
    const form = newForm(page)

    const shared = `${unique('shared')}@admin.test`
    await form.getByLabel('Kind').selectOption({ label: 'Shared mailbox' })
    await expect(form.getByLabel('Password', { exact: true })).toHaveCount(0)
    await expect(form.getByLabel('Repeat password')).toHaveCount(0)
    await expect(form).toContainText('has no password')
    await form.getByLabel('Email address').fill(shared)
    await form.getByRole('button', { name: 'Create account' }).click()
    await expect(page.getByRole('heading', { level: 1, name: shared })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Set password' })).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'App passwords' })).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Who can use this mailbox' })).toBeVisible()
    const s = await directory.principal(principalId(page))
    expect(s.kind).toBe('shared')
    expect(await directory.credentials(s.id)).toEqual([])

    const room = `${unique('room')}@admin.test`
    await page.getByRole('link', { name: '← All accounts' }).click()
    await form.getByLabel('Kind').selectOption({ label: 'Resource (room, equipment)' })
    await form.getByLabel('Email address').fill(room)
    await form.getByLabel('Display name').fill('Boardroom')
    await form.getByRole('button', { name: 'Create account' }).click()
    await expect(page.getByRole('heading', { level: 1, name: `Boardroom <${room}>` })).toBeVisible()
    const r = await directory.principal(principalId(page))
    expect(r.kind).toBe('resource')
    expect(r.account).not.toBeNull()
    expect(await directory.credentials(r.id)).toEqual([])
    expect(errors).toEqual([])
  })

  test('AD-ACC-007: an operator picks the tenant; a tenant admin has no tenant choice and its accounts land in its tenant', async ({
    page,
    browser,
  }) => {
    const { directory } = await operatorApi()
    const tenant = unique('t').toLowerCase()
    await directory.putTenant({ id: tenant, name: 'Seven Inc' })
    await asOperator(page)
    await page.getByRole('link', { name: 'Accounts', exact: true }).click()
    const op = `${unique('seven')}@admin.test`
    const form = newForm(page)
    await form.getByLabel('Email address').fill(op)
    const choice = form.getByRole('combobox', { name: 'Tenant', exact: true })
    await expect(choice.locator('option')).toContainText(['None', `Seven Inc (${tenant})`], { useInnerText: true })
    await choice.selectOption(tenant)
    await form.getByRole('button', { name: 'Create account' }).click()
    await expect(page.getByRole('region', { name: 'Profile' }).getByRole('combobox', { name: 'Tenant' })).toHaveValue(
      tenant,
    )
    const made = await directory.principal(principalId(page))
    expect(made.tenant).toBe(tenant)

    const context = await browser.newContext({ baseURL: url() })
    const admin = await context.newPage()
    await signIn(admin, TENANT_ADMIN.username, TENANT_ADMIN.password)
    await admin.getByRole('link', { name: 'Accounts', exact: true }).click()
    await expect(newForm(admin).getByRole('combobox', { name: 'Tenant', exact: true })).toHaveCount(0)
    const mine = `${unique('seven')}@${TENANT.domain}`
    await newForm(admin).getByLabel('Email address').fill(mine)
    await newForm(admin).getByRole('button', { name: 'Create account' }).click()
    await expect(admin.getByRole('heading', { level: 1, name: mine })).toBeVisible()
    await expect(admin.getByRole('region', { name: 'Profile' }).getByRole('combobox', { name: 'Tenant' })).toHaveCount(
      0,
    )
    expect((await directory.principal(principalId(admin))).tenant).toBe(TENANT.id)
    await context.close()
    await directory.deletePrincipal(made.id)
    await directory.deletePrincipal((await directory.principals({ search: mine })).items[0]?.id as string)
    await directory.deleteTenant(tenant)
  })

  test('AD-ACC-008: the same address twice is refused as existing; a tenant admin cannot create outside its domains', async ({
    page,
    browser,
  }) => {
    const { directory } = await operatorApi()
    const name = `${unique('dup')}@admin.test`
    await asOperator(page)
    await page.getByRole('link', { name: 'Accounts', exact: true }).click()
    const form = newForm(page)
    await form.getByLabel('Email address').fill(name)
    await form.getByRole('button', { name: 'Create account' }).click()
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible()
    await page.getByRole('link', { name: '← All accounts' }).click()
    await form.getByLabel('Email address').fill(name)
    await form.getByRole('button', { name: 'Create account' }).click()
    await expect(form.getByRole('alert')).toContainText('That already exists.')
    await expect(page.getByRole('heading', { level: 1, name: 'Accounts' })).toBeVisible()
    expect((await directory.principals({ search: name })).items).toHaveLength(1)

    // another tenant's domain, and a domain no tenant has
    const other = unique('o').toLowerCase()
    const domain = `${other}.test`
    await directory.putTenant({ id: other, name: 'Other' })
    await directory.putDomain({ name: domain, tenant: other, kind: 'local' })
    const context = await browser.newContext({ baseURL: url() })
    const admin = await context.newPage()
    await signIn(admin, TENANT_ADMIN.username, TENANT_ADMIN.password)
    await admin.getByRole('link', { name: 'Accounts', exact: true }).click()
    for (const foreign of [`x@${domain}`, `x@${unique('nowhere')}.test`]) {
      await newForm(admin).getByLabel('Email address').fill(foreign)
      await newForm(admin).getByRole('button', { name: 'Create account' }).click()
      await expect(newForm(admin).getByRole('alert')).toHaveText('You do not have permission to do that.')
    }
    expect((await directory.principals({ search: `x@${domain}` })).items).toEqual([])
    await context.close()
    await directory.deletePrincipal((await directory.principals({ search: name })).items[0]?.id as string)
    await directory.deleteDomain(domain)
    await directory.deleteTenant(other)
  })
})

test.describe('account page', () => {
  test('AD-ACC-009: Disable signs the account out and stops its sign-in; Enable lets it back', async ({ page }) => {
    const errors = watchErrors(page)
    const user = await person('off')
    const { directory } = await operatorApi()
    const appPassword = await directory.createAppPassword(user.id, { label: 'Phone', scopes: ['http'] })
    expect((await jmapStatus(user.name, appPassword.secret)).status).toBe(200)
    const web = await webSession(page, user)
    await asOperator(page)
    await page.goto(`/admin/#/accounts/${encodeURIComponent(user.id)}`)
    await page.getByRole('button', { name: 'Disable account' }).click()
    await expect(toast(page, `Disabled ${user.name}`)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Enable account' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Disable account' })).toHaveCount(0)
    const header = page.locator('.subbar .meta-inline')
    await expect(header).toContainText('disabled')
    // its open session is over and it cannot sign in again
    await web.page.reload()
    await expect(web.page.getByLabel('Username or email')).toBeVisible()
    await web.page.getByLabel('Username or email').fill(user.name)
    await web.page.getByLabel('Password').fill(user.password)
    await web.page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect(web.page.getByRole('alert')).toBeVisible()
    await expect(web.page.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0)
    expect(
      (await fetch(`${url()}/.well-known/jmap`, { headers: { authorization: basic(user, user.password) } })).status,
    ).toBe(401)
    await page.getByRole('link', { name: '← All accounts' }).click()
    await page.getByRole('search', { name: 'Find accounts' }).getByLabel('Search').fill(user.name)
    await expect(accountsTable(page).getByRole('row').filter({ hasText: user.name })).toContainText('disabled')

    await page.goto(`/admin/#/accounts/${encodeURIComponent(user.id)}`)
    await page.getByRole('button', { name: 'Enable account' }).click()
    await expect(toast(page, `Enabled ${user.name}`)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Disable account' })).toBeVisible()
    await expect(header).toContainText('active')
    await web.page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect(web.page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible()
    await web.close()
    expect(errors).toEqual([])
  })

  test('AD-ACC-010: the profile saves name, addresses in order, tenant, quota and roles; bad addresses are named', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const tenant = unique('p').toLowerCase()
    await directory.putTenant({ id: tenant, name: 'Profile Inc' })
    const user = await person('prof')
    await asOperator(page)
    await page.goto(`/admin/#/accounts/${encodeURIComponent(user.id)}`)
    const profile = page.getByRole('region', { name: 'Profile' })
    await profile.getByLabel('Addresses (one per line)').fill(`${user.name}\nnot-an-address\nx@@y`)
    await profile.getByRole('button', { name: 'Save' }).click()
    await expect(profile.getByRole('alert')).toHaveText('Not valid addresses: not-an-address, x@@y')
    expect((await directory.principal(user.id)).emails).toEqual([user.name])

    const [z, a] = [`z-${unique('al')}@admin.test`, `a-${unique('al')}@admin.test`]
    await profile.getByLabel('Display name').fill('Pat Profile')
    await profile.getByLabel('Addresses (one per line)').fill(`${user.name}\n${z}\n${a}`)
    await profile.getByRole('combobox', { name: 'Tenant' }).selectOption(tenant)
    await profile.getByRole('textbox', { name: /^Storage/ }).fill('500 MB')
    await profile.getByLabel('Messages').fill('42')
    await profile.getByLabel('Mailboxes').fill('7')
    await profile.getByLabel('Tenant admin (this tenant)').check()
    await profile.getByRole('button', { name: 'Save' }).click()
    await expect(toast(page, `Saved ${user.name}`)).toBeVisible()
    const saved = await directory.principal(user.id)
    expect(saved).toMatchObject({
      displayName: 'Pat Profile',
      emails: [user.name, z, a],
      tenant,
      roles: ['tenant-admin'],
      quota: { storage: 500 * 1024 ** 2, messages: 42, mailboxes: 7 },
    })
    await page.reload()
    await expect(page.getByRole('heading', { level: 1, name: `Pat Profile <${user.name}>` })).toBeVisible()
    await expect(profile.getByLabel('Addresses (one per line)')).toHaveValue(`${user.name}\n${z}\n${a}`)
    await expect(profile.getByRole('textbox', { name: /^Storage/ })).toHaveValue('500 MB')
    await expect(profile.getByRole('combobox', { name: 'Tenant' })).toHaveValue(tenant)
    await expect(profile.getByLabel('Tenant admin (this tenant)')).toBeChecked()
    expect(errors).toEqual([])
    await directory.deletePrincipal(user.id)
    await directory.deleteTenant(tenant)
  })

  test('AD-ACC-012: a password set by an admin works at once, the old one and the web sessions end, and app passwords end only when asked', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const user = await person('pw')
    const keep = await directory.createAppPassword(user.id, { label: 'Kept', scopes: ['http'] })
    const web = await webSession(page, user)
    expect((await jmapStatus(user.name, keep.secret)).status).toBe(200)
    await asOperator(page)
    await page.goto(`/admin/#/accounts/${encodeURIComponent(user.id)}`)
    const card = page.getByRole('region', { name: 'Set password' })
    const submit = async (pw: string) => {
      await card.getByLabel('New password', { exact: true }).fill(pw)
      await card.getByLabel('Repeat new password').fill(pw)
      await card.getByRole('button', { name: 'Set password' }).click()
    }
    await expect(card).toContainText('1 app password')
    await submit('brand-new-pass-1')
    await expect(toast(page, `Password set for ${user.name}; its sessions were signed out`)).toBeVisible()
    expect((await jmapStatus(user.name, 'brand-new-pass-1')).status).toBe(200)
    expect((await jmapStatus(user.name, user.password)).status).toBe(401)
    await web.page.reload()
    await expect(web.page.getByLabel('Username or email')).toBeVisible()
    // the app password was not asked to go
    expect((await jmapStatus(user.name, keep.secret)).status).toBe(200)

    await card.getByRole('checkbox', { name: 'Also revoke app passwords (sign out mail apps)' }).check()
    await submit('brand-new-pass-2')
    await expect(
      toast(page, `Password set for ${user.name}; its sessions and app passwords were signed out`),
    ).toBeVisible()
    await expect(card.getByRole('checkbox', { name: /Also revoke/ })).not.toBeChecked()
    await expect(card.getByLabel('New password', { exact: true })).toHaveValue('')
    await expect(card).toContainText('0 app passwords')
    expect((await jmapStatus(user.name, keep.secret)).status).toBe(401)
    expect((await jmapStatus(user.name, 'brand-new-pass-2')).status).toBe(200)
    await web.close()
    expect(errors).toEqual([])
  })

  test('AD-ACC-012 (own account): an operator changing its own password after 5 minutes is asked to confirm it', async ({
    page,
  }) => {
    const { directory } = await operatorApi()
    const op = `${unique('self')}@admin.test`
    const me = await directory.createPrincipal({
      name: op,
      emails: [op],
      roles: ['operator'],
      password: 'self-pass-word-1',
    })
    await signIn(page, op, 'self-pass-word-1')
    await page.goto(`/admin/#/accounts/${encodeURIComponent(me.id)}`)
    const card = page.getByRole('region', { name: 'Set password' })
    await withFrozenClock(
      async () => {
        await card.getByLabel('New password', { exact: true }).fill('self-pass-word-2')
        await card.getByLabel('Repeat new password').fill('self-pass-word-2')
        await card.getByRole('button', { name: 'Set password' }).click()
        const dialog = page.getByRole('dialog', { name: 'Confirm your password' })
        await expect(dialog).toBeVisible()
        await expect(dialog).toContainText('This change needs a sign-in from the last 5 minutes.')
        await dialog.getByLabel('Password').fill('wrong-password-9')
        await dialog.getByRole('button', { name: 'Confirm' }).click()
        await expect(dialog.getByRole('alert')).toBeVisible()
        await dialog.getByLabel('Password').fill('self-pass-word-1')
        await dialog.getByRole('button', { name: 'Confirm' }).click()
        await expect(toast(page, `Password set for ${op}`)).toBeVisible()
      },
      Date.now() + 10 * 60_000,
    )
    expect((await jmapStatus(op, 'self-pass-word-2')).status).toBe(200)
    await directory.deletePrincipal(me.id)
  })

  test('AD-ACC-013: an app password is shown once, copied, limited to the protocols ticked, and revoked', async ({
    page,
    context,
  }) => {
    const errors = watchErrors(page)
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    const user = await person('app')
    await asOperator(page)
    await page.goto(`/admin/#/accounts/${encodeURIComponent(user.id)}`)
    const apps = page.getByRole('region', { name: 'App passwords' })
    await expect(apps.getByText('No app passwords.')).toBeVisible()
    await expect(apps.getByRole('group', { name: 'Protocols (none = all)' }).getByRole('checkbox')).toHaveText([
      '',
      '',
      '',
      '',
      '',
    ])

    // every protocol ticked, one by one
    const create = async (label: string, protocols: string[]) => {
      await apps.getByLabel('Label').fill(label)
      for (const p of protocols) await apps.getByLabel(p, { exact: true }).check()
      await apps.getByRole('button', { name: 'Create app password' }).click()
    }
    await create('Everything', [])
    const secret = apps.getByRole('status')
    await expect(secret).toContainText('New app password Everything. Copy it now: it is not shown again.')
    const first = (await secret.locator('[data-secret]').textContent()) as string
    expect(first.length).toBeGreaterThan(10)
    await secret.getByRole('button', { name: 'Copy app password' }).click()
    await expect(secret.getByRole('button', { name: 'Copy app password' })).toContainText('Copied')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(first)
    await secret.getByRole('button', { name: 'Done' }).click()
    await expect(apps.getByRole('status')).toHaveCount(0)
    await expect(page.getByText(first)).toHaveCount(0)

    await create('Mail only', ['POP3', 'SMTP'])
    const mailOnly = (await apps.locator('[data-secret]').textContent()) as string
    await apps.getByRole('button', { name: 'Done' }).click()
    await create('Web only', ['HTTP', 'FILES'])
    const web = (await apps.locator('[data-secret]').textContent()) as string
    await apps.getByRole('button', { name: 'Done' }).click()
    const table = apps.getByRole('table', { name: 'App passwords' })
    await expect(table.getByRole('row').filter({ hasText: 'Everything' })).toContainText('all')
    await expect(table.getByRole('row').filter({ hasText: 'Mail only' })).toContainText('pop3, smtp')
    await expect(table.getByRole('row').filter({ hasText: 'Web only' })).toContainText('http, files')
    await expect(table.getByRole('row').filter({ hasText: 'Web only' })).toContainText('never')
    // the scopes are enforced where they are used: the HTTP/JMAP service accepts the web one, and not the mail one
    expect((await jmapStatus(user.name, web)).status).toBe(200)
    expect((await jmapStatus(user.name, mailOnly)).status).toBe(401)
    expect((await jmapStatus(user.name, first)).status).toBe(200)
    await page.reload()
    await expect(table.getByRole('row').filter({ hasText: 'Web only' })).not.toContainText('never')

    const row = table.getByRole('row').filter({ hasText: 'Web only' })
    await row.getByRole('button', { name: 'Revoke' }).click()
    await expect(row).toContainText('Revoke Web only?')
    await row.getByRole('button', { name: 'Confirm' }).click()
    await expect(toast(page, 'Revoked Web only')).toBeVisible()
    await expect(table.getByRole('row').filter({ hasText: 'Web only' })).toHaveCount(0)
    expect((await jmapStatus(user.name, web)).status).toBe(401)
    expect(errors).toEqual([])
  })

  test('AD-ACC-015: a connected app is listed with its scopes and history limit, and Disconnect ends its access', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const user = await person('oauth')
    await connectApp(
      url(),
      { username: user.name, password: user.password },
      'Assistant Desktop',
      ['mail:read', 'calendar:read'],
      '30',
    )
    await asOperator(page)
    await page.goto(`/admin/#/accounts/${encodeURIComponent(user.id)}`)
    const card = page.getByRole('region', { name: 'Connected apps' })
    const row = card.getByRole('row').filter({ hasText: 'Assistant Desktop' })
    await expect(row).toContainText('mail:read, calendar:read')
    await expect(row).toContainText('limited to the last 30 days')
    await expect(row).toContainText(/\d/)
    expect(await directory.grants(user.id)).toHaveLength(1)
    await row.getByRole('button', { name: 'Disconnect' }).click()
    await expect(row).toContainText('Disconnect Assistant Desktop? It loses access at once.')
    await row.getByRole('button', { name: 'Confirm' }).click()
    await expect(toast(page, 'Disconnected Assistant Desktop')).toBeVisible()
    await expect(card.getByText('No connected apps.')).toBeVisible()
    expect(await directory.grants(user.id)).toEqual([])
    expect(errors).toEqual([])
  })

  test('AD-ACC-016: Sign out everywhere ends sessions, connected apps and app passwords, and keeps the password', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const user = await person('everywhere')
    const appPassword = await directory.createAppPassword(user.id, { label: 'Phone', scopes: [] })
    await connectApp(url(), { username: user.name, password: user.password }, 'Assistant', ['mail:read'])
    const web = await webSession(page, user)
    await asOperator(page)
    await page.goto(`/admin/#/accounts/${encodeURIComponent(user.id)}`)
    const card = page.getByRole('region', { name: 'Sign out everywhere' })
    await card.getByRole('button', { name: 'Sign out everywhere' }).click()
    await expect(card).toContainText(`Sign ${user.name} out of every session, app and app password?`)
    await card.getByRole('button', { name: 'Cancel' }).click()
    expect(await directory.grants(user.id)).toHaveLength(1)
    await card.getByRole('button', { name: 'Sign out everywhere' }).click()
    await card.getByRole('button', { name: 'Confirm' }).click()
    await expect(toast(page, `${user.name} was signed out everywhere`)).toBeVisible()
    await web.page.reload()
    await expect(web.page.getByLabel('Username or email')).toBeVisible()
    expect(await directory.grants(user.id)).toEqual([])
    expect((await jmapStatus(user.name, appPassword.secret)).status).toBe(401)
    await page.reload()
    await expect(page.getByRole('region', { name: 'App passwords' }).getByText('No app passwords.')).toBeVisible()
    await expect(page.getByRole('region', { name: 'Connected apps' }).getByText('No connected apps.')).toBeVisible()
    // the password is unchanged
    expect((await jmapStatus(user.name, user.password)).status).toBe(200)
    await web.page.getByLabel('Username or email').fill(user.name)
    await web.page.getByLabel('Password').fill(user.password)
    await web.page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect(web.page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible()
    await web.close()
    expect(errors).toEqual([])
  })

  test('AD-ACC-017: Delete removes the account with its mail and shares, refuses a legal hold, and the address starts empty again', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const sender = await person('del-from')
    const user = await person('del')
    const shared = `${unique('del-shared')}@admin.test`
    const box = await directory.createPrincipal({ kind: 'shared', name: shared, emails: [shared] })
    await post(sender, [user.name], 'Mail that will be deleted')
    await new Mailbox(user).waitFor('Mail that will be deleted')
    const { sharing } = await operatorApi()
    const friend = await person('del-friend')
    await sharing.setShare(box.account as string, user.id, { rights: { mailbox: 'lr' }, send: null })
    await sharing.setShare(user.account as string, friend.id, { rights: { mailbox: 'lr' }, send: null })

    await asOperator(page)
    // a legal hold: refused, nothing deleted
    await page.goto('/admin/#/retention')
    const holds = page.getByRole('region', { name: 'Legal holds' })
    await holds.getByLabel('Account (login or address)').fill(user.name)
    await holds.getByLabel('Reason').fill('audit case')
    await holds.getByRole('button', { name: 'Place hold' }).click()
    const hold = holds.getByRole('row').filter({ hasText: user.name })
    await expect(hold).toContainText('Active')
    await page.goto(`/admin/#/accounts/${encodeURIComponent(user.id)}`)
    const card = page.getByRole('region', { name: 'Delete', exact: true })
    await card.getByRole('button', { name: 'Delete account' }).click()
    await card.getByRole('button', { name: 'Confirm' }).click()
    await expect(card.getByRole('alert')).toContainText('cannot delete')
    expect((await directory.principal(user.id)).name).toBe(user.name)
    expect(await new Mailbox(user).subjects()).toContain('Mail that will be deleted')

    await page.goto('/admin/#/retention')
    const again = page.getByRole('region', { name: 'Legal holds' }).getByRole('row').filter({ hasText: user.name })
    await again.getByRole('button', { name: 'Release' }).click()
    await again.getByRole('button', { name: 'Confirm' }).click()
    await expect(again.getByRole('button', { name: 'Release' })).toHaveCount(0)

    await page.goto(`/admin/#/accounts/${encodeURIComponent(user.id)}`)
    await expect(page.getByRole('region', { name: 'Delete', exact: true })).toContainText(
      'Deletes its mail, calendars, contacts, files, Sieve scripts, shares and credentials for good.',
    )
    await card.getByRole('button', { name: 'Delete account' }).click()
    await expect(card).toContainText(
      `Delete ${user.name} with all its mail, calendars, contacts and files? This cannot be undone.`,
    )
    await card.getByRole('button', { name: 'Confirm' }).click()
    await expect(toast(page, `Deleted ${user.name}`)).toBeVisible()
    await expect(page.getByRole('heading', { level: 1, name: 'Accounts' })).toBeVisible()
    expect((await jmapStatus(user.name, user.password)).status).toBe(401)
    expect((await directory.principals({ search: user.name })).items).toEqual([])
    // the shared mailbox no longer lists it
    expect((await sharing.shares(box.account as string)).items.filter((s) => s.grantee === user.id)).toEqual([])
    expect(Object.keys((await new Mailbox(friend).session()).accounts)).not.toContain(user.account)
    // the same address again is a new, empty account
    const reborn = await directory.createPrincipal({ name: user.name, emails: [user.name], password: user.password })
    expect(reborn.account).not.toBeNull()
    expect(await new Mailbox(user).subjects()).not.toContain('Mail that will be deleted')
    expect(errors).toEqual([])
  })

  test('AD-ACC-018: a tenant admin gets the full page for its own users, "not found" for other tenants and 403 for an operator', async ({
    browser,
  }) => {
    const { directory } = await operatorApi()
    const tenant = unique('f').toLowerCase()
    await directory.putTenant({ id: tenant, name: 'Foreign' })
    await directory.putDomain({ name: `${tenant}.test`, tenant, kind: 'local' })
    const foreign = await directory.createPrincipal({ name: `u@${tenant}.test`, emails: [`u@${tenant}.test`], tenant })
    const opName = `${unique('opa')}@${TENANT.domain}`
    const operatorInTenant = await directory.createPrincipal({
      name: opName,
      emails: [opName],
      tenant: TENANT.id,
      roles: ['operator'],
    })
    const worker = (await directory.principals({ search: USER.username })).items[0]
    const context = await browser.newContext({ baseURL: url() })
    const page = await context.newPage()
    const errors = watchErrors(page)
    await signIn(page, TENANT_ADMIN.username, TENANT_ADMIN.password)
    await page.goto(`/admin/#/accounts/${encodeURIComponent(worker?.id as string)}`)
    await expect(page.getByRole('heading', { level: 1, name: USER.username })).toBeVisible()
    for (const card of [
      'Profile',
      'Storage',
      'Delegation',
      'Masked addresses',
      'Set password',
      'App passwords',
      'Sign out everywhere',
      'Delete',
    ]) {
      await expect(page.getByRole('region', { name: card, exact: true }), card).toBeVisible()
    }
    await expect(page.getByRole('region', { name: 'Connected apps' })).toHaveCount(0)
    const profile = page.getByRole('region', { name: 'Profile' })
    await expect(profile.getByRole('combobox', { name: 'Tenant' })).toHaveCount(0)
    await expect(profile.getByLabel('Operator (everything)')).toHaveCount(0)
    await expect(profile.getByLabel('Tenant admin (this tenant)')).toBeVisible()

    await page.goto(`/admin/#/accounts/${encodeURIComponent(foreign.id)}`)
    await expect(page.getByRole('alert')).toHaveText(
      'Not found. It may have been deleted, or it belongs to another tenant.',
    )
    await expect(page.getByRole('region', { name: 'Profile' })).toHaveCount(0)
    await page.goto(`/admin/#/accounts/${encodeURIComponent(operatorInTenant.id)}`)
    await expect(page.getByRole('alert')).toHaveText('You do not have permission to do that.')
    await expect(page.getByRole('region', { name: 'Profile' })).toHaveCount(0)
    expect(errors).toEqual([])
    await context.close()
    await directory.deletePrincipal(operatorInTenant.id)
    await directory.deletePrincipal(foreign.id)
    await directory.deleteDomain(`${tenant}.test`)
    await directory.deleteTenant(tenant)
  })

  test('AD-ACC-019: a principal with no mailbox account (a group) has no Storage, Delegation or Masked cards', async ({
    page,
  }) => {
    const { directory } = await operatorApi()
    const name = `${unique('noacct')}@admin.test`
    const group = await directory.createPrincipal({ kind: 'group', name, emails: [name] })
    expect(group.account).toBeNull()
    await asOperator(page)
    await page.goto(`/admin/#/accounts/${encodeURIComponent(group.id)}`)
    await expect(page.getByRole('region', { name: 'Profile' })).toBeVisible()
    for (const card of ['Storage', 'Delegation', 'Who can use this mailbox', 'Masked addresses'])
      await expect(page.getByRole('region', { name: card, exact: true }), card).toHaveCount(0)
    await directory.deletePrincipal(group.id)
  })
})
