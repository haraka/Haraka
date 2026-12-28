import { request, createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Page } from '@playwright/test'
import { expect, newUser, suiteUrl, test } from './support.ts'

/**
 * The suite server behind a proxy that appends a line to `sw.js` from the second build on: the browser finds a new worker
 * script. The browser's update check is out of reach of `page.route`.
 */
let build = 1
let proxy: Server
let origin = ''
test.beforeAll(async () => {
  const target = new URL(suiteUrl())
  proxy = createServer((req, res) => {
    // no conditional request and no compression: the script is rewritten whole
    const { 'if-none-match': _, 'if-modified-since': __, ...headers } = req.headers
    const up = request(
      {
        host: target.hostname,
        port: target.port,
        path: req.url,
        method: req.method,
        headers: { ...headers, 'accept-encoding': 'identity' },
      },
      (answer) => {
        if (req.url?.split('?')[0] !== '/webmail/sw.js' || build === 1) {
          res.writeHead(answer.statusCode ?? 502, answer.headers)
          return void answer.pipe(res)
        }
        const chunks: Buffer[] = []
        answer.on('data', (c: Buffer) => chunks.push(c))
        answer.on('end', () => {
          const body = Buffer.concat([...chunks, Buffer.from(`\n// build ${build}`)])
          res.writeHead(answer.statusCode ?? 502, { ...answer.headers, 'content-length': body.length })
          res.end(body)
        })
      },
    )
    req.pipe(up)
  })
  await new Promise<void>((ok) => proxy.listen(0, '127.0.0.1', ok))
  origin = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
})
test.afterAll(() => new Promise<void>((ok) => proxy.close(() => ok())))
test.beforeEach(() => {
  build = 1
})

const lookForUpdate = (page: Page) =>
  page.evaluate(async () => {
    await (await navigator.serviceWorker.getRegistration('/webmail/'))?.update()
  })

/** A signed-in page under the worker's control, so the next worker it meets is an update. */
async function controlled(page: Page, lang?: string): Promise<void> {
  const user = await newUser('upd')
  await page.goto(`${origin}/webmail/`)
  await page.getByLabel('Email address').fill(user.username)
  await page.getByLabel('Password').fill(user.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  if (lang) {
    await page.goto(`${origin}/webmail/?lang=${lang}`)
    await expect(page.locator('html')).toHaveAttribute('lang', lang)
  }
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true)
}

const updateToast = (page: Page, text = 'A new version is ready.') => page.getByRole('status').filter({ hasText: text })

test('A9: the first install is not an update', async ({ page }) => {
  await controlled(page)
  await page.waitForTimeout(500)
  await expect(page.getByRole('button', { name: 'Reload' })).toHaveCount(0)
})

test('A9: a new worker shows a toast that never reloads the page, and Dismiss closes it', async ({ page }) => {
  await controlled(page)
  await page.evaluate(() => {
    ;(window as unknown as { open: string }).open = 'still here'
  })
  build = 2
  await lookForUpdate(page)
  const toast = updateToast(page)
  await expect(toast).toBeVisible()
  await expect(toast.getByRole('button', { name: 'Reload' })).toBeVisible()
  // nothing reloaded: the page keeps what it holds (a draft, for one)
  await page.waitForTimeout(1000)
  expect(await page.evaluate(() => (window as unknown as { open: string }).open)).toBe('still here')
  await toast.getByRole('button', { name: 'Dismiss' }).click()
  await expect(toast).toHaveCount(0)
  await page.waitForTimeout(500)
  await expect(toast).toHaveCount(0)
})

test('A9: each new version shows the toast again, and Reload loads the page again', async ({ page }) => {
  await controlled(page)
  const toast = updateToast(page)
  build = 2
  await lookForUpdate(page)
  await expect(toast).toBeVisible()
  await toast.getByRole('button', { name: 'Dismiss' }).click()
  await expect(toast).toHaveCount(0)

  build = 3
  await lookForUpdate(page)
  await expect(toast).toBeVisible()
  await page.evaluate(() => {
    ;(window as unknown as { open: string }).open = 'before reload'
  })
  await toast.getByRole('button', { name: 'Reload' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  expect(await page.evaluate(() => (window as unknown as { open?: string }).open)).toBeUndefined()
  await expect(toast).toHaveCount(0)
})

test('A9: the toast reads French', async ({ page }) => {
  await controlled(page, 'fr-CA')
  build = 2
  await lookForUpdate(page)
  const toast = updateToast(page, 'Une nouvelle version est prête.')
  await expect(toast).toBeVisible()
  await expect(toast.getByRole('button', { name: 'Recharger' })).toBeVisible()
  await expect(toast.getByRole('button', { name: 'Fermer' })).toBeVisible()
})
