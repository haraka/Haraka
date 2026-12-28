import { type Browser, expect, type Page, test } from '@playwright/test'
import { answerConfirm } from '../dialog.ts'
import { suiteLogin } from '../phone.ts'
import { ALICE } from './global-setup.ts'

// computed path: this Playwright program does not type-check the server packages
const oauthApp = '../../../test/webmail/support/oauth-app.ts'
const connectApp = async (name: string, scopes: string[]): Promise<void> => {
  const mod = (await import(oauthApp)) as {
    connectApp: (base: string, user: typeof ALICE, name: string, scopes: string[]) => Promise<void>
  }
  await mod.connectApp(process.env.WEBMAIL_SUITE_URL as string, ALICE, name, scopes)
}

// WebKit signs in by hand (suiteLogin): a service worker would hide the requests from page.route
test.use({ serviceWorkers: 'block' })

const BOB = { username: 'bob@suite.test', password: 'bob-dev-password' }
const NB = '\u00a0'

/** English words the settings screens showed before localization; none may remain in French. */
const ENGLISH =
  /\b(?:Save|Saved|Saving|Loading|Identities|Vacation|Appearance|Remote images|Connected apps|Sign out|Delegation|Keyboard|Back to mail|Until|Always|Match the system|Turn on|This server|Disconnect|Access|Cancel|Remove|Done|Manage|Who|Sending|Actions|Delegate|Everyone|Only you|People)\b/

/** `?lang=` outranks the account and the device, and is never remembered. */
const FR = '?lang=fr-CA'

/** The sign-in page is translated too, and suiteLogin reads its English labels: sign in first, then open the screen. */
async function signIn(page: Page, browserName: string, hash: string, who = ALICE): Promise<void> {
  await suiteLogin(page, browserName, who, '')
  await page.goto(`/webmail/${hash}`)
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

const body = (page: Page) => page.locator('.settings')

/** What a screen shows that is not pseudo-localized: every text node and text attribute must read `[…]`. */
async function notPseudo(page: Page, root: string, data: readonly RegExp[]): Promise<string[]> {
  const seen = await page.evaluate((selector) => {
    const out: string[] = []
    for (const scope of document.querySelectorAll(selector)) {
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent?.trim() ?? ''
        if (text !== '' && node.parentElement?.checkVisibility()) out.push(text)
      }
      for (const el of scope.querySelectorAll('[aria-label], [placeholder], [title]'))
        for (const name of ['aria-label', 'placeholder', 'title']) {
          const value = el.getAttribute(name)
          if (value) out.push(value)
        }
    }
    return out
  }, root)
  return [...new Set(seen)].filter((text) => !/^\[.*\]$/s.test(text) && !data.some((d) => d.test(text)))
}

const TABS = ['identities', 'vacation', 'appearance', 'images', 'notifications', 'apps', 'sessions', 'delegation']

