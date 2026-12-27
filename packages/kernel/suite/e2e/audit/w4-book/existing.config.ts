import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

/**
 * The existing specs the audit cites as full coverage of its rows, run unchanged against their own suite server
 * (read-only reuse of ../../webmail/suite). The audit's own specs use playwright.config.ts.
 */
const everywhere = ['booking.suite.ts', 'booking-fr.suite.ts', 'booking-visitor-fr.suite.ts', 'event-video.suite.ts']
const desktop = [
  'a-public-sweep.suite.ts',
  'a-sweep.suite.ts',
  'contacts.suite.ts',
  'invite-fr.suite.ts',
  'scheduling.suite.ts',
  ...everywhere,
]

export default defineConfig({
  testDir: '../../webmail/suite',
  testMatch: desktop,
  globalSetup: '../../webmail/suite/global-setup.ts',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: './test-results/existing',
  use: { baseURL: process.env.WEBMAIL_SUITE_URL, trace: 'retain-on-failure' },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1400, height: 900 } },
    },
    ...PHONES.map((p) => ({ ...p, testMatch: everywhere })),
  ],
})
