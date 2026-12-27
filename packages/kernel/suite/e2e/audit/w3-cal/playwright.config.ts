import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

/** The calendar audit (w3-cal) against the real suite server. */
export default defineConfig({
  testDir: '.',
  testMatch: '*.audit.ts',
  globalSetup: './global-setup.ts',
  workers: 2,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../../../test-results/w3-cal',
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
