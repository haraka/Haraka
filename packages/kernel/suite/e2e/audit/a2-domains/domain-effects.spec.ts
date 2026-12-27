import { expect, OPERATOR, signIn, test, unique } from './fixtures.ts'

test.use({ auditOptions: { extraServices: ['jmap', 'dav'], label: 'effects' }, seedTenants: false })

test('AD-DOM-015: switching file storage off for a domain shuts its accounts out of their files over WebDAV; they stay stored and come back when it is on again', async ({
  page,
  operator,
  suite,
}) => {
  const domain = `${unique('fil')}.test`
  await operator.directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  const user = await operator.directory.createPrincipal({
    name: `u@${domain}`,
    emails: [`u@${domain}`],
    password: 'user-password-1',
  })
  const auth = { authorization: `Basic ${Buffer.from(`u@${domain}:user-password-1`).toString('base64')}` }
  const file = `${suite.url}/dav/files/${encodeURIComponent(user.account as string)}/note.txt`
  expect((await fetch(file, { method: 'PUT', headers: auth, body: 'kept' })).status).toBe(201)
  expect(await (await fetch(file, { headers: auth })).text()).toBe('kept')

  await signIn(page, OPERATOR.username, OPERATOR.password)
  await page.goto(`/admin/#/domains/${domain}`)
  const card = page.getByRole('region', { name: 'Files', exact: true })
  await card.getByLabel('File storage for accounts of this domain').uncheck()
  await card.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('status').filter({ hasText: `Saved the files setting of ${domain}` })).toBeVisible()
  expect((await fetch(file, { headers: auth })).status).toBe(403)
  expect((await fetch(`${file}2`, { method: 'PUT', headers: auth, body: 'new' })).status).toBe(403)

  await card.getByLabel('File storage for accounts of this domain').check()
  await card.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await fetch(file, { headers: auth })).status).toBe(200)
  expect(await (await fetch(file, { headers: auth })).text()).toBe('kept')
})

test('AD-DOM-001: a tenant admin whose tenant has no domain sees the empty state', async ({
  browser,
  operator,
  suite,
}) => {
  await operator.directory.putTenant({ id: 'bare', name: 'Bare' })
  const boss = { username: 'bossbare@admin.test', password: 'bare-password-1' }
  await operator.directory.createPrincipal({
    name: boss.username,
    emails: [boss.username],
    tenant: 'bare',
    roles: ['tenant-admin'],
    password: boss.password,
  })
  const context = await browser.newContext({ baseURL: suite.url })
  const page = await context.newPage()
  await signIn(page, boss.username, boss.password)
  await page.goto('/admin/#/domains')
  await expect(page.getByRole('heading', { level: 1, name: 'Domains' })).toBeVisible()
  await expect(page.getByText('No domains yet.')).toBeVisible()
  await expect(page.getByText('Add a domain to generate DKIM keys and DNS records.')).toBeVisible()
  await expect(page.getByRole('table', { name: 'Domains' })).toHaveCount(0)
  await context.close()
})
