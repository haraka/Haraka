import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

const run = process.env.A3_RUN ?? 'a3-people'

/** The people-and-sharing audit: its own server per run (global-setup.ts), one worker, one state. */
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  globalSetup: './global-setup.ts',
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['json', { outputFile: `../../../test-results/${run}.json` }]],
  outputDir: `../../../test-results/${run}-artifacts`,
  use: { baseURL: process.env.ADMIN_E2E_URL, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    {
      name: 'chromium',
      testIgnore: 'phone.spec.ts',
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1300, height: 900 } },
    },
    // WebKit drops the Secure session cookie over plain http (also on localhost), so the iPhone's size, touch and
    // user agent run in Chromium here; WebKit rendering stays a manual check on a real iPhone
    ...PHONES.map((p) => ({
      ...p,
      testMatch: 'phone.spec.ts',
      use: { ...p.use, browserName: 'chromium' as const, defaultBrowserType: 'chromium' as const },
    })),
  ],
})
