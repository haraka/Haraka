import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../phone.ts'

/** The French and pseudo-language smoke specs of the contacts and booking screens, the OAuth pages and the unsubscribe page, on desktop and both phones. */
const specs = [
  'contacts-fr.suite.ts',
  'booking-fr.suite.ts',
  'booking-visitor-fr.suite.ts',
  'oauth-fr.suite.ts',
  'unsubscribe-fr.suite.ts',
]

export default defineConfig({
  testDir: '.',
  testMatch: specs,
  globalSetup: './global-setup.ts',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../../test-results/suite-artifacts',
  use: { baseURL: process.env.WEBMAIL_SUITE_URL, trace: 'retain-on-failure' },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1400, height: 900 } },
    },
    ...PHONES,
  ],
})
