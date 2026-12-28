import { defineConfig, devices } from '@playwright/test'

/** The admin gaps found by reading (P-06 domains, P-07 queue release, P-10 exports), each spec file on a real suite server of its own. */
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  workers: 2,
  fullyParallel: false,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../../test-results/g6-adminB-artifacts',
  use: { trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1300, height: 900 } },
    },
  ],
})
