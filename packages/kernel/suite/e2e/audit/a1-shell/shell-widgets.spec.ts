import type { Page } from '@playwright/test'
import { sendMail } from '../../../test/admin-ui/support/smtp.ts'
import { clientsOf, evidence, expect, newUser, OPERATOR, queueOne, signIn, test, unique } from './support.ts'

const h1 = (page: Page, name: string | RegExp) => page.getByRole('heading', { level: 1, name })

/** An operator who is signed in and then loses the role, on the dashboard; `watch` stays strict. */
async function demotedOperator(page: Page) {
  const { directory } = await clientsOf(OPERATOR)
  const name = `${unique('demoted')}@admin.test`
  const person = await directory.createPrincipal({
    name,
    emails: [name],
    password: 'user-password-1',
    roles: ['operator'],
  })
  await signIn(page, name, 'user-password-1')
  await expect(h1(page, 'Dashboard')).toBeVisible()
  await expect(page.getByRole('region', { name: 'Server summary' })).toContainText('Ready')
  await directory.updatePrincipal(person.id, { roles: [] })
}

const OPERATOR_REFUSED =
  'The server refused this operator route: the queue, explain and metrics routes need an operator sign-in, the http.ini admin token, or a loopback client when no token is set.'

test('AD-SHELL-019: the menu stays as read at sign-in and the person stays signed in after the role is removed', async ({
  page,
  watch,
}) => {
  watch.allow(/status of 40[13]/)
  await demotedOperator(page)
  const links = page.getByRole('navigation', { name: 'Sections' }).getByRole('link')
  await expect(links).toHaveCount(15)
  await page.goto('/admin/#/accounts')
  await expect(page.getByRole('alert').first()).toContainText('You do not have permission to do that.')
  await expect(page.getByText('Your session has ended')).toHaveCount(0)
  await expect(links).toHaveCount(15)
  await page.reload()
  await expect(links).toHaveCount(1)
})

test('AD-SHELL-019: the Queue of a person who lost the operator role says the operator route was refused', async ({
  page,
  watch,
}) => {
  test.fail(
    true,
    'BUG a1-shell-03: the core answers 403 "operator role required", which the UI shows raw and in English',
  )
  watch.allow(/status of 403/)
  await demotedOperator(page)
  await page.goto('/admin/#/queue')
  await expect(page.getByRole('alert').first()).toBeVisible()
  await evidence(page, 'a1-shell-03')
  await expect(page.getByRole('alert').first()).toContainText(OPERATOR_REFUSED, { timeout: 3000 })
})

test('AD-SHELL-019: the Dashboard Refresh of a person who lost the operator role does not break the page', async ({
  page,
  watch,
}) => {
  test.fail(true, 'BUG a1-shell-02: Refresh reads a /readyz without checks and the dashboard throws a TypeError')
  watch.allow(/status of 403/)
  await demotedOperator(page)
  await page.getByRole('button', { name: 'Refresh' }).click()
  await page.waitForLoadState('networkidle')
  await evidence(page, 'a1-shell-02')
  await expect(page.getByRole('alert').first()).toContainText(OPERATOR_REFUSED, { timeout: 3000 })
  expect(watch.errors.filter((e) => e.startsWith('pageerror'))).toEqual([])
})

