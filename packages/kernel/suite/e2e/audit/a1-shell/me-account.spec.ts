import type { Page } from '@playwright/test'
import { totpNow } from '../../../test/admin-ui/support/totp.ts'
import { clientsOf, expect, newUser, nav, OPERATOR, signIn, TENANT_ADMIN, test, unique, url, USER } from './support.ts'

const h1 = (page: Page, name: string) => page.getByRole('heading', { level: 1, name })
const card = (page: Page, name: string) => page.getByRole('region', { name, exact: true })

test('AD-ME-001: My account names the person: username, addresses and roles', async ({ browser }) => {
  const identity = (p: Page) => p.locator('dl.fields').first()
  for (const [who, roles] of [
    [OPERATOR, ['operator']],
    [TENANT_ADMIN, ['tenant-admin']],
    [USER, []],
  ] as const) {
    const context = await browser.newContext()
    const page = await context.newPage()
    await signIn(page, who.username, who.password)
    await page.goto('/admin/#/me')
    await expect(h1(page, 'My account')).toBeVisible()
    const fields = identity(page)
    await expect(fields.getByRole('term')).toHaveText(
      roles.length ? ['Username', 'Addresses', 'Roles'] : ['Username', 'Addresses'],
    )
    await expect(fields.getByRole('definition').nth(0)).toHaveText(who.username)
    await expect(fields.getByRole('definition').nth(1)).toContainText(who.username)
    if (roles.length) await expect(fields.getByRole('definition').nth(2)).toHaveText(roles[0] as string)
    await context.close()
  }
})

test('AD-ME-004: the password form refuses a short or mismatched new password without asking the server', async ({
  page,
}) => {
  const user = await newUser('pwform')
  await signIn(page, user.name, user.password)
  let asked = 0
  await page.route('**/auth/password', (route) => {
    asked++
    return route.continue()
  })
  const pw = card(page, 'Change password')
  await pw.getByLabel('Current password').fill(user.password)
  await pw.getByLabel('New password', { exact: true }).fill('long-enough-password')
  await pw.getByLabel('Repeat new password').fill('another-long-password')
  await pw.getByRole('button', { name: 'Change password' }).click()
  await expect(pw.getByRole('alert')).toHaveText('The two passwords differ.')
  await pw.getByLabel('New password', { exact: true }).fill('short')
  await pw.getByLabel('Repeat new password').fill('short')
  await pw.getByRole('button', { name: 'Change password' }).click()
  await expect(pw.getByRole('alert')).toContainText(/at least \d+ characters/)
  expect(asked).toBe(0)
})

test('AD-ME-005: two-step setup: a code that is not six digits is refused locally; Cancel returns', async ({
  page,
}) => {
  const user = await newUser('twostep')
  await signIn(page, user.name, user.password)
  const two = card(page, 'Two-step sign-in')
  await expect(two).toContainText('off')
  await two.getByRole('button', { name: 'Set up two-step sign-in' }).click()
  await expect(two.getByRole('img', { name: 'QR code for your authenticator app' })).toBeVisible()
  await two.getByLabel('Code from the app').fill('12')
  await two.getByRole('button', { name: 'Turn on' }).click()
  await expect(two.getByRole('alert')).toHaveText('Enter the six digits your app shows.')
  await two.getByRole('button', { name: 'Cancel' }).click()
  await expect(two.getByRole('button', { name: 'Set up two-step sign-in' })).toBeVisible()
  await expect(two.getByRole('img', { name: /QR code/ })).toHaveCount(0)
})

test('AD-ME-006: a browser without passkeys says so instead of offering to add one', async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'PublicKeyCredential')
  })
  const user = await newUser('nopk')
  await signIn(page, user.name, user.password)
  const keys = card(page, 'Passkeys')
  await expect(keys).toContainText('This browser does not support passkeys.')
  await expect(keys.getByRole('button', { name: 'Add a passkey' })).toHaveCount(0)
})

test('AD-ME-007: the confirmation asks for the authenticator code too; Escape cancels; the right ones go on', async ({
  page,
}) => {
  const user = await newUser('reauth-totp')
  const clock = (at: number | null) =>
    at === null
      ? fetch(`${url()}/__test/clock`, { method: 'DELETE' })
      : fetch(`${url()}/__test/clock`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ at }),
        })
  const me = await clientsOf({ username: user.name, password: user.password })
  const { secret } = await me.auth.totpSetup()
  const t0 = Date.now()
  try {
    await clock(t0)
    await me.auth.totpConfirm(totpNow(secret, -1, t0))
    await page.goto('/admin/')
    await page.getByLabel('Username or email').fill(user.name)
    await page.getByLabel('Password').fill(user.password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page.getByLabel('Authentication code').fill(totpNow(secret, 0, t0))
    await page.getByRole('button', { name: 'Verify' }).click()
    await expect(h1(page, 'My account')).toBeVisible()

    const later = t0 + 6 * 60_000
    await clock(later)
    const apps = card(page, 'App passwords')
    await apps.getByLabel('Label').fill('After five minutes')
    await apps.getByRole('button', { name: 'Create app password' }).click()
    const dialog = page.getByRole('dialog', { name: 'Confirm your password' })
    await expect(dialog.getByLabel('Password')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(apps.getByRole('alert')).toContainText('Cancelled: confirm your password to make this change.')

    await apps.getByRole('button', { name: 'Create app password' }).click()
    await dialog.getByLabel('Password').fill(user.password)
    await dialog.getByRole('button', { name: 'Confirm' }).click()
    // the server asks for the code only once the password is right
    await expect(dialog.getByLabel('Code from your authenticator app')).toBeVisible()
    await dialog.getByLabel('Code from your authenticator app').fill('000000')
    await dialog.getByRole('button', { name: 'Confirm' }).click()
    await expect(dialog.getByRole('alert')).toContainText('Wrong')
    await dialog.getByLabel('Code from your authenticator app').fill(totpNow(secret, 0, later))
    await dialog.getByRole('button', { name: 'Confirm' }).click()
    await expect(dialog).toBeHidden()
    await expect(apps.locator('[data-secret]')).toBeVisible()
  } finally {
    await clock(null)
  }
})

