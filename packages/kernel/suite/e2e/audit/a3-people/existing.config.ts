import { defineConfig, devices } from '@playwright/test'

/** Runs the existing admin specs that the audit cites as coverage, on their own harness, unchanged. */
export default defineConfig({
  testDir: '../../admin-ui',
  testMatch: ['accounts', 'sharing', 'lists', 'attention', 'masked', 'nav', 'files', 'retention-lists-french'].map(
    (n) => `${n}.spec.ts`,
  ),
  globalSetup: '../../admin-ui/global-setup.ts',
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['json', { outputFile: '../../../test-results/a3-people-existing.json' }]],
  outputDir: '../../../test-results/a3-people-existing-artifacts',
  use: { baseURL: process.env.ADMIN_E2E_URL, trace: 'retain-on-failure' },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1300, height: 900 } },
    },
  ],
})