test('AD-SHELL-020: a destructive button asks first; Cancel restores it and changes nothing, Confirm acts', async ({
  page,
}) => {
  const { directory, bans } = await clientsOf(OPERATOR)
  const tenant = unique('tn')
  await directory.putTenant({ id: tenant, name: 'Confirm test' })
  const alias = `${unique('al')}@admin.test`
  await directory.putAlias(alias, [`${unique('target')}@admin.test`])
  const ip = `203.0.113.${Math.floor(Math.random() * 200) + 20}`
  await bans.ban(ip, 600, 'audit')
  const user = await newUser('confirm')
  await signIn(page, OPERATOR.username, OPERATOR.password)

  const cases: {
    hash: string
    scope: (p: Page) => ReturnType<Page['locator']>
    button: string
    question: RegExp
    gone: () => Promise<boolean>
  }[] = [
    {
      hash: 'tenants',
      scope: (p) => p.getByRole('row').filter({ hasText: tenant }),
      button: 'Delete',
      question: new RegExp(`${tenant}`),
      gone: async () => !(await directory.tenants()).some((x) => x.id === tenant),
    },
    {
      hash: 'aliases',
      scope: (p) => p.getByRole('row').filter({ hasText: alias }),
      button: 'Delete',
      question: new RegExp(alias),
      gone: async () => !(await directory.aliases()).some((x) => x.address === alias),
    },
    {
      hash: 'bans',
      scope: (p) => p.getByRole('row').filter({ hasText: ip }),
      button: 'Unban',
      question: new RegExp(ip),
      gone: async () => !(await bans.list()).some((x) => x.target === ip),
    },
    {
      hash: `accounts/${user.id}`,
      scope: (p) => p.getByRole('region', { name: 'Delete' }),
      button: 'Delete account',
      question: /Delete .* with all its mail/,
      gone: async () => (await directory.findAddress(user.name)) === undefined,
    },
  ]
  for (const c of cases) {
    await page.goto(`/admin/#/${c.hash}`)
    const scope = c.scope(page)
    await scope.getByRole('button', { name: c.button, exact: true }).click()
    await expect(scope).toContainText(c.question)
    await expect(scope.getByRole('button', { name: 'Confirm' })).toBeVisible()
    await scope.getByRole('button', { name: 'Cancel' }).click()
    await expect(scope.getByRole('button', { name: c.button, exact: true }), c.hash).toBeVisible()
    await expect(scope.getByRole('button', { name: 'Confirm' })).toHaveCount(0)
    expect(await c.gone(), `${c.hash}: cancelled, still there`).toBe(false)
    await scope.getByRole('button', { name: c.button, exact: true }).click()
    await scope.getByRole('button', { name: 'Confirm' }).click()
    await expect.poll(c.gone, { message: `${c.hash}: confirmed, gone` }).toBe(true)
  }
})

test.describe('copy buttons', () => {
  test.beforeEach(async ({ context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  })
  const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText())

  test('AD-SHELL-021: Copy puts the text on the clipboard, says Copied for a moment, then says Copy again', async ({
    page,
  }) => {
    const user = await newUser('copy')
    await signIn(page, user.name, user.password)
    // the key of the two-step enrolment
    const two = page.getByRole('region', { name: 'Two-step sign-in' })
    await two.getByRole('button', { name: 'Set up two-step sign-in' }).click()
    const key = ((await two.locator('[data-totp-secret]').textContent()) ?? '').trim()
    await two.getByRole('button', { name: /^Copy/ }).click()
    await expect(two.getByRole('button', { name: /^Copy/ })).toContainText('Copied')
    expect(await clipboard(page)).toBe(key)
    await expect(two.getByRole('button', { name: /^Copy/ })).toHaveText('Copy')
    // the WebDAV address of the files
    const files = page.getByRole('region', { name: 'Files' })
    const address = ((await files.locator('.mono').textContent()) ?? '').trim()
    expect(address).toMatch(/\/dav\/files\/.+\/$/)
    await files.getByRole('button', { name: /^Copy/ }).click()
    expect(await clipboard(page)).toBe(address)
    // the app password's secret, shown once
    const apps = page.getByRole('region', { name: 'App passwords' })
    await apps.getByLabel('Label').fill('Copy test')
    await apps.getByRole('button', { name: 'Create app password' }).click()
    const secret = ((await apps.locator('[data-secret]').textContent()) ?? '').trim()
    await apps.getByRole('button', { name: /^Copy/ }).first().click()
    expect(await clipboard(page)).toBe(secret)
  })

  test('AD-SHELL-021: a DNS record of the domain page is copyable', async ({ page }) => {
    await signIn(page, OPERATOR.username, OPERATOR.password)
    await page.goto('/admin/#/domains/acme.test')
    const records = page.getByRole('table', { name: 'DNS records to publish' })
    const row = records.getByRole('row').nth(1)
    await row.getByRole('button', { name: /^Copy/ }).first().click()
    await expect(row.getByRole('button', { name: /^Copy/ }).first()).toContainText('Copied')
    const text = await clipboard(page)
    expect(text.length).toBeGreaterThan(2)
    expect(await row.textContent()).toContain(text.slice(0, 20))
  })

  test('AD-SHELL-021: a refused clipboard write says Not copied', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator.clipboard, 'writeText', {
        value: () => Promise.reject(new DOMException('denied', 'NotAllowedError')),
      })
    })
    const user = await newUser('nocopy')
    await signIn(page, user.name, user.password)
    const files = page.getByRole('region', { name: 'Files' })
    await files.getByRole('button', { name: /^Copy/ }).click()
    await expect(files.getByRole('button', { name: /^Copy/ })).toContainText('Not copied')
    await expect(files.getByRole('button', { name: /^Copy/ })).toHaveText('Copy')
  })
})

