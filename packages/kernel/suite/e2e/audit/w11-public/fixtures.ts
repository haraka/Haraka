import { expect, test as base } from '@playwright/test'
import { OAUTH_CALLBACK } from './world.ts'

/**
 * `test` with a page watcher: console errors, uncaught page errors and failed requests fail the test unless the test
 * said it provokes them (`expected.push(/.../)`). A navigation to a page the test knows answers 4xx is such a case.
 */
export const test = base.extend<{ expected: RegExp[] }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixtures a function needs from this pattern
  expected: async ({}, use) => use([]),
  page: async ({ page, expected }, use) => {
    const seen: string[] = []
    page.on('pageerror', (e) => seen.push(`pageerror: ${e.message}`))
    page.on('console', (m) => {
      // the browser logs a page that answers 4xx; a failing sub-request is caught from its response below
      if (m.type() === 'error' && !/^Failed to load resource: the server responded with a status of/.test(m.text()))
        seen.push(`console: ${m.text()}`)
    })
    page.on('response', (r) => {
      if (r.status() >= 400 && r.request().resourceType() !== 'document')
        seen.push(`response: ${r.status()} ${r.request().method()} ${r.url()}`)
    })
    page.on('requestfailed', (r) => {
      const why = r.failure()?.errorText ?? ''
      // the OAuth tests send the browser to an application's loopback address, where nothing listens
      if (r.url().startsWith(OAUTH_CALLBACK) || /ERR_ABORTED|NS_BINDING_ABORTED|cancelled/i.test(why)) return
      seen.push(`requestfailed: ${r.url()} ${why}`)
    })
    await use(page)
    expect(
      seen.filter((line) => !expected.some((re) => re.test(line))),
      'console errors, page errors and failed requests',
    ).toEqual([])
  },
})

export { expect }
