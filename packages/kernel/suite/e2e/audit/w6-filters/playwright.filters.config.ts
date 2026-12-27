import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

/** Audit w6-filters, Filters rows (WM-FLT): the suite with SMTP delivery and Sieve, so rules made in the webmail file real mail. */
export default defineConfig({
  testDir: '.',
  testMatch: 'flt-*.audit.ts',
  globalSetup: './flt-global-setup.ts',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../../../test-results/audit-w6-filters-flt',
  use: { baseURL: process.env.FILTERS_SUITE_URL, trace: 'retain-on-failure' },
  projects: [
    {
      name: 'chromium',
      testIgnore: 'flt-*-phone.audit.ts',
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1400, height: 900 } },
    },
    ...PHONES.map((p) => ({ ...p, testMatch: 'flt-*-phone.audit.ts' })),
  ],
})
