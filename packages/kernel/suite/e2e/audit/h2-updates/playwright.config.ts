import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

/**
 * Audit h2-updates: the new-version toast, turning notifications off and the Share dialog's people search, against the
 * real suite server. The push test needs the full Chromium (the headless shell cannot show notifications).
 * `npx playwright test -c e2e/audit/h2-updates/playwright.config.ts` from packages/kernel/suite.
 */
const suite = process.env.WEBMAIL_SUITE_URL
const desktop = { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1400, height: 900 } }

export default defineConfig({
  testDir: '.',
  globalSetup: './global-setup.ts',
  workers: 2,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../../../test-results/h2-updates',
  use: { trace: 'retain-on-failure' },
  projects: [
    {
      name: 'chromium',
      testMatch: '*.suite.ts',
      testIgnore: '*.phone.suite.ts',
      use: { ...desktop, channel: 'chromium', baseURL: suite },
    },
    ...PHONES.map((p) => ({ ...p, testMatch: '*.phone.suite.ts', use: { ...p.use, baseURL: suite } })),
  ],
})
