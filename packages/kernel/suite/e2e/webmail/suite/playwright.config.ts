import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../phone.ts'

/** The webmail against the real suite server (s-server + s-jmap), not the fake. `npm run e2e:suite`. */
export default defineConfig({
  testDir: '.',
  testMatch: '*.suite.ts',
  globalSetup: './global-setup.ts',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../../test-results/suite-artifacts',
  use: { baseURL: process.env.WEBMAIL_SUITE_URL, trace: 'retain-on-failure' },
  projects: [
    {
      name: 'chromium',
      testIgnore: ['phone.suite.ts', 'files-phone.suite.ts'],
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1400, height: 900 } },
    },
    ...PHONES.map((p) => ({
      ...p,
      testMatch: [
        'phone.suite.ts',
        'masked.suite.ts',
        'booking.suite.ts',
        'calendar-fr.suite.ts',
        'event-video.suite.ts',
        'files-phone.suite.ts',
        'join-links.suite.ts',
        'keep-signed-in.suite.ts',
        'i18n-wm-h.suite.ts',
        'compose-language.suite.ts',
        'files-language.suite.ts',
      ],
    })),
  ],
})
