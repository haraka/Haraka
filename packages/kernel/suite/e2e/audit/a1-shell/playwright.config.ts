import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

/**
 * The admin audit (worker a1-shell) against the real server: `npm run admin-ui:e2e`'s harness, with its own specs.
 * Phone rows run again on the iphone (WebKit) and android (Chromium) projects.
 */
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  globalSetup: './global-setup.ts',
  workers: 2,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['json', { outputFile: '../../test-results/a1-shell.json' }]],
  outputDir: '../../test-results/a1-shell-artifacts',
  use: { baseURL: process.env.ADMIN_E2E_URL, trace: 'retain-on-failure' },
  projects: [
    {
      name: 'chromium',
      testIgnore: ['phone-*.spec.ts'],
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1300, height: 900 } },
    },
    ...PHONES.map((p) => ({ ...p, testMatch: ['phone-*.spec.ts'], use: { ...p.use, ignoreHTTPSErrors: true } })),
  ],
})
