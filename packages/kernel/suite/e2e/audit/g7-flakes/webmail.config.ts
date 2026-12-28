import { defineConfig } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

/** The webmail e2e server (e2e/webmail), for the regression tests of worker g7-flakes. */
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  globalSetup: '../../webmail/global-setup.ts',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: process.env.G7_OUT ?? '../../test-results/g7-flakes-webmail',
  use: { baseURL: process.env.WEBMAIL_E2E_URL, trace: 'retain-on-failure' },
  projects: PHONES,
})
