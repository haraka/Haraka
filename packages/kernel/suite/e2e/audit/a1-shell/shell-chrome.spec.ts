import type { Page } from '@playwright/test'
import {
  clientsOf,
  expect,
  newUser,
  nav,
  OPERATOR,
  signIn,
  startExtra,
  TENANT_ADMIN,
  test,
  unique,
  USER,
} from './support.ts'

const todoBody = (over: Record<string, unknown> = {}) => ({
  lists: 0,
  heldLists: [],
  dns: 0,
  certificates: 0,
  blocklists: 0,
  password: 0,
  video: 0,
  videoPages: [],
  total: 0,
  ...over,
})
const HREF: Record<string, string> = {
  'Groups & lists': 'groups',
  Domains: 'domains',
  Certificates: 'certificates',
  'My account': 'me',
  Accounts: 'accounts',
}
/** A section's badge; the link's own name includes the badge's, so the link is found by its target. */
const badge = (page: Page, link: string) => nav(page).locator(`a[href="#/${HREF[link]}"] .nav-badge`)
const mockTodo = (page: Page, body: Record<string, unknown>) =>
  page.route('**/api/v1/todo', (route) => route.fulfill({ json: todoBody(body) }))

const advice = (domain: string, over: Record<string, unknown> = {}) => ({
  domain,
  tenant: null,
  checkedAt: new Date().toISOString(),
  ok: true,
  checks: [{ id: 'dmarc', status: 'missing', required: false, found: [], message: 'No DMARC record.' }],
  ...over,
})

test('AD-SHELL-008: the to-do counts show as red badges with an accessible name; DNS advice is amber', async ({
  page,
}) => {
  await mockTodo(page, {
    lists: 3,
    heldLists: [{ list: 'l1', address: 'news@admin.test', held: 3 }],
    dns: 2,
    blocklists: 1,
    certificates: 2,
    password: 1,
    total: 9,
  })
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await expect(badge(page, 'Groups & lists')).toHaveAttribute('aria-label', '3 held posts to decide')
  await expect(badge(page, 'Domains')).toHaveAttribute(
    'aria-label',
    '2 domains with DNS problems, 1 listing of a sending address on a DNS blocklist',
  )
  await expect(badge(page, 'Domains')).toHaveAttribute('data-count', '3')
  await expect(badge(page, 'Certificates')).toHaveAttribute('aria-label', '2 failed certificate orders')
  await expect(badge(page, 'My account')).toHaveAttribute('aria-label', 'Change the generated admin password')
  for (const [link, kind] of [
    ['Groups & lists', 'error'],
    ['Domains', 'error'],
    ['Certificates', 'error'],
    ['My account', 'error'],
  ] as const)
    await expect(badge(page, link)).toHaveClass(new RegExp(`nav-badge-${kind}`))
  await expect(badge(page, 'Accounts')).toHaveCount(0)
})

test('AD-SHELL-008: an amber badge on Domains shows DNS advice only while no domain fails', async ({ page }) => {
  await mockTodo(page, {})
  let status = [advice('advice.test'), advice('advice2.test')]
  await page.route('**/api/v1/onboard/dns-status', (route) => route.fulfill({ json: { domains: status } }))
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await expect(badge(page, 'Domains')).toHaveClass(/nav-badge-warn/)
  await expect(badge(page, 'Domains')).toHaveAttribute('aria-label', '2 domains with DNS warnings')
  status = [
    ...status,
    advice('broken.test', {
      ok: false,
      checks: [{ id: 'mx', status: 'missing', required: true, found: [], message: 'No MX record.' }],
    }),
  ]
  await page.goto('/admin/#/accounts')
  await expect(badge(page, 'Domains')).toHaveClass(/nav-badge-error/)
  await expect(badge(page, 'Domains')).toHaveAttribute('aria-label', '1 domain with DNS problems')
})

