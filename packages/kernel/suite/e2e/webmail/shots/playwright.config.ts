import { defineConfig, devices } from '@playwright/test'

/** Screenshots of the app against the real suite for review (`npm run shots`); written to test-results/shots/. */
export default defineConfig({
  testDir: '.',
  testMatch: '*.shots.ts',
  globalSetup: '../suite/global-setup.ts',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../../test-results/shots-artifacts',
  use: {
    baseURL: process.env.WEBMAIL_SUITE_URL,
    timezoneId: 'Europe/London',
    locale: 'en-GB',
    colorScheme: 'light',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], locale: 'en-GB', viewport: { width: 1440, height: 900 } },
    },
  ],
})
