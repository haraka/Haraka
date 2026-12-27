import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

/**
 * Audit w9-settings: Settings, security and Connected apps of the webmail. One run starts the real suite and the fake
 * JMAP webmail; a spec file picks one with `suiteUrl()` / `fakeUrl()` from support.ts.
 * `npx playwright test -c e2e/audit/w9-settings/playwright.config.ts` from packages/kernel/suite.
 */
export default defineConfig({
  testDir: '.',
  testMatch: '*.audit.ts',
  globalSetup: './global-setup.ts',
  workers: 2,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['json', { outputFile: process.env.W9_JSON ?? 'test-results/w9-settings.json' }]],
  outputDir: '../../test-results/w9-settings',
  use: { baseURL: process.env.WEBMAIL_SUITE_URL, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    {
      name: 'chromium',
      testIgnore: ['*.phone.audit.ts'],
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1400, height: 900 } },
    },
    ...PHONES.map((p) => ({ ...p, testMatch: ['*.phone.audit.ts'] })),
  ],
})