test.describe('Settings in French', () => {
  test('the tabs, the forms and the sign-out page read French and nothing else', async ({ page, browserName }) => {
    await signIn(page, browserName, `${FR}#/settings/identities`)
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
    const tabs = page.locator('.settings-tabs')
    for (const name of [
      'Identités et signatures',
      'Réponse d’absence',
      'Apparence',
      'Images distantes',
      'Applications connectées',
      'Se déconnecter partout',
      'Délégation',
      'Raccourcis clavier',
    ])
      await expect(tabs.getByRole('button', { name, exact: true })).toBeVisible()
    await expect(tabs.getByRole('button', { name: '← Retour à Courriel' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Paramètres' })).toBeVisible()

    const form = page.getByRole('form', { name: `Identité ${ALICE.username}` })
    await expect(form.getByLabel('Nom')).toBeVisible()
    await expect(form.getByLabel('Répondre à')).toHaveAttribute('placeholder', 'facultatif')
    await form.getByRole('button', { name: 'Enregistrer' }).click()
    await expect(form.getByText('Enregistré', { exact: true })).toBeVisible()

    await page.goto(`/webmail/${FR}#/settings/vacation`)
    const vacation = page.getByRole('form', { name: 'Réponse d’absence' })
    await expect(vacation.getByLabel('Envoyer une réponse automatique')).toBeVisible()
    await expect(vacation.getByLabel('Jusqu’au')).toBeVisible()
    await expect(vacation.getByLabel('Objet')).toHaveAttribute('placeholder', 'Absence du bureau')

    await page.goto(`/webmail/${FR}#/settings/appearance`)
    await expect(page.getByRole('radio', { name: 'Suivre le système' })).toBeChecked()
    await expect(page.getByLabel('Langue')).toBeVisible()

    await page.goto(`/webmail/${FR}#/settings/images`)
    await expect(page.getByRole('heading', { name: 'Charger les images distantes' })).toBeVisible()
    await expect(page.getByRole('radio', { name: 'Des personnes que je connais' })).toBeVisible()
    await expect(page.getByText('Aucune', { exact: true })).toBeVisible()

    await page.goto(`/webmail/${FR}#/settings/sessions`)
    await expect(page.getByRole('heading', { name: 'Se déconnecter partout' })).toBeVisible()
    await page.locator('.settings-body').getByRole('button', { name: 'Se déconnecter partout' }).click()
    const sure = page.getByRole('dialog', { name: 'Se déconnecter partout?' })
    await expect(sure).toContainText('Vous devrez vous reconnecter sur chaque appareil.')
    await sure.getByRole('button', { name: 'Annuler', exact: true }).click()
    await expect(sure).toHaveCount(0)

    await page.goto(`/webmail/${FR}#/settings/notifications`)
    await expect(page.getByRole('heading', { name: 'Notifications' })).toBeVisible()

    for (const id of TABS) {
      await page.goto(`/webmail/${FR}#/settings/${id}`)
      await expect(page.locator('.settings-body > *').first()).toBeVisible()
      const text = (await body(page).locator('.settings-body').textContent()) ?? ''
      expect(text, `${id}: English left in the screen`).not.toMatch(ENGLISH)
    }
  })

  test('the connected apps show the scopes, the history limit and the last use in French, and disconnect', async ({
    page,
    browserName,
  }) => {
    await connectApp('Assistante FR', ['mail:read', 'mail:send', 'calendar:read'])
    await signIn(page, browserName, `${FR}#/settings/apps`)
    await expect(page.getByRole('heading', { name: 'Applications connectées', level: 2 })).toBeVisible()
    const app = page.getByRole('listitem', { name: 'Assistante FR' })
    await expect(app.getByRole('list', { name: 'Accès' })).toHaveText(
      /Lire les courriels\s*Envoyer des courriels\s*Lire les calendriers/,
    )
    await expect(app).toContainText('Accès limité aux courriels des 90 derniers jours.')
    await expect(app).toContainText(`dernière utilisation${NB}: aujourd’hui`)
    expect(await app.textContent()).not.toMatch(ENGLISH)
    await app.getByRole('button', { name: 'Déconnecter' }).click()
    const sure = page.getByRole('dialog', { name: 'Déconnecter Assistante FR?' })
    await expect(sure).toContainText('Cette application perdra immédiatement l’accès à votre compte.')
    await answerConfirm(page, 'Déconnecter')
    await expect(page.getByRole('status')).toContainText(`Application déconnectée${NB}: Assistante FR`)
    await expect(app).toHaveCount(0)
  })

  test('the phone layout keeps every screen inside the width and every button whole', async ({
    page,
    browserName,
  }, info) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await signIn(page, browserName, `${FR}#/settings/identities`)
    const widths: string[] = []
    for (const id of [...TABS, 'masked']) {
      await page.goto(`/webmail/${FR}#/settings/${id}`)
      await expect(page.locator('.settings-body > *').first()).toBeVisible()
      const m = await page.evaluate(() => ({
        page: document.documentElement.scrollWidth,
        window: innerWidth,
        clipped: [...document.querySelectorAll('.settings button, .settings label, .settings h2, .settings th')]
          .filter((el) => el.checkVisibility() && el.scrollWidth > el.clientWidth + 1)
          .map(
            (el) => `${el.tagName} ${(el.textContent ?? '').trim().slice(0, 40)} ${el.scrollWidth}>${el.clientWidth}`,
          ),
        primary: [...document.querySelectorAll('.settings-body button.primary, .settings-body button.danger')]
          .filter((el) => el.checkVisibility())
          .map((el) => {
            const box = el.getBoundingClientRect()
            return { text: (el.textContent ?? '').trim(), left: box.left, right: box.right }
          }),
      }))
      widths.push(
        `${id}: page ${m.page} of ${m.window}${m.primary.map((b) => `, ${b.text} ${Math.round(b.right - b.left)}`).join('')}`,
      )
      expect(m.page, `${id}: wider than the screen`).toBeLessThanOrEqual(m.window)
      expect(m.clipped, `${id}: text cut off`).toEqual([])
      for (const b of m.primary) {
        expect(b.left, `${id}: ${b.text} starts off screen`).toBeGreaterThanOrEqual(0)
        expect(b.right, `${id}: ${b.text} ends off screen`).toBeLessThanOrEqual(m.window)
      }
    }
    info.annotations.push({ type: 'widths', description: widths.join('; ') })
  })
})

test.describe('Settings in the pseudo-language', () => {
  test('every visible text of the tabs, forms and connected apps is pseudo-localized', async ({
    page,
    browserName,
  }) => {
    await connectApp('Assistant XA', ['mail:read'])
    await signIn(page, browserName, '?lang=en-XA#/settings/identities')
    await page.goto('/webmail/?lang=en-XA#/settings/identities')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA')
    // the glyphs on the rich-text toolbar's buttons are symbols; their names are in the catalog
    const data = [/@suite\.test$/, /^Assistant (XA|Desktop)$/, /^mail:read$/, /^(?:[BIU•❝⌫]|1\.|🔗)$/]
    for (const id of TABS) {
      await page.goto(`/webmail/?lang=en-XA#/settings/${id}`)
      await expect(page.locator('.settings-body > *').first()).toBeVisible()
      await page.waitForTimeout(400)
      expect(await notPseudo(page, '.settings', data), `${id}: text that bypasses the catalog`).toEqual([])
    }
    await page.goto('/webmail/?lang=en-XA#/settings/apps')
    await page.getByRole('listitem', { name: 'Assistant XA' }).getByRole('button').click()
    await expect(page.getByRole('dialog')).toBeVisible()
    expect(await notPseudo(page, '[role=dialog]', [/Assistant XA/]), 'the confirm dialog').toEqual([])
    await page.getByRole('dialog').getByRole('button').last().click()
    await expect(page.getByRole('listitem', { name: 'Assistant XA' })).toHaveCount(0)
  })
})

const folderName = 'Notes équipe'

const basic = `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}`

async function jmap(calls: unknown[]): Promise<{ methodResponses: [string, Record<string, unknown>, string][] }> {
  const base = process.env.WEBMAIL_SUITE_URL as string
  const session = (await (await fetch(`${base}/.well-known/jmap`, { headers: { authorization: basic } })).json()) as {
    primaryAccounts: Record<string, string>
  }
  const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail']
  const res = await fetch(`${base}/jmap/api`, {
    method: 'POST',
    headers: { authorization: basic, 'content-type': 'application/json' },
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
      methodCalls: calls.map((c) => [
        (c as [string, object, string])[0],
        { accountId, ...(c as [string, object])[1] },
        'c',
      ]),
    }),
  })
  return res.json()
}

