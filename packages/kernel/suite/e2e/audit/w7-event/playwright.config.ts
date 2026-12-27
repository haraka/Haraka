import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

/**
 * Audit w7-event (calendar events and alerts) against the real suite server.
 * From the repo root: `node_modules/.bin/playwright test -c packages/kernel/suite/e2e/audit/w7-event/playwright.config.ts`
 */
export default defineConfig({
  testDir: '.',
  testMatch: '*.suite.ts',
  globalSetup: './global-setup.ts',
  // alerts reach every page of a user, so the specs do not run beside each other
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: process.env.W7_OUT ?? './test-results',
  use: { baseURL: process.env.WEBMAIL_SUITE_URL, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    {
      name: 'chromium',
      testIgnore: ['*.phone.suite.ts'],
      use: {
        ...devices['Desktop Chrome'],
        locale: 'en-GB',
        timezoneId: 'Europe/London',
        viewport: { width: 1400, height: 900 },
      },
    },
    ...PHONES.map((p) => ({ ...p, testMatch: ['*.phone.suite.ts'] })),
  ],
})
