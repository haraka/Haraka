import { defineConfig, devices } from '@playwright/test'
import { PHONES } from '../../webmail/phone.ts'

/**
 * Notifications, push and delegation. `*.suite.ts` runs against the real suite server, `*.fake.ts` against the fake
 * JMAP webmail (badge and "server without Web Push" rows), `phone.*` on the two phones.
 * `npx playwright test -c e2e/audit/w10-notif/playwright.config.ts` from packages/kernel/suite.
 */
const suite = process.env.WEBMAIL_SUITE_URL
const fake = process.env.WEBMAIL_E2E_URL
const desktop = { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1400, height: 900 } }

export default defineConfig({
  testDir: '.',
  globalSetup: './global-setup.ts',
  workers: 2,
  // Chromium now and then loses a pushed notification in a fresh browser (about 1 test in 25 of the push tests)
  retries: 1,
  fullyParallel: false,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../../../test-results/w10-notif',
  use: { trace: 'retain-on-failure' },
  projects: [
    // the full Chromium: the headless shell cannot show notifications
    {
      name: 'chromium',
      testMatch: '*.suite.ts',
      testIgnore: 'phone.suite.ts',
      use: { ...desktop, channel: 'chromium', baseURL: suite },
    },
    // one fake server: its projects run one after the other
    { name: 'chromium-fake', testMatch: '*.fake.ts', testIgnore: 'phone.fake.ts', use: { ...desktop, baseURL: fake } },
    ...PHONES.flatMap((p, i) => [
      { ...p, name: `${p.name}`, testMatch: 'phone.suite.ts', use: { ...p.use, baseURL: suite } },
      {
        ...p,
        name: `${p.name}-fake`,
        testMatch: 'phone.fake.ts',
        dependencies: [i === 0 ? 'chromium-fake' : `${PHONES[i - 1]?.name}-fake`],
        use: { ...p.use, baseURL: fake },
      },
    ]),
  ],
})
