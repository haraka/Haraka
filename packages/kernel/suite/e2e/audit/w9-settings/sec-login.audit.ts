import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Page } from '@playwright/test'
import {
  ALICE,
  authIni,
  enrolTotp,
  evidence,
  expect,
  newUser,
  type OwnServer,
  sessionAlive,
  startOwn,
  signIn,
  suiteUrl,
  test,
  totpNow,
  webSession,
} from './support.ts'

test.use({ serviceWorkers: 'block' })

const HINT = 'Check your password. After many failed attempts, sign-in is paused for a few minutes.'
const form = (page: Page) => page.locator('main.login')

async function fill(page: Page, username: string, password: string): Promise<void> {
  await page.getByLabel('Email address').fill(username)
  await page.getByLabel('Password', { exact: true }).fill(password)
}

test('WM-SEC-001: the sign-in form has the logo, the site title, the fields, the keep-signed-in box and the button', async ({
  page,
}) => {
  await page.goto('/webmail/')
  await expect(form(page)).toBeVisible()
  await expect(form(page).locator('img.login-logo')).toBeVisible()
  await expect(form(page).getByRole('heading', { level: 1 })).toHaveText(/\S/)
  await expect(form(page).getByText('Sign in to your mailbox', { exact: true })).toBeVisible()
  const email = page.getByLabel('Email address')
  await expect(email).toHaveAttribute('type', 'email')
  await expect(email).toHaveAttribute('required', '')
  await expect(email).toBeFocused()
  const password = page.getByLabel('Password', { exact: true })
  await expect(password).toHaveAttribute('type', 'password')
  await expect(page.getByLabel('Keep me signed in on this device')).toBeChecked()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled()
  await expect(page.getByLabel('Authentication code')).toHaveCount(0)
})

test('WM-SEC-002: signing in lands on the Inbox, survives a reload, and leaves nothing in storage or script-readable cookies', async ({
  page,
}) => {
  await signIn(page, ALICE)
  await expect(page.locator('.row:not(.placeholder)').first()).toBeVisible()
  const kept = () =>
    page.evaluate(() => ({
      local: Object.keys(localStorage),
      session: Object.keys(sessionStorage),
      cookie: document.cookie,
    }))
  // the only key is the language the server named as the default; no token, no session
  const holds = async () => {
    const now = await kept()
    expect(now.local.filter((k) => k !== 'haraka.defaultLanguage')).toEqual([])
    expect({ ...now, local: [] }).toEqual({ local: [], session: [], cookie: '' })
    expect(await page.evaluate(() => localStorage.getItem('haraka.defaultLanguage'))).toMatch(/^[a-z]{2}(-[A-Z]{2})?$/)
  }
  await holds()
  await page.reload()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await holds()
  const cookie = (await page.context().cookies()).find((c) => c.name === '__Host-haraka_session')
  expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Strict' })
})

test('WM-SEC-003: while the answer is awaited the button reads Signing in… and is disabled', async ({ page }) => {
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/auth/login', async (route) => {
    await held
    await route.fallback()
  })
  await page.goto('/webmail/')
  await fill(page, ALICE.username, ALICE.password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  const busy = page.getByRole('button', { name: 'Signing in…' })
  await expect(busy).toBeDisabled()
  release()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
})

