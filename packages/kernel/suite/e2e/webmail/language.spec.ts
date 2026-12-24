import { expect, test } from '@playwright/test'
import { login, reset, seedDeviceLanguage } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

const SETTINGS = '/webmail/#/settings/appearance'
const html = (page: import('@playwright/test').Page) => page.locator('html')

test('the picker changes the language of the page and keeps it across a reload', async ({ page }) => {
  await login(page)
  await page.goto(SETTINGS)
  await expect(html(page)).toHaveAttribute('lang', 'en')
  const picker = page.getByLabel('Language')
  await expect(picker).toHaveValue('')
  await picker.selectOption('fr-CA')
  await expect(html(page)).toHaveAttribute('lang', 'fr-CA')
  await expect(page.getByLabel('Langue')).toHaveValue('fr-CA')
  await expect(page.getByText('Le mode automatique suit la langue de votre navigateur.')).toBeVisible()
  await page.reload()
  await expect(html(page)).toHaveAttribute('lang', 'fr-CA')
  await expect(page.getByLabel('Langue')).toHaveValue('fr-CA')
  await page.getByLabel('Langue').selectOption('')
  await expect(html(page)).toHaveAttribute('lang', 'en')
  await expect(page.getByLabel('Language')).toHaveValue('')
})

test('a second device signs in and finds the language the first one saved', async ({ page, browser, request }) => {
  await login(page)
  await page.goto(SETTINGS)
  await page.getByLabel('Language').selectOption('fr-CA')
  await expect(html(page)).toHaveAttribute('lang', 'fr-CA')
  const device = test.info().project.use
  const other = await browser.newContext({ baseURL: device.baseURL ?? undefined, locale: 'en-US' })
  try {
    const second = await other.newPage()
    await login(second)
    await expect(html(second)).toHaveAttribute('lang', 'fr-CA')
    await second.goto(SETTINGS)
    await expect(second.getByLabel('Langue')).toHaveValue('fr-CA')
    expect(await second.evaluate(() => localStorage.getItem('haraka.language'))).toBe('fr-CA')
  } finally {
    await other.close()
  }
  void request
})

test('?lang=en-XA shows the picker in the pseudo-language', async ({ page }) => {
  await login(page)
  await page.goto(`/webmail/?lang=en-XA${SETTINGS.slice('/webmail/'.length)}`)
  await expect(html(page)).toHaveAttribute('lang', 'en-XA')
  const label = page.locator('label', { has: page.locator('select[name=language]') })
  await expect(label).toContainText(/^\[.*\]/)
  await expect(label).not.toContainText('Language')
  await expect(page.locator('select[name=language] option').first()).toHaveText(/^\[.*\]$/)
})

test('a device that remembers French follows the account when the account is automatic', async ({ page }) => {
  await seedDeviceLanguage(page, 'fr-CA')
  await page.goto('/webmail/')
  await expect(page.getByRole('button', { name: 'Se connecter' })).toBeVisible()
  await page.locator('input[name=username]').fill('alice@example.com')
  await page.locator('input[name=password]').fill('alice-password')
  await page.locator('button[type=submit]').click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await expect(html(page)).toHaveAttribute('lang', 'en')
  expect(await page.evaluate(() => localStorage.getItem('haraka.language'))).toBeNull()
})

test.describe('a server default of French, in a browser that speaks German', () => {
  test.use({ locale: 'de-DE' })

  test('shows French, remembers the default for the next start, and lets the person choose another language', async ({
    page,
    request,
  }) => {
    await reset(request, 60, { defaultLanguage: 'fr-CA' })
    await login(page)
    await expect(html(page)).toHaveAttribute('lang', 'fr-CA')
    await page.goto(SETTINGS)
    await expect(page.getByLabel('Langue')).toHaveValue('')
    expect(await page.evaluate(() => localStorage.getItem('haraka.defaultLanguage'))).toBe('fr-CA')
    await page.reload()
    await expect(page.getByLabel('Langue')).toBeVisible()
    await page.getByLabel('Langue').selectOption('en')
    await expect(html(page)).toHaveAttribute('lang', 'en')
  })
})

test.describe('a server default of French, in a browser that speaks English', () => {
  test.use({ locale: 'en-GB' })

  test('shows English: the browser’s language with a catalog comes before the default', async ({ page, request }) => {
    await reset(request, 60, { defaultLanguage: 'fr-CA' })
    await login(page)
    await expect(html(page)).toHaveAttribute('lang', 'en')
    await page.goto(SETTINGS)
    await expect(page.getByLabel('Language')).toHaveValue('')
  })
})

test.describe('a slow catalog', () => {
  // page.route does not see what a service worker answers, and the worker keeps a chunk it has fetched once
  test.use({ serviceWorkers: 'block' })

  test('the picker shows French from the first paint, with no English before it', async ({ page }) => {
    await login(page)
    await page.goto(SETTINGS)
    await page.getByLabel('Language').selectOption('fr-CA')
    await expect(html(page)).toHaveAttribute('lang', 'fr-CA')
    await page.addInitScript(() => {
      const seen = new Set<string>()
      Object.assign(window, { __seen: seen })
      const note = () => {
        const text = document.body?.textContent ?? ''
        for (const word of ['Language', 'Automatic', 'Langue', 'Automatique']) if (text.includes(word)) seen.add(word)
      }
      new MutationObserver(note).observe(document, { childList: true, subtree: true, characterData: true })
    })
    // a slow catalog: an app that rendered before it arrived would show English meanwhile
    await page.route('**/assets/core.fr-CA-*.js', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 700))
      await route.continue()
    })
    await page.reload()
    await expect(page.getByLabel('Langue')).toBeVisible()
    await expect(html(page)).toHaveAttribute('lang', 'fr-CA')
    const seen = await page.evaluate(() => [...((window as unknown as { __seen: Set<string> }).__seen ?? [])])
    expect(seen).toContain('Langue')
    expect(seen).not.toContain('Language')
    expect(seen).not.toContain('Automatic')
  })
})

test.describe('a start that cannot finish', () => {
  test('says so in the language of the device', async ({ page }) => {
    await seedDeviceLanguage(page, 'fr-CA')
    await page.route('**/config.json', (route) => route.abort())
    await page.goto('/webmail/')
    await expect(page.locator('#app')).toContainText('La messagerie Web n’a pas pu démarrer')
  })

  test('says so in English when the device has no other language', async ({ page }) => {
    await page.route('**/config.json', (route) => route.abort())
    await page.goto('/webmail/')
    await expect(page.locator('#app')).toContainText('The webmail could not start')
  })

  test('shows the loading text of the device while the config is slow', async ({ page }) => {
    await seedDeviceLanguage(page, 'fr-CA')
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    await page.route('**/config.json', async (route) => {
      await gate
      await route.continue()
    })
    await page.goto('/webmail/', { waitUntil: 'commit' })
    await expect(page.locator('.boot')).toHaveText('Chargement…')
    release()
    await expect(page.getByRole('button', { name: 'Se connecter' })).toBeVisible()
  })
})
