import { defineConfig, devices } from '@playwright/test'

/** The audit follow-ups of g1-imap-push: the admin harness' server (one per run), one state. */
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  globalSetup: '../../admin-ui/global-setup.ts',
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['json', { outputFile: '../../../test-results/g1-imap-push.json' }]],
  outputDir: '../../../test-results/g1-imap-push-artifacts',
  use: { baseURL: process.env.ADMIN_E2E_URL, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1300, height: 900 } },
    },
  ],
})
