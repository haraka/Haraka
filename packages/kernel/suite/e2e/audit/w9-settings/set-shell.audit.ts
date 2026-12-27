import type { Page } from '@playwright/test'
import { assertWcagContrast } from '../../webmail/support.ts'
import {
  ALICE,
  evidence,
  expect,
  fakeUrl,
  newUser,
  shareMailbox,
  signIn,
  suiteUrl,
  TAB_NAMES,
  test,
} from './support.ts'

test.use({ serviceWorkers: 'block' })

const body = (page: Page) => page.locator('.settings-body')
const tabs = (page: Page) => page.locator('.settings-tabs')
const tab = (page: Page, name: string) => tabs(page).getByRole('button', { name, exact: true })
const current = (page: Page) => tabs(page).locator('button.current')
const IDS = [
  'identities',
  'masked',
  'booking',
  'vacation',
  'appearance',
  'images',
  'notifications',
  'apps',
  'sessions',
  'delegation',
  'filters',
  'smime',
  'shortcuts',
] as const

/** What each tab shows in its body, by its first heading or text. */
const BODY_TEXT: Record<(typeof IDS)[number], string> = {
  identities: 'alice@suite.test',
  masked: 'No masked addresses yet.',
  booking: 'No booking pages yet.',
  vacation: 'Send an automatic reply',
  appearance: 'Match the system',
  images: 'Always load from',
  notifications: 'Turn on notifications',
  apps: 'Apps you have allowed to use your account',
  sessions: 'Signs out every browser and device',
  delegation: 'Give an assistant access to your mail',
  filters: 'Rules run on every message delivered to you.',
  smime: 'Sign and encrypt mail with your certificate.',
  shortcuts: 'Next conversation',
}

test('WM-SET-001: the top-bar Settings button opens Settings on the Identities tab', async ({ page }) => {
  await signIn(page, ALICE)
  await page.locator('.top-actions').getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page).toHaveURL(/\/webmail\/#\/settings$/)
  const section = page.getByRole('region', { name: 'Settings' })
  await expect(section).toBeVisible()
  await expect(current(page)).toHaveText('Identities & signatures')
  await expect(body(page).getByRole('form', { name: 'Identity alice@suite.test' })).toBeVisible()
})