test('AD-SHELL-008: the counts are read again on every navigation', async ({ page }) => {
  let reads = 0
  await page.route('**/api/v1/todo', (route) => {
    reads++
    return route.fulfill({ json: todoBody({ certificates: reads }) })
  })
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await expect(badge(page, 'Certificates')).toBeVisible()
  const before = reads
  await page.goto('/admin/#/accounts')
  await expect(badge(page, 'Certificates')).toHaveAttribute('data-count', String(before + 1))
  await page.goto('/admin/#/queue')
  await expect(badge(page, 'Certificates')).toHaveAttribute('data-count', String(before + 2))
})

test('AD-SHELL-009: DNS status, to-do counts and blocklists are read again every five minutes', async ({ page }) => {
  const reads = { todo: 0, dns: 0, blocklists: 0 }
  await page.route('**/api/v1/todo', (r) => {
    reads.todo++
    return r.continue()
  })
  await page.route('**/api/v1/onboard/dns-status', (r) => {
    reads.dns++
    return r.continue()
  })
  await page.route('**/api/v1/onboard/blocklists', (r) => {
    reads.blocklists++
    return r.continue()
  })
  await page.clock.install()
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible()
  await expect.poll(() => reads.todo).toBeGreaterThan(0)
  await page.waitForLoadState('networkidle')
  const settled = { ...reads }
  await page.clock.runFor(4 * 60_000)
  expect(reads).toEqual(settled)
  await page.clock.runFor(61_000)
  await expect.poll(() => reads.todo).toBe(settled.todo + 1)
  await expect.poll(() => reads.dns).toBe(settled.dns + 1)
  await expect.poll(() => reads.blocklists).toBe(settled.blocklists + 1)
  await page.clock.runFor(5 * 60_000)
  await expect.poll(() => reads.todo).toBe(settled.todo + 2)
})

test('AD-SHELL-009: a plain user never asks for the status', async ({ page }) => {
  const { USER } = await import('./support.ts')
  const asked: string[] = []
  page.on('request', (r) => {
    if (/\/(todo|dns-status|blocklists)$/.test(r.url())) asked.push(r.url())
  })
  await page.clock.install()
  await signIn(page, USER.username, USER.password)
  await expect(page.getByRole('heading', { level: 1, name: 'My account' })).toBeVisible()
  await page.clock.runFor(11 * 60_000)
  expect(asked).toEqual([])
})

test('AD-SHELL-014: the top bar shows the initials and the display name; the title is the login name', async ({
  page,
}) => {
  const { directory } = await clientsOf(OPERATOR)
  const name = `${unique('ada')}@admin.test`
  const ada = await directory.createPrincipal({
    name,
    emails: [name],
    password: 'user-password-1',
    displayName: 'Ada Lovelace',
  })
  await signIn(page, ada.name, 'user-password-1')
  const who = page.locator('.topbar .who')
  await expect(who).toContainText('Ada Lovelace')
  await expect(who.locator('.avatar')).toHaveText('AL')
  await expect(who).toHaveAttribute('title', name)
  // no display name: the login name stands in, its first two parts give the initials
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await expect(page.locator('.topbar .who')).toContainText(OPERATOR.username)
  await expect(page.locator('.topbar .who .avatar')).toHaveText('RA')
})

test('AD-SHELL-015: no link back to the webmail when the server does not run one', async ({ browser }) => {
  const bare = await startExtra({ webmail: false })
  try {
    const context = await browser.newContext({ baseURL: bare.url })
    const page = await context.newPage()
    await signIn(page, OPERATOR.username, OPERATOR.password)
    await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Back to webmail' })).toHaveCount(0)
    const config = await (await page.request.get('/admin/config.json')).json()
    expect(config.webmailUrl).toBe('/webmail/')
    await context.close()
  } finally {
    await bare.close()
  }
})

test('AD-SHELL-015: no link back to the webmail when webmail_url is empty, though a webmail runs', async ({
  browser,
}) => {
  const server = await startExtra({ webmail: true, extra: { admin: { main: { webmail_url: '' } } } })
  try {
    const context = await browser.newContext({ baseURL: server.url })
    const page = await context.newPage()
    await signIn(page, OPERATOR.username, OPERATOR.password)
    await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Back to webmail' })).toHaveCount(0)
    expect((await (await page.request.get('/admin/config.json')).json()).webmailUrl).toBe('')
    await context.close()
  } finally {
    await server.close()
  }
})

