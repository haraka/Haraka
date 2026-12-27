import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

/**
 * Audit w1-shell. `*.spec.ts` files run against the webmail with the fake JMAP server (`useFake()`), `*.suite.ts` files
 * against the real suite (`useSuite()`); each file starts its own server, so files can run in parallel workers. Files
 * named `*.phone.*` run in the iphone and android projects, the rest in chromium. Run from packages/kernel/suite:
 * `npx playwright test -c e2e/audit/w1-shell/playwright.config.ts`.
 */
const phoneSpecs = ['*.phone.spec.ts', '*.phone.suite.ts']

export default defineConfig({
  testDir: '.',
  testMatch: ['*.spec.ts', '*.suite.ts'],
  workers: 2,
  fullyParallel: false,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../../test-results/audit-w1-shell',
  use: { trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    {
      name: 'chromium',
      testIgnore: phoneSpecs,
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1400, height: 900 } },
    },
    ...PHONES.map((p) => ({ ...p, testMatch: phoneSpecs })),
  ],
})