test('WM-SEC-004: a wrong password is refused with the message and the hint, and nothing opens', async ({
  page,
  watch,
}) => {
  watch.allow(/auth\/login 401/)
  const user = await newUser('sec')
  await page.goto('/webmail/')
  await fill(page, user.username, 'not-the-password')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveText(`Wrong username or password. ${HINT}`)
  await expect(page.locator('.app[data-status=ready]')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled()
})

test('WM-SEC-005: an unknown user gets the same words as a wrong password', async ({ page, watch }) => {
  watch.allow(/auth\/login 401/)
  const user = await newUser('sec')
  await page.goto('/webmail/')
  await fill(page, user.username, 'not-the-password')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  const known = (await page.getByRole('alert').textContent()) ?? ''
  await fill(page, 'nobody@suite.test', 'not-the-password')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveText(known)
  expect(known).toBe(`Wrong username or password. ${HINT}`)
})

test('WM-SEC-007: on the real server an account with two-step sign-in is asked for the code, and a code works once', async ({
  page,
  watch,
}) => {
  watch.allow(/auth\/login 40[13]/)
  const user = await newUser('sec')
  const secret = await enrolTotp(user)
  await page.goto('/webmail/')
  await fill(page, user.username, user.password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Enter the code from your authenticator app')
  const code = page.getByLabel('Authentication code')
  await expect(code).toBeVisible()
  await expect(code).toHaveAttribute('inputmode', 'numeric')
  await code.fill('000000')
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveText(`Wrong password or code. ${HINT}`)
  const valid = totpNow(secret, 1)
  await code.fill(valid)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  // signed out, the same code is a used one
  await page.getByRole('button', { name: `Account ${user.username}` }).click()
  await page.getByRole('menuitem', { name: 'Sign out' }).click()
  await fill(page, user.username, user.password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByLabel('Authentication code').fill(valid)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveText(`Wrong password or code. ${HINT}`)
})

test('WM-SEC-007: the code field takes the focus when it appears', async ({ page, watch }) => {
  test.fail(true, 'BUG w9-settings-01: the Authentication code field has autofocus but is not focused when it appears')
  watch.allow(/auth\/login 40[13]/)
  const user = await newUser('sec')
  await enrolTotp(user)
  await page.goto('/webmail/')
  await fill(page, user.username, user.password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByLabel('Authentication code')).toBeVisible()
  await evidence(page, 'w9-settings-01')
  await expect(page.getByLabel('Authentication code')).toBeFocused({ timeout: 2000 })
})

test.describe('WM-SEC-008: too many attempts', () => {
  let own: OwnServer
  test.beforeAll(async () => {
    // loopback is never banned by default; a suite of its own has no allowlist and bans at the third failure
    own = await startOwn({ 'ban.ini': '[main]\nallowlist=\nip_threshold=3\n' })
  })
  test.afterAll(async () => {
    await own?.stop()
  })

  test('WM-SEC-008: failing the password repeatedly ends in the too-many-attempts message', async ({ page, watch }) => {
    watch.allow(/auth\/login 4(01|29)/)
    await page.goto(`${own.base}/webmail/`)
    const submit = page.getByRole('button', { name: 'Sign in', exact: true })
    const statuses: number[] = []
    let retryAfter: string | undefined
    for (let i = 0; i < 6 && statuses.at(-1) !== 429; i++) {
      await fill(page, 'bob@suite.test', `wrong-${i}`)
      const [answer] = await Promise.all([page.waitForResponse((r) => r.url().endsWith('/auth/login')), submit.click()])
      statuses.push(answer.status())
      retryAfter = answer.headers()['retry-after']
    }
    expect(statuses).toEqual([401, 401, 401, 429])
    expect(retryAfter).toBe('900')
    await expect(page.getByRole('alert')).toHaveText(`Too many attempts; try again later. ${HINT}`)
    // the lock is on the address: the right password is refused as well
    await fill(page, 'bob@suite.test', 'bob-dev-password')
    await submit.click()
    await expect(page.getByRole('alert')).toContainText('Too many attempts')
    await expect(page.locator('.app[data-status=ready]')).toHaveCount(0)
  })
})

test('WM-SEC-009: other failures: a 500 on sign-in and a 502 on the session check say so', async ({ page, watch }) => {
  watch.allow(/auth\/(login|session) 50[02]/)
  await page.route('**/auth/login', (route) => route.fulfill({ status: 500, body: 'boom' }))
  await page.goto('/webmail/')
  await fill(page, ALICE.username, ALICE.password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Sign-in failed (500)')
  await page.unroute('**/auth/login')
  await page.route('**/auth/session', (route) => route.fulfill({ status: 502, body: 'bad gateway' }))
  await page.reload()
  await expect(page.getByText('The sign-in service answered 502')).toBeVisible()
})

test('WM-SEC-013: the idle and absolute limits end plain and remembered sessions at their own times', async () => {
  test.slow()
  const dir = await mkdtemp(path.join(tmpdir(), 'w9-limits-'))
  const own = await startOwn({
    'auth.ini': await authIni('[web]\nidle=2s\nabsolute=6s\nremember_idle=4s\nremember_absolute=9s', dir),
  })
  try {
    const user = { username: 'alice@suite.test', password: 'alice-dev-password' }
    const plainIdle = await webSession(user, own.base, false)
    const plainAbsolute = await webSession(user, own.base, false)
    const keptSession = await webSession(user, own.base, true)
    const start = Date.now()
    const elapsed = () => Date.now() - start
    // nobody uses plainIdle; plainAbsolute and keptSession are used every half second
    const alive = { plainAbsolute: true, kept: true }
    await expect
      .poll(
        async () => {
          alive.plainAbsolute = await sessionAlive(plainAbsolute.cookie, own.base)
          alive.kept = await sessionAlive(keptSession.cookie, own.base)
          return elapsed()
        },
        { intervals: [500], timeout: 8000 },
      )
      .toBeGreaterThan(3000)
    // t = 3 s: past idle (2 s), inside remember_idle (4 s) and absolute (6 s)
    expect(await sessionAlive(plainIdle.cookie, own.base), 'a plain session unused for longer than idle').toBe(false)
    expect(alive).toEqual({ plainAbsolute: true, kept: true })
    // used throughout, the plain session still ends at absolute, the remembered one at remember_absolute
    await expect
      .poll(async () => (await sessionAlive(plainAbsolute.cookie, own.base)) || elapsed() > 9000, {
        intervals: [500],
        timeout: 9000,
      })
      .toBe(false)
    expect(elapsed()).toBeGreaterThan(5500)
    expect(elapsed()).toBeLessThan(8500)
    expect(
      await sessionAlive(keptSession.cookie, own.base),
      'a remembered session used throughout, before its absolute limit',
    ).toBe(true)
    await expect
      .poll(async () => await sessionAlive(keptSession.cookie, own.base), { intervals: [500], timeout: 8000 })
      .toBe(false)
    expect(elapsed()).toBeGreaterThan(8500)
  } finally {
    await own.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('WM-SEC-014: the fifty-first sign-in ends the least recently used session', async () => {
  const user = await newUser('sec')
  const sessions = []
  for (let i = 0; i < 51; i++) sessions.push(await webSession(user))
  const alive = await Promise.all(sessions.map((s) => sessionAlive(s.cookie)))
  expect(alive.filter(Boolean)).toHaveLength(50)
  expect(alive[0], 'the oldest').toBe(false)
  expect(alive[50], 'the newest').toBe(true)
})

test('WM-SEC-017: ?return= sends a signed-in user to a same-origin path and ignores other targets', async ({
  page,
  watch,
}) => {
  watch.allow(/\/book\//)
  const target = encodeURIComponent('/book/x#y')
  await page.goto(`/webmail/?return=${target}`)
  await page.getByLabel('Email address').fill(ALICE.username)
  await page.getByLabel('Password', { exact: true }).fill(ALICE.password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page).toHaveURL(`${suiteUrl()}/book/x#y`)
  // already signed in: straight there
  await page.goto(`/webmail/?return=${encodeURIComponent('/book/z?a=1')}`)
  await expect(page).toHaveURL(`${suiteUrl()}/book/z?a=1`)
  for (const bad of ['https://evil.example/', '//evil.example/x', '/\\evil.example/x', 'javascript:alert(1)']) {
    await page.goto(`/webmail/?return=${encodeURIComponent(bad)}`)
    await expect(page.locator('.app[data-status=ready]')).toBeAttached()
    expect(new URL(page.url()).origin).toBe(new URL(suiteUrl()).origin)
    expect(new URL(page.url()).pathname).toBe('/webmail/')
  }
})

test('WM-SEC-020: the webmail sign-in offers no passkey', async ({ page }) => {
  await page.goto('/webmail/')
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /passkey/i })).toHaveCount(0)
  await expect(page.getByText(/passkey/i)).toHaveCount(0)
})
