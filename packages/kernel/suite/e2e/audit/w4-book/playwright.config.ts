import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

/**
 * The invitation, booking-page and visitor-booking audit (w4-book) against the real suite server. Each spec makes its
 * own accounts, so files run side by side.
 * `npx playwright test -c e2e/audit/w4-book/playwright.config.ts`
 */
export default defineConfig({
  testDir: '.',
  testMatch: '*.audit.ts',
  globalSetup: './global-setup.ts',
  fullyParallel: true,
  workers: 2,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: './test-results/audit',
  use: { baseURL: process.env.WEBMAIL_SUITE_URL, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    {
      name: 'chromium',
      testIgnore: '*-phone.audit.ts',
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1400, height: 900 } },
    },
    ...PHONES.map((p) => ({ ...p, testMatch: '*-phone.audit.ts' })),
  ],
})
