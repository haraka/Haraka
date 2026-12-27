import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

/** The admin app's operations pages against the real suite server (see support/server.ts). `npm run e2e:audit:a4` is not wired: run it with this config. */
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  workers: 2,
  fullyParallel: false,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['json', { outputFile: '../../test-results/a4-ops.json' }]],
  outputDir: '../../test-results/a4-ops-artifacts',
  use: { trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    {
      name: 'chromium',
      testIgnore: ['phone.spec.ts'],
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1300, height: 900 } },
    },
    ...PHONES.map((p) => ({ ...p, testMatch: ['phone.spec.ts'] })),
  ],
})
