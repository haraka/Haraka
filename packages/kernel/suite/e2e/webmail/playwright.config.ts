import { defineConfig, devices } from '@playwright/test'
import { PHONES } from './phone.ts'

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  globalSetup: './global-setup.ts',
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['json', { outputFile: '../test-results/e2e.json' }]],
  outputDir: '../test-results/artifacts',
  use: { baseURL: process.env.WEBMAIL_E2E_URL, trace: 'retain-on-failure' },
  projects: [
    {
      name: 'chromium',
      testIgnore: [
        'phone.spec.ts',
        'swipe.spec.ts',
        'reader-phone.spec.ts',
        'labels-phone.spec.ts',
        'snooze-phone.spec.ts',
      ],
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1400, height: 900 } },
    },
    ...PHONES.map((p) => ({
      ...p,
      testMatch: [
        'phone.spec.ts',
        'language.spec.ts',
        'shell-language.spec.ts',
        'swipe.spec.ts',
        'resume.spec.ts',
        'images.spec.ts',
        'badge.spec.ts',
        'thread-scroll.spec.ts',
        'open-read.spec.ts',
        'mail-indicator.spec.ts',
        'mail-fr-phone.spec.ts',
        'reader-phone.spec.ts',
        'sender-checks.spec.ts',
        'labels-phone.spec.ts',
        'snooze-phone.spec.ts',
      ],
    })),
  ],
})
