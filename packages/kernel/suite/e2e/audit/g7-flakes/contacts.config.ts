import { defineConfig, devices } from '@playwright/test'

/** The contacts of the w5 audit's server, for the regression tests of worker g7-flakes. */
export default defineConfig({
  testDir: '.',
  testMatch: '*.audit.ts',
  globalSetup: '../w5-contacts/global-setup.ts',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: process.env.G7_OUT ?? '../../../test-results/g7-flakes-contacts',
  use: { baseURL: process.env.WEBMAIL_SUITE_URL, trace: 'retain-on-failure' },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1400, height: 900 } },
    },
  ],
})
