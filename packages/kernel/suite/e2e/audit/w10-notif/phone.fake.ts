import { login, reset } from '../../webmail/support.ts'
import { expect, test } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

const HOME_SCREEN =
  'On iPhone and iPad, add this page to your Home Screen (Share → Add to Home Screen) and open it from there to get notifications.'

test('WM-NTF-004: iPhone Safari outside the Home Screen is told to add the page; other phones are not', async ({
  page,
}, info) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'PushManager')
  })
  await login(page)
  await page.goto('/webmail/#/settings/notifications')
  const card = page.locator('.settings-body .card')
  if (info.project.name.startsWith('iphone')) {
    await expect(card.getByText(HOME_SCREEN)).toBeVisible()
    expect(await page.evaluate(() => (navigator as { standalone?: boolean }).standalone)).not.toBe(true)
  } else {
    await expect(card.getByText('This browser cannot show push notifications.')).toBeVisible()
    await expect(card.getByText(HOME_SCREEN)).toHaveCount(0)
  }
  await expect(card.getByRole('button', { name: 'Turn on notifications' })).toHaveCount(0)
})

test('WM-NTF-014: on a phone the badge setting fits and carries its help', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'setAppBadge', { configurable: true, value: () => Promise.resolve() })
    Object.defineProperty(navigator, 'clearAppBadge', { configurable: true, value: () => Promise.resolve() })
  })
  await login(page)
  await page.goto('/webmail/#/settings/notifications')
  await expect(page.getByLabel('Show unread count on the app icon')).toBeChecked()
  await expect(page.getByText('iPhone needs notifications allowed for the app.')).toBeVisible()
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
  expect(fits).toBe(true)
})
