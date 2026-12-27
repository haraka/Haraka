import { expect, newUser, signIn, test } from './support.ts'
import { notPseudo, openIn } from '../../webmail/suite/localized.ts'

const FR = {
  intro:
    'Recevez une notification à l’arrivée d’un nouveau courriel ou au déclenchement d’un rappel de calendrier, même lorsque la messagerie Web est fermée. Sélectionner la notification ouvre le message ou le jour de l’événement.',
  enable: 'Activer les notifications',
  blocked: 'Les notifications sont bloquées dans ce navigateur',
  badge: 'Afficher le nombre de messages non lus sur l’icône de l’application',
  help: 'iPhone exige que les notifications soient autorisées pour l’application.',
}

/** The Badging API as a page that has it, so the checkbox shows in every browser. */
const badging = async (page: import('@playwright/test').Page) =>
  page.addInitScript(() => {
    Object.defineProperty(navigator, 'setAppBadge', { configurable: true, value: () => Promise.resolve() })
    Object.defineProperty(navigator, 'clearAppBadge', { configurable: true, value: () => Promise.resolve() })
  })

test('WM-NTF-041: the Notifications tab reads French', async ({ page }) => {
  await badging(page)
  await signIn(page, await newUser('ntf'))
  await openIn(page, 'fr-CA', '#/settings/notifications')
  const card = page.locator('.settings-body .card')
  await expect(card.getByRole('heading', { name: 'Notifications' })).toBeVisible()
  await expect(card.getByText(FR.intro)).toBeVisible()
  await expect(card.getByRole('button', { name: FR.enable })).toBeVisible()
  await expect(card.getByLabel(FR.badge)).toBeVisible()
  await expect(card.getByText(FR.help)).toBeVisible()
  // a refused prompt, in French
  await card.getByRole('button', { name: FR.enable }).click()
  await expect(card.locator('[aria-live=polite]')).toHaveText(FR.blocked)
})

test('WM-NTF-041: the Notifications tab in the pseudo-language has every text bracketed', async ({ page }) => {
  await badging(page)
  await signIn(page, await newUser('ntf'))
  await openIn(page, 'en-XA', '#/settings/notifications')
  await expect(page.locator('.settings-body .card button.primary')).toHaveText(/^\[/)
  await expect(page.locator('.settings-body .card .check')).toHaveText(/^\s*\[/)
  expect(await notPseudo(page, '.settings-body .card', '.no-data')).toEqual([])
  await page.locator('.settings-body .card button.primary').click()
  await expect(page.locator('.settings-body .card [aria-live=polite]')).toHaveText(/^\[/)
  expect(await notPseudo(page, '.settings-body .card', '.no-data')).toEqual([])
})

test('WM-NTF-040: choosing a language tells the worker, which keeps that language for offline starts', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const original = ServiceWorker.prototype.postMessage
    ServiceWorker.prototype.postMessage = function (this: ServiceWorker, ...args: [unknown, ...unknown[]]) {
      const log = JSON.parse(sessionStorage.getItem('toWorker') ?? '[]') as unknown[]
      sessionStorage.setItem('toWorker', JSON.stringify([...log, args[0]]))
      return original.apply(this, args as never)
    } as typeof original
  })
  await signIn(page, await newUser('ntf'))
  await page.evaluate(() => navigator.serviceWorker.ready)
  const cached = () =>
    page.evaluate(async () => {
      const urls: string[] = []
      for (const name of await caches.keys())
        for (const r of await (await caches.open(name)).keys()) urls.push(new URL(r.url).pathname)
      return urls
    })
  const before = await cached()
  await page.goto('/webmail/#/settings/appearance')
  await page.getByLabel('Language').selectOption('fr-CA')
  await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
  await expect
    .poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem('toWorker') ?? '[]') as unknown[]))
    .toContainEqual({ type: 'language', locale: 'fr-CA' })
  // the French catalog chunks join the cache the app starts from when offline
  await expect.poll(async () => (await cached()).filter((u) => !before.includes(u))).not.toEqual([])
  const added = (await cached()).filter((u) => !before.includes(u))
  expect(added.every((u) => /\/webmail\/assets\/.+\.js$/.test(u))).toBe(true)
  await page.getByLabel('Langue').selectOption('')
})
