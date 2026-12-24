import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../phone.ts'

/** The filter editor against the suite with delivery: rules made in the webmail file real mail. */
export default defineConfig({
  testDir: '.',
  testMatch: '*.filters.ts',
  globalSetup: './global-setup.ts',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../../test-results/filters-artifacts',
  use: { baseURL: process.env.FILTERS_SUITE_URL, trace: 'retain-on-failure' },
  projects: [
    {
      name: 'chromium',
      testIgnore: 'phone.filters.ts',
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1400, height: 900 } },
    },
    ...PHONES.map((p) => ({ ...p, testMatch: 'phone.filters.ts' })),
  ],
})
