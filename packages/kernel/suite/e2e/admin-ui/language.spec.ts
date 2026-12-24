import { expect, type Locator, type Page, test } from '@playwright/test'
import { AuthClient } from '../../src/admin-ui/auth.ts'
import { cookieFetch } from '../../test/admin-ui/support/http.ts'
import { totpNow } from '../../test/admin-ui/support/totp.ts'
import { newUser, OPERATOR, url, watchErrors, withFrozenClock } from './support.ts'

const NB = '\u00a0'

/** English the screens showed before they were translated: none may be left on a French screen. */
const ENGLISH = [
  'Sign in',
  'Sign out',
  'Username',
  'Password',
  'Keep me',
  'passkey',
  'Loading',
  'Skip to',
  'Back to',
  'Sections',
  'Overview',
  'Operations',
  'Theme',
  'Not available',
  'Authentication code',
  'Verify',
  'Confirm',
  'Cancel',
  'Wrong ',
  'Check your',
]

const isLetter = (c: string | undefined): boolean => c !== undefined && c.toLowerCase() !== c.toUpperCase()

/** `word` stands in `text` with no letter beside it (`Confirm` is not found in `Confirmer`). */
function hasWord(text: string, word: string): boolean {
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1))
    if (!isLetter(text[at - 1]) && !isLetter(text[at + word.length])) return true
  return false
}

async function expectNoEnglish(scope: Locator): Promise<void> {
  const text = (await scope.allTextContents()).join('\n')
  for (const word of ENGLISH) expect(hasWord(text, word), `"${word}" is left on a French screen`).toBe(false)
}

async function signInFrench(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/admin/?lang=fr-CA')
  await page.getByLabel(`Nom d’utilisateur ou courriel`).fill(username)
  await page.getByLabel('Mot de passe').fill(password)
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Se déconnecter', exact: true })).toBeVisible()
}

/** The text of the screen's own chrome; what the signed-in person's name and the brand say is not ours to translate. */
const chrome = (page: Page) => page.locator('a.skip, header.topbar, nav#nav')

/** Every visible text of `scope` and every text attribute, minus the brand and the person's name. */
async function visibleTexts(scope: Locator): Promise<string[]> {
  return scope.evaluateAll((roots) => {
    const keep = (el: Element | null): boolean => {
      if (!el || el.closest('script, style, .brand-name, .who-name, .avatar, .login-brand h1')) return false
      const style = getComputedStyle(el)
      return style.visibility !== 'hidden' && style.display !== 'none' && el.getClientRects().length > 0
    }
    const out: string[] = []
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const text = (n.textContent ?? '').trim()
        if (text && keep(n.parentElement)) out.push(text)
      }
      for (const el of [root, ...root.querySelectorAll('[aria-label], [title], [placeholder]')]) {
        if (el.closest('.who')) continue
        for (const attr of ['aria-label', 'title', 'placeholder']) {
          const value = el.getAttribute(attr)
          if (value && keep(el)) out.push(value)
        }
      }
    }
    return out
  })
}

const PSEUDO = /^\[.+\]$/

