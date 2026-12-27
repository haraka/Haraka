import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

/**
 * Runs the existing specs the audit cites as coverage (PASS-existing), in the order the real config runs them, against
 * one fresh suite. `W3_FILES` is a comma list of spec files.
 */
const files = (process.env.W3_FILES ?? '')
  .split(',')
  .filter(Boolean)
  .map((f) => `**/${f}`)
export default defineConfig({
  testDir: '../../webmail/suite',
  testMatch: files,
  globalSetup: '../../webmail/suite/global-setup.ts',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['json', { outputFile: '../../../test-results/w3-cal-existing.json' }]],
  outputDir: '../../../test-results/w3-cal-existing',
  use: { baseURL: process.env.WEBMAIL_SUITE_URL, trace: 'retain-on-failure' },
  projects: [
    {
      name: 'chromium',
      testIgnore: ['phone.suite.ts', 'files-phone.suite.ts'],
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1400, height: 900 } },
    },
    ...PHONES.map((p) => ({
      ...p,
      testMatch: files.filter((f) => /\/(phone|calendar-fr|event-video|join-links)\.suite\.ts$/.test(f)),
    })),
  ],
})
