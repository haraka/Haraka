import { test as base, expect, type Page } from '@playwright/test'
import { login } from '../../webmail/support.ts'

/** Network and console trouble the page met; a test that expects some says so with `allow`. */
export interface Problems {
  readonly seen: string[]
  /** Patterns of problems this test provokes on purpose. */
  allow: RegExp[]
}

/** The server of the file being run: set by `useFake()` and `useSuite()`. */
export const suiteState = { base: '' }

export interface Kit {
  problems: Problems
}

/**
 * `test` with a page watcher: every console error, uncaught page error, failed request and 4xx/5xx answer is recorded and
 * must be allowed, or the test fails at its end. Allowed from the start: the sign-in probe `GET /auth/session` (401 before sign-in), the push
 * stream the app closes itself (eventsource; WebKit tests block it) the sign-out POST, whose empty 204 Chromium reports as aborted, and the sandbox's refusal to run a script in the
 * seeded hostile HTML message.
 */
export const test = base.extend<Kit>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixtures a function uses from its first argument
  baseURL: async ({}, use) => {
    await use(suiteState.base)
  },
  problems: [
    async ({ page }, use) => {
      const problems: Problems = {
        seen: [],
        allow: [
          /\/auth\/session/,
          /requestfailed: GET \S+\/jmap\/eventsource/,
          /requestfailed: POST \S+\/auth\/logout net::ERR_ABORTED/,
          /Blocked script execution in 'about:srcdoc'/,
        ],
      }
      watch(page, problems)
      await use(problems)
      const unexpected = problems.seen.filter((p) => !problems.allow.some((a) => a.test(p)))
      expect(unexpected, 'console errors, page errors or failed requests').toEqual([])
    },
    { auto: true },
  ],
})

export { expect }

export function watch(page: Page, problems: Problems): void {
  page.on('pageerror', (e) => problems.seen.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') problems.seen.push(`console: ${m.text()} ${m.location().url}`)
  })
  page.on('requestfailed', (r) =>
    problems.seen.push(`requestfailed: ${r.method()} ${r.url()} ${r.failure()?.errorText}`),
  )
  page.on('response', (r) => {
    if (r.status() >= 400) problems.seen.push(`http ${r.status()}: ${r.request().method()} ${r.url()}`)
  })
}

export { login as fakeLogin }

/** Where bug screenshots go. */
const EVIDENCE = process.env.AUDIT_EVIDENCE_DIR ?? '/Users/matt/Dev/research/haraka-e2e-audit-2026/evidence/w1-shell'

/** Saves a screenshot of a product bug as `<id>.png`; call it before the assertion that shows the bug. */
export async function evidence(page: Page, id: string): Promise<void> {
  await page.screenshot({ path: `${EVIDENCE}/${id}.png` })
}

/** Signs in to the suite server of this file (chromium; WebKit needs `suiteLogin` of `e2e/webmail/phone.ts`). */
export async function suiteSignIn(
  page: Page,
  user: { username: string; password: string } = { username: 'alice@suite.test', password: 'alice-dev-password' },
  hash = '',
): Promise<void> {
  await page.goto(`/webmail/${hash}`)
  await page.getByLabel('Email address').fill(user.username)
  await page.getByLabel('Password').fill(user.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

export const listRows = (page: Page) => page.locator('.row:not(.placeholder)')