test('AD-SHELL-022: a detail page has a named link back to its list', async ({ page }) => {
  const { directory } = await clientsOf(OPERATOR)
  const group = await directory.createPrincipal({
    kind: 'group',
    name: `${unique('crumb')}@admin.test`,
    emails: [`${unique('crumb')}@admin.test`],
  })
  const sender = await newUser('crumbq')
  await queueOne(sender)
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const cases: [string, string, string, string | RegExp][] = [
    [`groups/${group.id}`, '← All groups and lists', '#/groups', 'Groups & lists'],
    ['domains/new', '← All domains', '#/domains', 'Domains'],
    ['domains/acme.test/setup', '← All domains', '#/domains', 'Domains'],
    ['domains/acme.test', '← All domains', '#/domains', 'Domains'],
    ['queue/anything', '← Queue', '#/queue', 'Queue'],
  ]
  for (const [hash, name, href, heading] of cases) {
    await page.goto(`/admin/#/${hash}`)
    const back = page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name })
    await expect(back, hash).toHaveAttribute('href', href)
    await back.click()
    await expect(h1(page, heading), hash).toBeVisible()
    expect(new URL(page.url()).hash).toBe(href)
  }
})

test('AD-SHELL-022: the held post page links back to the held posts', async ({ page }) => {
  const { directory, todo } = await (async () => {
    const c = await clientsOf(OPERATOR)
    return { directory: c.directory, todo: c.todo }
  })()
  const { lists } = await import('./support.ts').then((m) => m.operatorApi())
  const name = `${unique('heldback')}@admin.test`
  const list = await directory.createPrincipal({ kind: 'list', name, emails: [name] })
  try {
    await lists.put(list.id, { post: 'moderated' })
    const writer = await newUser('writer')
    await sendMail({
      port: Number(process.env.ADMIN_E2E_SUBMISSION),
      from: writer.name,
      to: [name],
      auth: { username: writer.name, password: writer.password },
      data: [`From: ${writer.name}`, `To: ${name}`, 'Subject: Held for the crumb test', '', 'Hello.', '.'].join('\r\n'),
    })
    await expect
      .poll(async () => (await todo.counts()).heldLists.find((l) => l.list === list.id)?.held, { timeout: 20_000 })
      .toBe(1)
    await signIn(page, OPERATOR.username, OPERATOR.password)
    await page.goto(`/admin/#/groups/${list.id}/held`)
    await page.getByRole('link', { name: 'Held for the crumb test' }).first().click()
    const back = page
      .getByRole('navigation', { name: 'Breadcrumb' })
      .getByRole('link', { name: '← Back to the held posts' })
    await expect(back).toBeVisible()
    await back.click()
    await expect(h1(page, name)).toBeVisible()
  } finally {
    await lists.remove(list.id)
    await directory.deletePrincipal(list.id)
  }
})

test('AD-SHELL-019: an operator route answers 401 to a caller with no credential, loopback or not', async ({
  request,
}) => {
  // the sentence the UI shows for a refused operator route also names "a loopback client when no token is set"; the
  // server asks for a credential from every caller (observation a1-shell-O4)
  for (const path of ['/api/v1/queue/stats', '/api/v1/queue', '/api/v1/metrics.json']) {
    const res = await request.get(path, { failOnStatusCode: false })
    expect([401, 404], path).toContain(res.status())
  }
  expect((await request.get('/api/v1/queue/stats', { failOnStatusCode: false })).status()).toBe(401)
})
