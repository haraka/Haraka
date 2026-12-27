import { defineConfig, devices } from '@playwright/test'

/** The domains, DNS, blocklists and certificates audit: each spec file starts its own real server (`fixtures.ts`). */
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  workers: 2,
  fullyParallel: false,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['json', { outputFile: './test-results/e2e.json' }]],
  outputDir: './test-results/artifacts',
  use: { trace: 'on', screenshot: 'only-on-failure' },
  projects: [
    {
      name: 'chromium',
      testIgnore: 'phone.spec.ts',
      use: { ...devices['Desktop Chrome'], locale: 'en-US', viewport: { width: 1300, height: 900 } },
    },
    // WebKit keeps no session cookie from this suite's plain HTTP (`__Host-…; Secure`), so both phones are Chromium
    // with the phone's screen, touch and user agent
    {
      name: 'iphone',
      testMatch: 'phone.spec.ts',
      use: { ...devices['iPhone 15'], browserName: 'chromium', locale: 'en-US' },
    },
    { name: 'android', testMatch: 'phone.spec.ts', use: { ...devices['Galaxy S24'], locale: 'en-US' } },
  ],
})
