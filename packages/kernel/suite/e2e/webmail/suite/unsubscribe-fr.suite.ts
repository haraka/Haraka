import { expect, test } from '@playwright/test'
import { englishLeft, fitsWidth } from './localized.ts'
import { unwrapped } from './public-pages.ts'
import { startUnsubscribeServer, type UnsubscribeServer } from './unsubscribe-server.ts'

let server: UnsubscribeServer
test.beforeAll(async () => {
  server = await startUnsubscribeServer()
})
test.afterAll(async () => {
  await server.stop()
})

const ENGLISH = [
  'Unsubscribe',
  'Stop sending mail',
  'No more mail',
  'Unsubscribed',
  'Link not valid',
  'This unsubscribe link',
]

test.describe('a browser in French', () => {
  test.use({ locale: 'fr-CA' })

  test('asks, then confirms, in French, and keeps the language through the button', async ({ page }, info) => {
    await page.goto(server.url(`lectrice-${info.project.name}@exemple.test`))
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Se désabonner')
    await expect(
      page.getByText(`Ne plus envoyer de courriels à lectrice-${info.project.name}@exemple.test?`),
    ).toBeVisible()
    expect(await englishLeft(page, 'body', ENGLISH)).toEqual([])
    await fitsWidth(page, info, 'unsubscribe', 'body')
    const button = page.getByRole('button', { name: 'Se désabonner' })
    const box = await button.boundingBox()
    console.log(`WIDTH ${info.project.name} unsubscribe button: ${Math.round(box?.width ?? 0)}px`)
    expect(box?.height, 'a tap target').toBeGreaterThanOrEqual(44)
    await button.click()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Désabonnement effectué')
    await expect(
      page.getByText(`Plus aucun courriel ne sera envoyé à lectrice-${info.project.name}@exemple.test.`),
    ).toBeVisible()
    expect(await englishLeft(page, 'body', ENGLISH)).toEqual([])
  })

  test('says a link that is not valid in French', async ({ page }) => {
    const res = await page.goto(server.url('x@exemple.test').replace(/unsubscribe\/.*/, 'unsubscribe/nope'))
    expect(res?.status()).toBe(404)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Lien non valide')
    await expect(page.getByText('Ce lien de désabonnement n’est pas valide.')).toBeVisible()
  })
})

test('every text of the page is wrapped in the pseudo-language', async ({ page }, info) => {
  await page.goto(`${server.url(`pseudo-${info.project.name}@exemple.test`)}?lang=en-XA`)
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA')
  expect(await unwrapped(page, 'body', 'strong'), 'the question').toEqual([])
  await page.getByRole('button').click()
  await expect(page.locator('h1')).toHaveText(/^\[/)
  expect(await unwrapped(page, 'body', 'strong'), 'the answer').toEqual([])
})
