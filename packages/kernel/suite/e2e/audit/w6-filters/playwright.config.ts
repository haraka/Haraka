import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

/**
 * Audit w6-filters, Files rows (WM-FIL): the real suite server (store, JMAP, webmail, admin) started by the webmail
 * suite's own global setup. The filter rows run under playwright.filters.config.ts (a server with SMTP delivery).
 */
export default defineConfig({
  testDir: '.',
  testMatch: 'fil-*.audit.ts',
  globalSetup: '../../webmail/suite/global-setup.ts',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../../../test-results/audit-w6-filters-files',
  use: { baseURL: process.env.WEBMAIL_SUITE_URL, trace: 'retain-on-failure' },
  projects: [
    {
      name: 'chromium',
      testIgnore: 'fil-*-phone.audit.ts',
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1400, height: 900 } },
    },
    ...PHONES.map((p) => ({ ...p, testMatch: 'fil-*-phone.audit.ts' })),
  ],
})
