import type { Page } from '@playwright/test'
import { expect, listRows, suiteSignIn, test } from './kit.ts'
import { useSuite } from './suite.ts'

const suite = useSuite({
  prepare: async (s) =>
    void (await s.mail([
      { subject: 'Offline reading', at: '2026-11-03T10:00:00Z', text: 'secret body of the mail' },
      { subject: 'Second message', at: '2026-11-02T10:00:00Z' },
    ])),
})

const SHELL = [
  'config.json',
  'manifest.webmanifest',
  'favicon.svg',
  'icon.svg',
  'icon-maskable.svg',
  'icon-192.png',
  'icon-512.png',
  'apple-touch-icon.png',
]

/** Waits until the page is controlled by the worker, which has finished installing. */
async function controlled(page: Page): Promise<void> {
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true)
}

const cacheKeys = (page: Page) =>
  page.evaluate(async () => {
    const out: Record<string, string[]> = {}
    for (const name of await caches.keys())
      out[name] = (await (await caches.open(name)).keys()).map((r) => new URL(r.url).pathname.replace('/webmail/', ''))
    return out
  })

test('WM-PWA-001: the manifest names the installed app and every icon it lists is served', async ({
  page,
  request,
}) => {
  await page.goto('/webmail/')
  const href = await page.locator('link[rel=manifest]').getAttribute('href')
  expect(href).toBe('./manifest.webmanifest')
  const res = await request.get('/webmail/manifest.webmanifest')
  expect(res.headers()['content-type']).toContain('application/manifest+json')
  const manifest = (await res.json()) as {
    name: string
    short_name: string
    start_url: string
    scope: string
    display: string
    theme_color: string
    background_color: string
    icons: { src: string; sizes: string; type: string; purpose: string }[]
  }
  expect(manifest).toMatchObject({ display: 'standalone', start_url: './', scope: './', theme_color: '#2563eb' })
  expect(manifest.name).toBe('Haraka Webmail')
  expect(manifest.short_name).toBe('Mail')
  expect(manifest.icons.map((i) => `${i.sizes} ${i.type} ${i.purpose}`)).toEqual([
    'any image/svg+xml any',
    '192x192 image/png any',
    '512x512 image/png any',
    'any image/svg+xml maskable',
  ])
  for (const icon of manifest.icons) {
    const r = await request.get(`/webmail/${icon.src.replace('./', '')}`)
    expect(r.status(), icon.src).toBe(200)
    expect(r.headers()['content-type'], icon.src).toContain(icon.type)
  }
  await expect(page.locator('meta[name=theme-color]').first()).toHaveAttribute('content', /.+/)
  await expect(page.locator('link[rel=apple-touch-icon]')).toHaveAttribute('href', /apple-touch-icon\.png/)
})

test('WM-PWA-002: the worker controls the page, keeps the shell in a build-named cache and drops older caches', async ({
  page,
}) => {
  await suiteSignIn(page)
  await controlled(page)
  expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toMatch(/\/webmail\/sw\.js$/)
  const reg = await page.evaluate(async () => {
    const r = await navigator.serviceWorker.ready
    return { scope: r.scope, type: (await fetch('./sw.js').then((x) => x.text())).includes('import') }
  })
  expect(reg.scope).toMatch(/\/webmail\/$/)
  const caches1 = await cacheKeys(page)
  const names = Object.keys(caches1)
  expect(names).toHaveLength(1)
  expect(names[0]).toMatch(/^webmail-shell-.+/)
  const kept = caches1[names[0] as string] ?? []
  for (const file of SHELL) expect(kept, file).toContain(file)
  // a stale cache of an older build is removed when a new worker activates
  await page.evaluate(() => caches.open('webmail-shell-older-build'))
  await page.evaluate(async () => {
    await (await navigator.serviceWorker.ready).unregister()
  })
  await page.reload()
  await page.evaluate(() => navigator.serviceWorker.ready)
  await expect.poll(async () => Object.keys(await cacheKeys(page))).toEqual(names)
})

