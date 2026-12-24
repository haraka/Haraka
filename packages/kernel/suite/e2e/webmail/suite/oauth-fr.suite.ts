import { createHash, randomBytes } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import { englishLeft, fitsWidth } from './localized.ts'
import { unwrapped } from './public-pages.ts'
import { ALICE } from './global-setup.ts'

test.use({ serviceWorkers: 'block' })

const CALLBACK = 'http://127.0.0.1:33418/callback'
const ENGLISH_SIGN_IN = ['Sign in', 'Email address', 'Password', 'to authorize', 'Wrong username or password']
const ENGLISH_CONSENT = [
  'wants to use',
  'Signed in as',
  'After you allow it',
  'ticked below',
  'It returns to',
  'off unless you tick it',
  'How much history',
  'Last 7 days',
  'Last year',
  'Everything',
  'Not available to you',
  'You can disconnect it',
  'Deny',
  'Allow',
  'Read and search your mail',
  'Send mail as you',
]
/** The application and the person are data; so are the scope names beside each ticked line. */
const DATA = 'b, small'

/** An authorization request of a freshly registered client, in `lang`. */
async function authorizeUrl(request: Page['request'], lang: string): Promise<string> {
  const registered = await request.post('/oauth/register', {
    data: { client_name: 'Assistant de test', redirect_uris: [CALLBACK], application_type: 'native' },
  })
  const { client_id } = (await registered.json()) as { client_id: string }
  const base = process.env.WEBMAIL_SUITE_URL as string
  const params = new URLSearchParams({
    response_type: 'code',
    client_id,
    redirect_uri: CALLBACK,
    code_challenge: createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url'),
    code_challenge_method: 'S256',
    resource: `${base}/mcp`,
    scope: 'mail:read mail:send admin',
    lang,
  })
  return `/oauth/authorize?${params}`
}

/**
 * WebKit keeps no Secure cookie from plain http; the session cookie is carried by hand there. A redirect cannot be passed
 * on from the route, so the places it names are collected instead.
 */
async function carryCookie(page: Page, browserName: string): Promise<string[]> {
  const redirects: string[] = []
  if (browserName !== 'webkit') return redirects
  const origin = new URL(process.env.WEBMAIL_SUITE_URL as string).origin
  let session = ''
  await page.route('**/*', async (route) => {
    if (new URL(route.request().url()).origin !== origin) return route.fallback()
    const headers = { ...route.request().headers(), cookie: session }
    const response = await route.fetch({ headers, maxRedirects: 0 })
    session ||= response.headers()['set-cookie']?.split(';')[0] ?? ''
    if (response.status() !== 303) return route.fulfill({ response })
    redirects.push(response.headers().location ?? '')
    return route.fulfill({ status: 200, body: 'redirected' })
  })
  return redirects
}

test('OAuth sign-in and consent in French: sign in, read the consent, refuse', async ({
  page,
  request,
  browserName,
}, info) => {
  const redirects = await carryCookie(page, browserName)
  await page.goto(await authorizeUrl(request, 'fr-CA'))
  await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/^Connexion à /)
  await expect(page.locator('main p').first()).toHaveText('pour autoriser Assistant de test.')
  expect(await englishLeft(page, 'main', ENGLISH_SIGN_IN)).toEqual([])
  await fitsWidth(page, info, 'sign-in', 'main')

  await page.getByLabel('Adresse courriel').fill('nobody@suite.test')
  await page.getByLabel('Mot de passe').fill('not the password')
  await page.getByRole('button', { name: 'Se connecter' }).click()
  await expect(page.getByRole('alert')).toHaveText(
    'Nom d’utilisateur ou mot de passe incorrect. Vérifiez votre mot de passe. Après de nombreuses tentatives échouées, la connexion est suspendue pendant quelques minutes.',
  )
  expect(await englishLeft(page, 'main', ENGLISH_SIGN_IN)).toEqual([])
  await fitsWidth(page, info, 'sign-in with the hint', 'main')

  await page.getByLabel('Adresse courriel').fill(ALICE.username)
  await page.getByLabel('Mot de passe').fill(ALICE.password)
  await page.getByRole('button', { name: 'Se connecter' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/^Assistant de test souhaite utiliser /)
  await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
  await expect(page.getByText(`Connexion avec le compte ${ALICE.username}.`)).toBeVisible()
  await expect(page.getByText('Lire et rechercher vos courriels')).toBeVisible()
  await expect(page.getByText('Envoyer des courriels en votre nom')).toBeVisible()
  await expect(page.getByText('— accordé seulement si vous cochez la case').first()).toBeVisible()
  await expect(page.getByText('Accès qui ne vous sont pas offerts\u00a0: admin')).toBeVisible()
  await expect(page.getByLabel('Quelle période de l’historique peut-elle voir?')).toHaveValue('90')
  await expect(page.getByLabel('Quelle période de l’historique peut-elle voir?').locator('option')).toHaveText([
    '7 derniers jours',
    '30 derniers jours',
    '90 derniers jours',
    'Dernière année',
    'Tout',
  ])
  expect(await englishLeft(page, 'main', ENGLISH_CONSENT)).toEqual([])
  await fitsWidth(page, info, 'consent', 'main')
  const buttons = await page
    .locator('main button')
    .evaluateAll((all) => all.map((b) => `${b.textContent}: ${Math.round(b.getBoundingClientRect().width)}px`))
  info.annotations.push({ type: 'width', description: `consent buttons: ${buttons.join(', ')}` })
  console.log(`WIDTH ${info.project.name} consent buttons: ${buttons.join(', ')}`)

  const arrived = page
    .waitForRequest((r) => r.url().startsWith(CALLBACK), { timeout: browserName === 'webkit' ? 1 : undefined })
    .catch(() => null)
  await page.getByRole('button', { name: 'Refuser' }).click()
  if (browserName === 'webkit') await expect.poll(() => redirects[0]).toContain(`${CALLBACK}?error=access_denied`)
  else expect((await arrived)?.url()).toContain(`${CALLBACK}?error=access_denied`)
})

test('OAuth pages in the pseudo-language: every text is wrapped', async ({ page, request, browserName }) => {
  await carryCookie(page, browserName)
  await page.goto(await authorizeUrl(request, 'en-XA'))
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA')
  expect(await unwrapped(page, 'main', DATA), 'sign-in').toEqual([])
  await page.getByLabel(/^\[/).first().fill(ALICE.username)
  await page.locator('input[type=password]').fill(ALICE.password)
  await page.locator('button.allow').click()
  await expect(page.locator('select[name=history]')).toBeAttached()
  expect(await unwrapped(page, 'main', DATA), 'consent').toEqual([])
})

test('OAuth error page in French', async ({ page, request }) => {
  const url = (await authorizeUrl(request, 'fr-CA')).replace('response_type=code', 'response_type=token')
  const res = await page.goto(url)
  expect(res?.status()).toBe(400)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Impossible d’autoriser cette application')
  await expect(page.locator('.err')).toHaveText(
    'Le paramètre response_type doit valoir code (unsupported_response_type)',
  )
  expect(await englishLeft(page, 'main', ['Cannot authorize', 'must be code'])).toEqual([])
})