test('AD-ME-009: Connected apps lists each grant with its access; Disconnect asks, then removes it', async ({
  page,
}) => {
  const grants = [
    {
      id: 'g1',
      client: 'Claude',
      clientId: 'c1',
      resource: 'https://mail.example/mcp',
      scopes: ['mail:read', 'calendar:read'],
      historyDays: 30,
      createdAt: '2026-12-01T10:05:00Z',
      lastUsedAt: '2026-12-02T11:30:00Z',
    },
    {
      id: 'g2',
      client: 'Notes bot',
      clientId: 'c2',
      resource: 'https://mail.example/mcp',
      scopes: ['mail:read'],
      createdAt: '2026-11-01T08:00:00Z',
      lastUsedAt: '2026-11-03T09:00:00Z',
    },
  ]
  const deleted: string[] = []
  await page.route('**/api/v1/me/oauth/grants**', async (route) => {
    const req = route.request()
    if (req.method() === 'DELETE') {
      deleted.push(new URL(req.url()).pathname.split('/').pop() as string)
      return route.fulfill({ status: 204 })
    }
    return route.fulfill({ json: { grants: grants.filter((g) => !deleted.includes(g.id)) } })
  })
  const user = await newUser('grants')
  await signIn(page, user.name, user.password)
  const apps = card(page, 'Connected apps')
  const claude = apps.getByRole('row').filter({ hasText: 'Claude' })
  await expect(claude).toContainText('mail:read, calendar:read')
  await expect(claude).toContainText('limited to the last 30 days')
  await expect(claude).toContainText('2026-12-01 10:05 UTC')
  await expect(claude).toContainText('2026-12-02 11:30 UTC')
  await expect(apps.getByRole('row').filter({ hasText: 'Notes bot' })).not.toContainText('limited to')
  await claude.getByRole('button', { name: 'Disconnect' }).click()
  await expect(claude).toContainText('Disconnect Claude? It loses access at once.')
  await claude.getByRole('button', { name: 'Cancel' }).click()
  expect(deleted).toEqual([])
  await claude.getByRole('button', { name: 'Disconnect' }).click()
  await claude.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Disconnected Claude' })).toBeVisible()
  await expect(apps.getByRole('row').filter({ hasText: 'Claude' })).toHaveCount(0)
  expect(deleted).toEqual(['g1'])
})

test('AD-ME-010: Sign out everywhere ends this session, the other ones and the app passwords; the password stays', async ({
  browser,
}) => {
  const user = await newUser('everywhere')
  const here = await browser.newContext()
  const there = await browser.newContext()
  const a = await here.newPage()
  const b = await there.newPage()
  await signIn(a, user.name, user.password)
  await signIn(b, user.name, user.password)
  const mine = await clientsOf({ username: user.name, password: user.password })
  await mine.me.createAppPassword({ label: 'Phone' })
  const op = await clientsOf(OPERATOR)
  const appPasswords = async () => (await op.directory.credentials(user.id)).filter((c) => c.kind === 'app-password')
  expect(await appPasswords()).toHaveLength(1)

  const out = card(a, 'Sign out everywhere')
  await out.getByRole('button', { name: 'Sign out everywhere' }).click()
  await expect(out).toContainText('Sign out of every session, app and app password?')
  await out.getByRole('button', { name: 'Confirm' }).click()
  await expect(a.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await b.reload()
  await expect(b.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await expect.poll(appPasswords).toHaveLength(0)
  // the password stays
  await signIn(a, user.name, user.password)
  await expect(h1(a, 'My account')).toBeVisible()
  await here.close()
  await there.close()
})

test('AD-ME-011: the generated admin password: a red badge on My account and a row on the dashboard', async ({
  page,
}) => {
  await page.route('**/api/v1/todo', (route) =>
    route.fulfill({
      json: {
        lists: 0,
        heldLists: [],
        dns: 0,
        certificates: 0,
        blocklists: 0,
        password: 1,
        video: 0,
        videoPages: [],
        total: 1,
      },
    }),
  )
  await signIn(page, OPERATOR.username, OPERATOR.password)
  await expect(nav(page).locator('a[href="#/me"] .nav-badge')).toHaveAttribute(
    'aria-label',
    'Change the generated admin password',
  )
  const row = page.getByRole('region', { name: 'Needs attention' }).getByRole('link', {
    name: 'Change the generated admin password',
  })
  await expect(row).toHaveAttribute('href', '#/me')
  await row.click()
  await expect(h1(page, 'My account')).toBeVisible()
  void unique
})
