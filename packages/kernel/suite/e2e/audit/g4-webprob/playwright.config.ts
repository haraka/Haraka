import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

/** Audit g4-webprob: problems found by reading the webmail against the real suite server. */
export default defineConfig({
  testDir: '.',
  testMatch: '*.audit.ts',
  globalSetup: './global-setup.ts',
  workers: 2,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../../../test-results/audit-g4-webprob',
  use: { baseURL: process.env.WEBMAIL_SUITE_URL, trace: 'retain-on-failure' },
  projects: [
    {
      name: 'chromium',
      testIgnore: ['*.phone.audit.ts', 'flt-*.audit.ts'],
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1400, height: 900 } },
    },
    ...PHONES.map((p) => ({ ...p, testMatch: ['*.phone.audit.ts'] })),
  ],
})