test.describe('French', () => {
  test('the sign-in screen is French from the first paint, with the errors of the server in French', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    await page.addInitScript(() => {
      const seen = new Set<string>()
      Object.assign(window, { __seen: seen })
      const note = () => {
        const text = document.body?.textContent ?? ''
        for (const word of ['Sign in', 'Username', 'Loading', 'Connexion', 'Nom d’utilisateur']) {
          if (text.includes(word)) seen.add(word)
        }
      }
      new MutationObserver(note).observe(document, { childList: true, subtree: true, characterData: true })
    })
    // a slow catalog: an app that rendered before it arrived would show English meanwhile
    await page.route('**/assets/*.fr-CA-*.js', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 500))
      await route.continue()
    })
    await page.goto('/admin/?lang=fr-CA')
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
    await expect(page.getByLabel('Nom d’utilisateur ou courriel')).toBeFocused()
    await expect(page.getByRole('button', { name: 'Se connecter', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Se connecter avec une clé d’accès' })).toBeVisible()
    await expect(page.getByLabel('Garder ma session ouverte sur cet appareil')).toBeChecked()
    await expect(page.getByText('Connectez-vous pour gérer votre serveur de courriel.')).toBeVisible()
    await expectNoEnglish(page.locator('main.login'))
    const seen = await page.evaluate(() => [...((window as unknown as { __seen: Set<string> }).__seen ?? [])])
    expect(seen).toContain('Nom d’utilisateur')
    expect(seen).not.toContain('Username')
    expect(seen).not.toContain('Sign in')
    expect(seen).not.toContain('Loading')

    await page.getByLabel('Nom d’utilisateur ou courriel').fill(OPERATOR.username)
    await page.getByLabel('Mot de passe').fill('not-the-password')
    await page.getByRole('button', { name: 'Se connecter', exact: true }).click()
    const alert = page.getByRole('alert')
    await expect(alert).toContainText('Nom d’utilisateur, mot de passe ou code incorrect.')
    await expect(alert).toContainText('Vérifiez votre mot de passe.')
    await expectNoEnglish(page.locator('main.login'))
    expect(errors).toEqual([])
  })

  test('the browser’s language and the device’s choice pick French with no ?lang=', async ({ browser, page }) => {
    const device = await browser.newContext({ locale: 'fr-CA', baseURL: test.info().project.use.baseURL ?? undefined })
    try {
      const french = await device.newPage()
      await french.goto('/admin/')
      await expect(french.locator('html')).toHaveAttribute('lang', 'fr-CA')
      await expect(french.getByRole('button', { name: 'Se connecter', exact: true })).toBeVisible()
    } finally {
      await device.close()
    }
    await page.addInitScript(() => localStorage.setItem('haraka.language', 'fr-CA'))
    await page.goto('/admin/')
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
    await expect(page.getByLabel('Mot de passe')).toBeVisible()
  })

  test('the shell: navigation, top bar and the page nobody may open, all in French', async ({ page }) => {
    const errors = watchErrors(page)
    const user = await newUser('fr-shell')
    await signInFrench(page, OPERATOR.username, OPERATOR.password)
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
    const nav = page.getByRole('navigation', { name: 'Sections' })
    for (const label of [
      'Tableau de bord',
      'Domaines',
      'Comptes',
      'Groupes et listes',
      'Alias',
      'Locataires',
      'File d’attente',
      'File d’envoi en masse',
      'IP de sortie',
      'Régulation',
      'Bannissements',
      'Certificats',
      'Conservation',
      'Exclusions',
      'Mon compte',
    ])
      await expect(nav.getByRole('link', { name: label })).toBeVisible()
    for (const group of ['Aperçu', 'Annuaire', 'Exploitation', 'Compte'])
      await expect(nav.getByText(group, { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: `Thème${NB}: automatique (passer au thème clair)` })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Retour à la messagerie Web' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Passer au contenu' })).toBeAttached()
    await expect(page.getByRole('button', { name: 'Se déconnecter', exact: true })).toBeVisible()
    await expectNoEnglish(chrome(page))

    await page.getByRole('button', { name: 'Se déconnecter', exact: true }).click()
    await signInFrench(page, user.name, user.password)
    await page.goto('/admin/?lang=fr-CA#/queue')
    await expect(page.locator('#page-title')).toHaveText('Non disponible')
    await expect(page.getByText('Votre compte n’a pas accès à cette section.')).toBeVisible()
    await expectNoEnglish(page.locator('main#main'))
    expect(errors).toEqual([])
  })

  test('every card is named by a heading of its own, whatever its title says', async ({ page }) => {
    await signInFrench(page, OPERATOR.username, OPERATOR.password)
    for (const view of ['dashboard', 'domains', 'accounts', 'me']) {
      await page.goto(`/admin/?lang=fr-CA#/${view}`)
      await expect(page.locator('#page-title')).toBeVisible()
      await expect(page.locator('section.card').first()).toBeVisible()
      const cards = await page.locator('section.card[aria-labelledby]').evaluateAll((els) =>
        els.map((el) => {
          const id = el.getAttribute('aria-labelledby') ?? ''
          const named = document.querySelectorAll(`[id="${id}"]`)
          return { id, named: named.length, inside: named[0]?.parentElement === el }
        }),
      )
      expect(cards.length).toBeGreaterThan(0)
      expect(cards.filter((c) => c.named !== 1 || !c.inside)).toEqual([])
      expect(new Set(cards.map((c) => c.id)).size).toBe(cards.length)
    }
  })

  test('a language chosen on a server that cannot keep it stays across a reload and a new sign-in', async ({
    page,
  }) => {
    const user = await newUser('fr-device')
    await page.goto('/admin/')
    await page.getByLabel('Username or email').fill(user.name)
    await page.getByLabel('Password').fill(user.password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible()
    await page.goto('/admin/#/me')
    await page.locator('select[name=language]').selectOption('fr-CA')
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
    await expect(page.getByRole('button', { name: 'Se déconnecter', exact: true })).toBeVisible()
    await expect(page.locator('select[name=language]')).toHaveValue('fr-CA')
    await page.getByRole('button', { name: 'Se déconnecter', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Se connecter', exact: true })).toBeVisible()
    await page.getByLabel('Nom d’utilisateur ou courriel').fill(user.name)
    await page.getByLabel('Mot de passe').fill(user.password)
    await page.getByRole('button', { name: 'Se connecter', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Se déconnecter', exact: true })).toBeVisible()
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
  })

  test('the two-step step, its errors and Back', async ({ page }) => {
    const user = await newUser('fr-totp')
    const auth = new AuthClient(`${url()}/auth`, cookieFetch(url()))
    await auth.login({ username: user.name, password: user.password })
    const { secret } = await auth.totpSetup()
    await withFrozenClock(async (at) => {
      await auth.totpConfirm(totpNow(secret, -1, at))
      await page.goto('/admin/?lang=fr-CA')
      await page.getByLabel('Nom d’utilisateur ou courriel').fill(user.name)
      await page.getByLabel('Mot de passe').fill(user.password)
      await page.getByRole('button', { name: 'Se connecter', exact: true }).click()
      const code = page.getByLabel('Code d’authentification')
      await expect(code).toBeFocused()
      await expect(page.getByText('Vérification en deux étapes')).toBeVisible()
      await expect(page.getByText('Ce compte utilise la connexion en deux étapes.')).toBeVisible()
      await code.fill('12')
      await page.getByRole('button', { name: 'Vérifier' }).click()
      await expect(page.getByRole('alert')).toContainText('Saisissez les six chiffres')
      await code.fill('000000')
      await page.getByRole('button', { name: 'Vérifier' }).click()
      await expect(page.getByRole('alert')).toContainText('incorrect')
      await expectNoEnglish(page.locator('main.login'))
      await page.getByRole('button', { name: 'Retour' }).click()
      await expect(page.getByLabel('Mot de passe')).toBeVisible()
    })
  })

  test('the password confirmation after five minutes', async ({ page }) => {
    const user = await newUser('fr-reauth')
    await signInFrench(page, user.name, user.password)
    await page.goto('/admin/?lang=fr-CA#/me')
    await withFrozenClock(
      async () => {
        await page.getByRole('button', { name: 'Configurer la connexion en deux étapes' }).click()
        const dialog = page.getByRole('dialog', { name: 'Confirmez votre mot de passe' })
        await expect(dialog).toBeVisible()
        await expect(dialog.getByText('Ce changement exige une connexion datant de moins de 5 minutes.')).toBeVisible()
        await expectNoEnglish(dialog)
        await dialog.getByLabel('Mot de passe').fill('wrong-password')
        await dialog.getByRole('button', { name: 'Confirmer' }).click()
        await expect(dialog.getByRole('alert')).toContainText('incorrect')
        await dialog.getByRole('button', { name: 'Annuler' }).click()
        await expect(dialog).toBeHidden()
      },
      Date.now() + 6 * 60_000,
    )
  })
})

test.describe('the pseudo-language', () => {
  test('every visible text of the sign-in screen is a catalog message', async ({ page }) => {
    await page.goto('/admin/?lang=en-XA')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA')
    await expect(page.locator('main.login button[type=submit]')).toHaveText(PSEUDO)
    const texts = await visibleTexts(page.locator('main.login'))
    expect(texts.length).toBeGreaterThan(5)
    expect(texts.filter((t) => !PSEUDO.test(t))).toEqual([])
  })

  test('every visible text of the shell is a catalog message', async ({ page }) => {
    await page.goto('/admin/?lang=en-XA')
    await page.locator('input[name=username]').fill(OPERATOR.username)
    await page.locator('input[name=password]').fill(OPERATOR.password)
    await page.locator('main.login button[type=submit]').click()
    await expect(page.locator('header.topbar')).toBeVisible()
    const texts = await visibleTexts(chrome(page))
    expect(texts.length).toBeGreaterThan(15)
    expect(texts.filter((t) => !PSEUDO.test(t))).toEqual([])
  })
})

for (const phone of [
  { name: 'iPhone', viewport: { width: 390, height: 844 } },
  { name: 'Android', viewport: { width: 412, height: 915 } },
]) {
  test.describe(`French on ${phone.name} (${phone.viewport.width} px)`, () => {
    test.use({ viewport: phone.viewport, hasTouch: true, isMobile: true })

    /** The widest thing on the page, and the buttons whose text does not fit. */
    const measure = (page: Page) =>
      page.evaluate(() => {
        const clipped = [...document.querySelectorAll<HTMLElement>('button, a.button, a.skip')]
          .filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden')
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => `${el.textContent?.trim()} (${el.scrollWidth} > ${el.clientWidth})`)
        return {
          page: document.documentElement.scrollWidth,
          window: document.documentElement.clientWidth,
          clipped,
        }
      })

    test('the sign-in screen and the shell fit: no sideways scroll, no clipped button', async ({ page }) => {
      await page.goto('/admin/?lang=fr-CA')
      await expect(page.getByRole('button', { name: 'Se connecter avec une clé d’accès' })).toBeVisible()
      const login = await measure(page)
      expect(login.clipped).toEqual([])
      expect(login.page).toBeLessThanOrEqual(login.window)
      await page.getByLabel('Nom d’utilisateur ou courriel').fill(OPERATOR.username)
      await page.getByLabel('Mot de passe').fill(OPERATOR.password)
      await page.getByRole('button', { name: 'Se connecter', exact: true }).click()
      await expect(page.getByRole('button', { name: 'Menu' })).toBeVisible()
      const closed = await measure(page)
      await page.getByRole('button', { name: 'Menu' }).click()
      await expect(page.getByRole('link', { name: 'Tableau de bord', exact: true })).toBeVisible()
      const open = await measure(page)
      test.info().annotations.push({
        type: 'widths',
        description: `login ${login.page}/${login.window}, shell ${closed.page}/${closed.window}, menu ${open.page}/${open.window}`,
      })
      for (const m of [closed, open]) {
        expect(m.clipped).toEqual([])
        expect(m.page).toBeLessThanOrEqual(m.window)
      }
    })
  })
}
