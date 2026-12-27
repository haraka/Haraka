import { defineConfig, devices } from '@playwright/test'

/** Runs the product's own admin-ui specs unchanged, to confirm the rows the inventory calls fully covered. */
export default defineConfig({
  testDir: '../../admin-ui',
  testMatch: '*.spec.ts',
  globalSetup: '../../admin-ui/global-setup.ts',
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['json', { outputFile: '../../test-results/a1-shell-existing.json' }]],
  outputDir: '../../test-results/a1-shell-existing-artifacts',
  use: { baseURL: process.env.ADMIN_E2E_URL, trace: 'retain-on-failure' },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1300, height: 900 } },
    },
  ],
})
