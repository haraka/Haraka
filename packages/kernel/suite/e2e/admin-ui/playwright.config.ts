import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  globalSetup: './global-setup.ts',
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['json', { outputFile: '../test-results/e2e.json' }]],
  outputDir: '../test-results/artifacts',
  use: { baseURL: process.env.ADMIN_E2E_URL, trace: 'retain-on-failure' },
  // the sweeps meet the seeded data: every other spec waits for them, whatever the number of workers
  projects: [
    {
      name: 'sweeps',
      testMatch: 'a-sweep.spec.ts',
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1300, height: 900 } },
    },
    {
      name: 'chromium',
      testIgnore: 'a-sweep.spec.ts',
      dependencies: ['sweeps'],
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1300, height: 900 } },
    },
  ],
})
