import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  globalSetup: './global-setup.ts',
  reporter: 'list',
  outputDir: '../test-results',
  use: { baseURL: process.env.LISTS_E2E_URL, ...devices['Desktop Chrome'], locale: 'en-US' },
})
