import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

/**
 * Audit w11-public: the pages a visitor or a program reaches without the webmail app (OAuth consent, one-click
 * unsubscribe, list pages and archive, client autoconfiguration, anonymous file access) against the real suite server
 * that global-setup.ts starts, with the lists service on.
 */
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  globalSetup: './global-setup.ts',
  workers: 2,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../../../test-results/w11-public',
  use: { baseURL: process.env.WEBMAIL_SUITE_URL, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1400, height: 900 } },
    },
    ...PHONES.map((p) => ({ ...p, grep: /@phone/ })),
  ],
})