test('AD-SHELL-017: a notice shows in a polite status region and clears itself after four seconds', async ({
  page,
}) => {
  const user = await newUser('toast')
  await page.clock.install()
  await signIn(page, user.name, user.password)
  const toast = page.locator('.toast')
  await expect(toast).toHaveAttribute('role', 'status')
  await expect(toast).toHaveAttribute('aria-live', 'polite')
  const pw = page.getByRole('region', { name: 'Change password' })
  await pw.getByLabel('Current password').fill(user.password)
  await pw.getByLabel('New password', { exact: true }).fill('another-password-1')
  await pw.getByLabel('Repeat new password').fill('another-password-1')
  await pw.getByRole('button', { name: 'Change password' }).click()
  await expect(toast).toContainText('Password changed')
  await page.clock.runFor(3_500)
  await expect(toast).toContainText('Password changed')
  await page.clock.runFor(1_000)
  await expect(toast).toBeEmpty()
})

test('AD-SHELL-006: the menu has its group labels, hidden from screen readers, and the sections of the role', async ({
  browser,
}) => {
  const cases = [
    {
      who: OPERATOR,
      groups: ['Overview', 'Directory', 'Operations', 'Account'],
      links: 15,
    },
    { who: TENANT_ADMIN, groups: ['Directory', 'Account'], links: 5 },
    { who: USER, groups: ['Account'], links: 1 },
  ]
  for (const c of cases) {
    const context = await browser.newContext()
    const page = await context.newPage()
    await signIn(page, c.who.username, c.who.password)
    const labels = nav(page).locator('.nav-label')
    await expect(labels).toHaveText(c.groups)
    for (const label of await labels.all()) await expect(label).toHaveAttribute('aria-hidden', 'true')
    await expect(nav(page).getByRole('link')).toHaveCount(c.links)
    await context.close()
  }
})

test('AD-SHELL-007: a section the role may not open says so, by typed address', async ({ browser }) => {
  const cases = [
    {
      who: TENANT_ADMIN,
      views: [
        'dashboard',
        'queue',
        'bulk',
        'egress',
        'shaping',
        'bans',
        'certificates',
        'retention',
        'suppression',
        'tenants',
      ],
    },
    {
      who: USER,
      views: [
        'dashboard',
        'domains',
        'accounts',
        'groups',
        'aliases',
        'tenants',
        'queue',
        'bans',
        'bulk',
        'egress',
        'shaping',
        'certificates',
        'retention',
        'suppression',
      ],
    },
  ]
  for (const { who, views } of cases) {
    const context = await browser.newContext()
    const page = await context.newPage()
    await signIn(page, who.username, who.password)
    for (const view of views) {
      await page.goto(`/admin/#/${view}`)
      await expect(
        page.getByRole('heading', { level: 1, name: 'Not available' }),
        `${who.username} ${view}`,
      ).toBeVisible()
      await expect(page.locator('main')).toContainText('Your account does not have access to this section.')
    }
    // and the same for a sub-route
    await page.goto('/admin/#/queue/some-id/explain')
    await expect(page.getByRole('heading', { level: 1, name: 'Not available' })).toBeVisible()
    await context.close()
  }
})

test('AD-SHELL-016: Sign out ends the session at the server: the old cookie no longer opens anything', async ({
  page,
  context,
  request,
}) => {
  await signIn(page, OPERATOR.username, OPERATOR.password)
  const old = (await context.cookies()).find((c) => c.name === '__Host-haraka_session')?.value as string
  expect(old).toBeTruthy()
  const session = () =>
    request.get('/auth/session', { headers: { cookie: `__Host-haraka_session=${old}` }, failOnStatusCode: false })
  expect((await session()).status()).toBe(200)
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  expect((await session()).status()).toBe(401)
})
