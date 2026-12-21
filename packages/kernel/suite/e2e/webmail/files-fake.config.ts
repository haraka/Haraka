import { defineConfig, devices } from '@playwright/test'
import { PHONES } from './phone.ts'

export default defineConfig({
  testDir: '.',
  testMatch: process.env.FILES_TESTS ?? 'suite/files*.suite.ts',
  globalSetup: './global-setup.ts',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../test-results/files-fake',
  use: { baseURL: process.env.WEBMAIL_E2E_URL, trace: 'off' },
  projects: [
    {
      name: 'chromium',
      testIgnore: /phone/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1400, height: 900 } },
    },
    ...PHONES.map((p) => ({ ...p, testMatch: ['suite/files-phone.suite.ts'] })),
  ],
})