test('WM-PWA-004: after reading mail the worker holds only shell files and hashed assets, nothing of the mail or the session', async ({
  page,
}) => {
  await suiteSignIn(page)
  await controlled(page)
  await listRows(page).first().click()
  await expect(page.locator('.plain-body, .html-body').first()).toContainText('secret body')
  await page.goto('/webmail/#/settings')
  await page.goto('/webmail/#/')
  const all = Object.values(await cacheKeys(page)).flat()
  expect(all.length).toBeGreaterThan(5)
  for (const path of all) expect(path === '' || SHELL.includes(path) || path.startsWith('assets/'), path).toBe(true)
  const urls = await page.evaluate(async () => {
    const out: string[] = []
    for (const name of await caches.keys())
      for (const r of await (await caches.open(name)).keys()) out.push(new URL(r.url).pathname)
    return out
  })
  expect(urls.filter((u) => /\/(jmap|auth|api|\.well-known)\//.test(u))).toEqual([])
  const bodies = await page.evaluate(async () => {
    let text = ''
    for (const name of await caches.keys()) {
      const c = await caches.open(name)
      for (const r of await c.keys()) text += await (await c.match(r))?.text()
    }
    return text
  })
  expect(bodies).not.toContain('secret body of the mail')
})

test('WM-PWA-005: hashed assets come from the cache first, the shell and config come from the network first', async ({
  page,
  context,
}) => {
  await suiteSignIn(page)
  await controlled(page)
  const script = (await page.evaluate(() =>
    [...document.scripts].map((s) => s.src).find((s) => /assets\//.test(s)),
  )) as string
  const seen: string[] = []
  context.on('request', (r) => {
    if (r.serviceWorker() !== null) seen.push(new URL(r.url()).pathname)
  })
  // a hashed asset the page asked for before: no request leaves the worker for it
  await page.evaluate(async (src) => void (await (await fetch(src)).text()), script)
  expect(seen.filter((p) => p.includes('/assets/'))).toEqual([])
  // the shell: the network answer wins while it is there
  await context.route('**/webmail/config.json', async (route) => {
    const real = await route.fetch()
    const json = (await real.json()) as Record<string, unknown>
    await route.fulfill({ response: real, json: { ...json, title: 'Changed by the network' } })
  })
  const online = await page.evaluate(
    async () => ((await (await fetch('./config.json')).json()) as { title: string }).title,
  )
  expect(online).toBe('Changed by the network')
  // and the cache holds that newest copy for the next offline start
  await context.setOffline(true)
  const offline = await page.evaluate(
    async () => ((await (await fetch('./config.json')).json()) as { title: string }).title,
  )
  expect(offline).toBe('Changed by the network')
  await context.setOffline(false)
})

test('WM-PWA-006: the catalogs of the language in use are kept, so an offline start speaks it', async ({
  page,
  context,
}) => {
  await suiteSignIn(page)
  await controlled(page)
  await page.goto('/webmail/#/settings/appearance')
  await page.getByLabel('Language').selectOption('fr-CA')
  await expect(page.getByLabel('Langue')).toBeVisible()
  await expect
    .poll(async () =>
      Object.values(await cacheKeys(page))
        .flat()
        .some((p) => /^assets\/.+\.fr-CA-.+\.js$/.test(p)),
    )
    .toBe(true)
  await context.setOffline(true)
  await page.reload()
  await expect(page.locator('#app')).toContainText('La messagerie Web n’a pas pu démarrer')
  await context.setOffline(false)
})

test('WM-PWA-007: the page asks for a newer worker when it is shown again (there is no update prompt)', async ({
  page,
  context,
}) => {
  await page.addInitScript(() => {
    const w = window as unknown as { updateChecks: number }
    w.updateChecks = 0
    const update = ServiceWorkerRegistration.prototype.update
    ServiceWorkerRegistration.prototype.update = function () {
      w.updateChecks += 1
      return update.call(this)
    }
  })
  await suiteSignIn(page)
  await controlled(page)
  const before = await page.evaluate(() => (window as unknown as { updateChecks: number }).updateChecks)
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { updateChecks: number }).updateChecks))
    .toBeGreaterThan(before)
  // the worker script itself is never kept by the browser's HTTP cache
  expect((await context.request.get(`${suite.base}/webmail/sw.js`)).headers()['cache-control']).toBe('no-cache')
  await expect(page.getByText(/new version|update available/i)).toHaveCount(0)
})

test('WM-PWA-008: nothing in the app takes over the browser install prompt', async ({ page }) => {
  await suiteSignIn(page)
  const src = await page.evaluate(() => [...document.scripts].map((s) => s.src).find((s) => /assets\//.test(s)) ?? '')
  const bundle = await (await page.request.get(src)).text()
  expect(bundle).not.toContain('beforeinstallprompt')
  await expect(page.getByRole('button', { name: /install/i })).toHaveCount(0)
})

test("WM-PWA-009: a notification's open-notice message moves the page to the message it names", async ({ page }) => {
  await suiteSignIn(page)
  await controlled(page)
  const base = await page.evaluate(() => new URL('./', location.href).href)
  await page.evaluate((url) => {
    navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'open-notice', url } }))
  }, `${base}#/calendar/day/2030-01-01`)
  await expect(page).toHaveURL(/#\/calendar\/day\/2030-01-01$/)
  // an address outside the app is not followed
  await page.evaluate(() => {
    navigator.serviceWorker.dispatchEvent(
      new MessageEvent('message', { data: { type: 'open-notice', url: 'https://evil.example/' } }),
    )
  })
  await expect(page).toHaveURL(/#\/calendar\/day\/2030-01-01$/)
})
