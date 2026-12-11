import { expect, test } from '@playwright/test'
import { ALICE } from './global-setup.ts'

/** Imported by a computed path, as in global-setup.ts. */
const suiteServer = '../../../test/webmail/support/suite-server.ts'

type SuiteServer = { base: string; stop(): Promise<void> }

// A server whose jmap.ini public_url names another host: the static site's host is one of its own names too, as on
// an install that serves its website and the webmail on one listener. Chromium resolves *.localhost to loopback.
let suite: SuiteServer
test.beforeAll(async () => {
  const { startSuiteServer } = (await import(suiteServer)) as {
    startSuiteServer: (files: Record<string, string>) => Promise<SuiteServer>
  }
  suite = await startSuiteServer({
    'jmap.ini': '[main]\npublic_url=http://mail.suite.test\n',
    'http.ini': '[main]\nhost=127.0.0.1\nport=0\n[static]\nroot=site\nhosts=site.localhost\n',
  })
})
test.afterAll(() => suite?.stop())

test('webmail on a second host name of the server shows the folders', async ({ page }) => {
  const port = new URL(suite.base).port
  await page.goto(`http://site.localhost:${port}/webmail/`)
  await page.getByLabel('Email address').fill(ALICE.username)
  await page.getByLabel('Password').fill(ALICE.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await expect(page.locator('[data-role=inbox] .folder-link')).toBeVisible()
  await expect(page.locator('[data-role=sent] .folder-link')).toBeVisible()
})
