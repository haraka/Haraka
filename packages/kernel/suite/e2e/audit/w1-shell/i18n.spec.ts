import { useFake } from './fake.ts'
import { expect, fakeLogin, test } from './kit.ts'
import { reset } from '../../webmail/support.ts'

useFake()
test.beforeEach(async ({ request }) => reset(request))

const html = (page: import('@playwright/test').Page) => page.locator('html')

test.describe('a German browser', () => {
  test.use({ locale: 'de-DE' })

  test('WM-I18-007: with no German catalog and no server default the webmail stays in English', async ({ page }) => {
    await page.goto('/webmail/')
    await expect(page.getByText('Sign in to your mailbox')).toBeVisible()
    await expect(html(page)).toHaveAttribute('lang', 'en')
    await expect(html(page)).toHaveAttribute('dir', 'ltr')
    await fakeLogin(page)
    await expect(html(page)).toHaveAttribute('lang', 'en')
    await expect(
      page.getByRole('link', { name: 'Compose' }).or(page.getByRole('button', { name: 'Compose' })),
    ).toBeVisible()
  })
})

test('WM-I18-001: the language comes from ?lang=, then the account, then the device, then the browser', async ({
  page,
}) => {
  // the device remembers French: it beats the English browser on the sign-in page
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('seeded')) localStorage.setItem('haraka.language', 'fr-CA')
    sessionStorage.setItem('seeded', '1')
  })
  await page.goto('/webmail/')
  await expect(page.getByText('Connectez-vous à votre boîte aux lettres')).toBeVisible()
  await expect(html(page)).toHaveAttribute('lang', 'fr-CA')
  await page.getByLabel('Adresse courriel').fill('alice@example.com')
  await page.getByLabel('Mot de passe').fill('alice-password')
  await page.getByRole('button', { name: 'Se connecter' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  // an automatic account setting replaces the device's memory: the browser's language (English) shows
  await expect(html(page)).toHaveAttribute('lang', 'en')
  // the account chooses French: it beats a device that says English
  await page.goto('/webmail/#/settings/appearance')
  await page.getByLabel('Language').selectOption('fr-CA')
  await expect(html(page)).toHaveAttribute('lang', 'fr-CA')
  await page.evaluate(() => localStorage.setItem('haraka.language', 'en'))
  await page.reload()
  await expect(html(page)).toHaveAttribute('lang', 'fr-CA')
  await expect(page.getByLabel('Langue')).toHaveValue('fr-CA')
  // ?lang= beats the account
  await page.goto('/webmail/?lang=en#/settings/appearance')
  await expect(html(page)).toHaveAttribute('lang', 'en')
  await expect(page.getByLabel('Language')).toBeVisible()
})
