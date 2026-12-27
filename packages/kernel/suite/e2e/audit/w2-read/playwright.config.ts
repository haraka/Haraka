import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

/** What also runs on the two phones: the screens a person uses there; Chromium-only features skip themselves. */
const PHONE_SPECS = [
  'reader.suite.spec.ts',
  'attachments.suite.spec.ts',
  'images.fake.spec.ts',
  'phone.fake.spec.ts',
  'identities.suite.spec.ts',
  'vacation.suite.spec.ts',
  'vacation.fake.spec.ts',
]

/**
 * The reader, attachments, remote images, compose, rich text, send, appearance, vacation and identities of the webmail.
 * `*.fake.spec.ts` run against the webmail on the fake JMAP server (one per worker); `*.suite.spec.ts` against the real
 * suite that global-setup starts.
 */
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  globalSetup: './global-setup.ts',
  // the tests of a suite share two accounts, and the server answers an account's fifth request in flight with 400 `too many concurrent requests`
  workers: 1,
  fullyParallel: false,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../../../test-results/audit-w2-read',
  use: { trace: 'retain-on-failure' },
  projects: [
    {
      name: 'chromium',
      testIgnore: 'phone.fake.spec.ts',
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1400, height: 900 } },
    },
    ...PHONES.map((p) => ({ ...p, testMatch: PHONE_SPECS })),
  ],
})
