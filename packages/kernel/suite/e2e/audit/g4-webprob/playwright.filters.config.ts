import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

/** Audit g4-webprob, Filters: the suite with Sieve. */
export default defineConfig({
  testDir: '.',
  testMatch: 'flt-*.audit.ts',
  globalSetup: './flt-global-setup.ts',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../../../test-results/audit-g4-webprob-flt',
  use: { baseURL: process.env.FILTERS_SUITE_URL, trace: 'retain-on-failure' },
  projects: [
    {
      name: 'chromium',
      testIgnore: 'flt-*.phone.audit.ts',
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1400, height: 900 } },
    },
    ...PHONES.map((p) => ({ ...p, testMatch: 'flt-*.phone.audit.ts' })),
  ],
})