const ensureFolder = async (): Promise<void> => {
  await jmap([['Mailbox/set', { create: { m: { name: folderName } } }]])
}

test.afterAll(async () => {
  const [, list] = (await jmap([['Mailbox/get', { ids: null, properties: ['name'] }]])).methodResponses[0] ?? []
  const id = (list?.list as { id: string; name: string }[] | undefined)?.find((m) => m.name === folderName)?.id
  if (id) await jmap([['Mailbox/set', { destroy: [id] }]])
})

const as = async (browser: Browser, baseURL: string | undefined): Promise<Page> =>
  (await browser.newContext({ baseURL })).newPage()

test.describe('Sharing and delegation in French', () => {
  test('alice shares a folder, gives bob a delegation, and bob reads the notice in French', async ({
    page,
    browser,
    browserName,
  }, info) => {
    test.skip(info.project.name !== 'chromium', 'the phone layouts have their own share spec')
    await ensureFolder()

    await signIn(page, browserName, FR)
    const folder = page.locator(`.folder[data-mailbox="${folderName}"]`)
    await folder.hover()
    await folder.getByRole('button', { name: `Partager «${NB}${folderName}${NB}»` }).click()
    const dialog = page.getByRole('dialog', { name: `Partager le dossier «${NB}${folderName}${NB}»` })
    await expect(dialog.getByText('Vous seulement.')).toBeVisible()
    await expect(dialog.getByRole('heading', { name: 'Personnes ayant accès' })).toBeVisible()
    await expect(dialog.getByRole('heading', { name: 'Ajouter des personnes ou des groupes' })).toBeVisible()
    await expect(dialog.getByLabel('Rechercher des personnes ou des groupes')).toHaveAttribute(
      'placeholder',
      'Nom ou adresse',
    )
    await dialog.getByLabel('Niveau d’accès').selectOption({ label: 'Peut consulter' })
    await dialog.getByLabel('Rechercher des personnes ou des groupes').fill('bob')
    await dialog.getByRole('button', { name: BOB.username }).click()
    await expect(dialog.getByLabel(`Accès pour ${BOB.username}`)).toHaveValue('read')
    expect(await dialog.textContent()).not.toMatch(ENGLISH)

    const bob = await as(browser, info.project.use.baseURL)
    await signIn(bob, browserName, FR, BOB)
    await bob.getByRole('button', { name: /Notifications de partage\s+: [1-9]/ }).click()
    const notes = bob.getByRole('dialog', { name: 'Partagé avec vous' })
    const mine = notes.locator('li').filter({ hasText: folderName })
    await expect(mine).toContainText(`a partagé le dossier «${NB}${folderName}${NB}» avec vous (Peut consulter)`)
    await expect(mine.getByRole('button', { name: 'Afficher' })).toBeVisible()
    await mine.getByRole('button', { name: 'Ignorer' }).click()
    await expect(mine).toHaveCount(0)
    await notes.getByRole('button', { name: 'Fermer' }).click()

    await dialog.getByRole('button', { name: `Retirer ${BOB.username}` }).click()
    await expect(dialog.getByText('Vous seulement.')).toBeVisible()
    await dialog.getByRole('button', { name: 'Terminer' }).click()

    await page.goto(`/webmail/${FR}#/settings/delegation`)
    await expect(page.getByRole('heading', { name: 'Délégation' })).toBeVisible()
    await expect(page.getByText('Personne n’a accès à votre compte.')).toBeVisible()
    await page.getByRole('button', { name: 'Ajouter une personne déléguée' }).click()
    const add = page.getByRole('dialog', { name: 'Ajouter une personne déléguée' })
    await add.getByLabel('Rechercher une personne').fill('bob')
    await add.getByRole('button', { name: BOB.username }).click()
    const dlg = page.getByRole('dialog', { name: `Personne déléguée${NB}: ${BOB.username}` })
    await dlg.getByLabel('Courriel').selectOption({ label: 'Peut consulter' })
    await dlg.getByLabel('Calendriers').selectOption({ label: 'Peut modifier' })
    await dlg.getByLabel('Envoi').selectOption({ label: 'Peut envoyer de ma part' })
    await dlg.getByRole('button', { name: 'Enregistrer' }).click()
    const row = page
      .getByRole('table', { name: 'Personnes déléguées' })
      .getByRole('row')
      .filter({ hasText: BOB.username })
    await expect(row).toContainText('Peut consulter')
    await expect(row).toContainText('Peut modifier')
    await expect(row).toContainText('Peut envoyer de ma part')
    await expect(page.getByText(`Accès enregistré pour ${BOB.username}`)).toBeVisible()
    expect(await page.locator('.delegation').textContent()).not.toMatch(ENGLISH)
    await row.getByRole('button', { name: `Modifier ${BOB.username}` }).click()
    await page
      .getByRole('dialog', { name: `Personne déléguée${NB}: ${BOB.username}` })
      .getByRole('button', { name: 'Retirer l’accès' })
      .click()
    await expect(page.getByText('Personne n’a accès à votre compte.')).toBeVisible()
    await bob.context().close()
  })

  test('the share dialog and the delegation tab are pseudo-localized', async ({ page, browserName }, info) => {
    test.skip(info.project.name !== 'chromium', 'the phone layouts have their own share spec')
    await ensureFolder()
    await signIn(page, browserName, '?lang=en-XA#/')
    const folder = page.locator(`.folder[data-mailbox="${folderName}"]`)
    await folder.hover()
    await folder.getByRole('button', { name: /^\[Šĥáŕé/ }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    expect(await notPseudo(page, '[role=dialog]', [new RegExp(folderName)])).toEqual([])
    await dialog.getByRole('button', { name: /^\[/ }).last().click()
    await page.goto('/webmail/?lang=en-XA#/settings/delegation')
    await page.getByRole('button', { name: /^\[/ }).filter({ hasText: /Áðð/ }).click()
    expect(await notPseudo(page, '[role=dialog]', [])).toEqual([])
  })

  test('the delegation dialog fits a phone in French', async ({ page, browserName }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await signIn(page, browserName, `${FR}#/settings/delegation`)
    await page.getByRole('button', { name: 'Ajouter une personne déléguée' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    const m = await page.evaluate(() => ({
      page: document.documentElement.scrollWidth,
      window: innerWidth,
      buttons: [...document.querySelectorAll('[role=dialog] button')]
        .filter((el) => el.checkVisibility())
        .map((el) => ({ text: (el.textContent ?? '').trim(), whole: el.scrollWidth <= el.clientWidth + 1 })),
    }))
    expect(m.page).toBeLessThanOrEqual(m.window)
    expect(m.buttons.filter((b) => !b.whole)).toEqual([])
  })
})