test('WM-SET-002: the account menu item Settings opens the same screen and the menu closes', async ({ page }) => {
  await signIn(page, ALICE)
  await page.getByRole('button', { name: `Account ${ALICE.username}` }).click()
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
  await expect(page).toHaveURL(/#\/settings$/)
  await expect(page.getByRole('region', { name: 'Settings' })).toBeVisible()
  await expect(current(page)).toHaveText('Identities & signatures')
  await expect(page.getByRole('menu')).toHaveCount(0)
})

test('WM-SET-003: with no tab named, Identities is the current tab', async ({ page }) => {
  await signIn(page, ALICE, '#/settings')
  await expect(current(page)).toHaveText('Identities & signatures')
  await expect(body(page).getByRole('heading', { name: 'alice@suite.test' })).toBeVisible()
  await page.goto('/webmail/#/settings/')
  await expect(current(page)).toHaveText('Identities & signatures')
  await expect(body(page).getByRole('heading', { name: 'alice@suite.test' })).toBeVisible()
})

test('WM-SET-004: an unknown tab id shows Identities and leaves the URL alone', async ({ page }) => {
  await signIn(page, ALICE, '#/settings/nope')
  await expect(current(page)).toHaveText('Identities & signatures')
  await expect(body(page).getByRole('heading', { name: 'alice@suite.test' })).toBeVisible()
  expect(new URL(page.url()).hash).toBe('#/settings/nope')
})

test('WM-SET-005: the tab strip lists every tab in order, then the way back to mail', async ({ page }) => {
  await signIn(page, ALICE, '#/settings')
  expect(await tabs(page).getByRole('button').allInnerTexts()).toEqual([...TAB_NAMES, '← Back to mail'])
  await expect(tabs(page).locator('button.current')).toHaveCount(1)
})

test('WM-SET-005: the current tab is exposed to assistive technology, not only drawn differently', async ({ page }) => {
  test.fail(true, 'BUG w9-settings-03: the current Settings tab has only a CSS class; no aria-current or aria-selected')
  await signIn(page, ALICE, '#/settings/vacation')
  await evidence(page, 'w9-settings-03')
  const marked = current(page)
  await expect(marked).toHaveText('Vacation response')
  const state = await marked.evaluate((e) => e.getAttribute('aria-current') ?? e.getAttribute('aria-selected'))
  expect(state, 'aria-current or aria-selected on the current tab').not.toBeNull()
  expect(state).not.toBe('false')
})

test('WM-SET-006: clicking each tab sets the hash, swaps the body and moves the current mark', async ({ page }) => {
  await signIn(page, ALICE, '#/settings')
  for (const [i, name] of TAB_NAMES.entries()) {
    const id = IDS[i] as (typeof IDS)[number]
    await tab(page, name).click()
    await expect(page).toHaveURL(new RegExp(`#/settings/${id}$`))
    await expect(current(page)).toHaveText(name)
    await expect(body(page)).toContainText(BODY_TEXT[id])
  }
})

test('WM-SET-007: the S/MIME tab shows only where the server enables S/MIME', async ({ page, browser }) => {
  await signIn(page, ALICE, '#/settings')
  await expect(tab(page, 'S/MIME')).toBeVisible()
  await tab(page, 'S/MIME').click()
  await expect(current(page)).toHaveText('S/MIME')

  const fake = await browser.newContext({ baseURL: fakeUrl(), serviceWorkers: 'block' })
  const other = await fake.newPage()
  await other.goto('/webmail/')
  await other.getByLabel('Email address').fill('alice@example.com')
  await other.getByLabel('Password').fill('alice-password')
  await other.getByRole('button', { name: 'Sign in' }).click()
  await expect(other.locator('.app[data-status=ready]')).toBeAttached()
  await other.goto('/webmail/#/settings')
  await expect(other.locator('.settings-tabs').getByRole('button', { name: 'S/MIME' })).toHaveCount(0)
  await other.goto('/webmail/#/settings/smime')
  await expect(other.locator('.settings-tabs button.current')).toHaveText('Identities & signatures')
  await fake.close()
})

test('WM-SET-008: Back to mail returns to the Inbox list', async ({ page }) => {
  await signIn(page, ALICE, '#/settings/filters')
  await tabs(page).getByRole('button', { name: '← Back to mail' }).click()
  await expect(page).toHaveURL(/\/webmail\/#\/$/)
  await expect(page.locator('.row:not(.placeholder)').first()).toBeVisible()
  await expect(page.getByRole('region', { name: 'Settings' })).toHaveCount(0)
})

test('WM-SET-009: a deep link and a reload keep the tab', async ({ page }) => {
  await signIn(page, ALICE, '#/settings/vacation')
  await expect(current(page)).toHaveText('Vacation response')
  await page.reload()
  await expect(current(page)).toHaveText('Vacation response')
  await expect(body(page)).toContainText('Send an automatic reply')
  await page.goto('/webmail/#/settings/appearance')
  await page.reload()
  await expect(current(page)).toHaveText('Appearance')
})

test("WM-SET-010: inside a shared account the route opens the user's own Settings tab", async ({ page }) => {
  const owner = await newUser('own')
  const sharee = await newUser('shr')
  const shared = await shareMailbox(owner, sharee)
  const basic = Buffer.from(`${sharee.username}:${sharee.password}`).toString('base64')
  const session = (await (
    await fetch(`${suiteUrl()}/.well-known/jmap`, { headers: { authorization: `Basic ${basic}` } })
  ).json()) as {
    accounts: Record<string, unknown>
  }
  expect(Object.keys(session.accounts), 'the owner account is in the sharee session').toContain(shared)
  await signIn(page, sharee, `#/account/${shared}/settings/filters`)
  await expect(page.getByRole('region', { name: 'Settings' })).toBeVisible()
  await expect(current(page)).toHaveText('Filters')
  await expect(body(page)).toContainText('Rules run on every message delivered to you.')
  // the identities shown are the sharee's own, never the owner's
  await tab(page, 'Identities & signatures').click()
  await expect(body(page).getByRole('heading', { name: sharee.username })).toBeVisible()
  await expect(body(page).getByRole('heading', { name: owner.username })).toHaveCount(0)
})

test('WM-SET-013: every tab has readable text in light and dark and does not scroll sideways', async ({ page }) => {
  await signIn(page, ALICE, '#/settings')
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    for (const name of TAB_NAMES) {
      await tab(page, name).click()
      await expect(current(page)).toHaveText(name)
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
      expect(overflow, `${scheme} ${name}: sideways scroll`).toBeLessThanOrEqual(0)
      await assertWcagContrast(page, `${scheme} ${name}`)
    }
  }
})

test('WM-SET-016: a failed settings load at start shows a toast and the app keeps working', async ({ page }) => {
  await page.route('**/jmap/api', async (route) => {
    const request = route.request()
    const calls = (request.postDataJSON() as { methodCalls?: [string, unknown, string][] } | null)?.methodCalls ?? []
    if (!calls.some((c) => c[0] === 'WebmailSettings/get')) return route.fallback()
    const real = await route.fetch()
    const answer = (await real.json()) as { methodResponses: [string, unknown, string][] }
    answer.methodResponses = answer.methodResponses.map((r) =>
      r[0] === 'WebmailSettings/get'
        ? ['error', { type: 'serverFail', description: 'settings store is down' }, r[2]]
        : r,
    )
    return route.fulfill({ response: real, json: answer })
  })
  await signIn(page, ALICE)
  await expect(page.getByRole('status').filter({ hasText: /^Settings: / })).toBeVisible()
  await expect(page.locator('.row:not(.placeholder)').first()).toBeVisible()
  await page.goto('/webmail/#/settings/images')
  await expect(page.getByRole('region', { name: 'Settings' })).toBeVisible()
})
