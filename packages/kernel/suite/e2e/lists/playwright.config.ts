import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../webmail/phone.ts'

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  globalSetup: './global-setup.ts',
  reporter: 'list',
  outputDir: '../test-results',
  use: { baseURL: process.env.LISTS_E2E_URL },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], locale: 'en-US' } }, ...PHONES],
})
