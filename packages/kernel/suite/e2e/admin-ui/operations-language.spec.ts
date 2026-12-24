import { expect, type Locator, type Page, test } from '@playwright/test'
import { sendMail } from '../../test/admin-ui/support/smtp.ts'
import { newUser, OPERATOR, unique, url, watchErrors } from './support.ts'

const NB = '\u00a0'

/** English the operations screens showed before they were translated: none may be left on a French screen. */
const ENGLISH = [
  'Dashboard',
  'Refresh',
  'Health',
  'Ready',
  'Traffic',
  'Storage',
  'Open the queue',
  'Messages in',
  'Open connections',
  'Checking',
  'Unavailable',
  'SMTP sessions',
  'checks passing',
  'Blob cleanup',
  'Trash sweep',
  'Oldest',
  'All metrics',
  'Queue',
  'Filter',
  'Sender',
  'Recipient',
  'Attempts',
  'Next attempt',
  'Last error',
  'Delete',
  'Retry',
  'Explain',
  'Decisions',
  'Group by',
  'Failing with',
  'Deferred',
  'Being delivered',
  'Quarantined',
  'Suspend',
  'Resume',
  'Move',
  'Bounce',
  'Egress',
  'Address',
  'Warm-up',
  'Today',
  'Pools',
  'Busy sites',
  'Restore',
  'Sending',
  'Override',
  'Applies to',
  'Limits',
  'Origin',
  'Ends',
  'Clear',
  'Add override',
  'Max connections',
  'Reason',
  'Bans',
  'Ban',
  'Unban',
  'Unlock',
  'Duration',
  'Username',
  'Active bans',
  'Loading',
  'Previous page',
  'Next page',
  'Any',
]

const isLetter = (c: string | undefined): boolean => c !== undefined && c.toLowerCase() !== c.toUpperCase()

/** `word` stands in `text` with no letter beside it (`Delete` is not found in `Deleted`... or in `Supprimer`). */
function hasWord(text: string, word: string): boolean {
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1))
    if (!isLetter(text[at - 1]) && !isLetter(text[at + word.length])) return true
  return false
}

async function signInFrench(page: Page): Promise<void> {
  await page.goto('/admin/?lang=fr-CA')
  await page.getByLabel('Nom d’utilisateur ou courriel').fill(OPERATOR.username)
  await page.getByLabel('Mot de passe').fill(OPERATOR.password)
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Se déconnecter', exact: true })).toBeVisible()
}

const open = async (page: Page, view: string, lang = 'fr-CA'): Promise<void> => {
  await page.goto(`/admin/?lang=${lang}#/${view}`)
}

/** What the person reads in `scope`: visible text nodes and text attributes, minus data the server or the operator wrote. */
async function visibleTexts(scope: Locator): Promise<string[]> {
  return scope.evaluateAll((roots) => {
    const DATA =
      '.mono, .break, .check-name, .check-detail, .label-pill, [data-kpi=dns], script, style, .brand-name, .who-name, .avatar'
    const keep = (el: Element | null): boolean => {
      if (!el || el.closest(DATA)) return false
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
      for (const el of root.querySelectorAll('[aria-label], [title], [placeholder]')) {
        for (const attr of ['aria-label', 'title', 'placeholder']) {
          const value = el.getAttribute(attr)
          if (value && keep(el)) out.push(value)
        }
      }
    }
    return out
  })
}

const main = (page: Page) => page.locator('main#main')

async function expectNoEnglish(page: Page): Promise<void> {
  const text = (await visibleTexts(main(page))).join('\n')
  for (const word of ENGLISH) expect(hasWord(text, word), `"${word}" is left on a French screen`).toBe(false)
}

/** Every letter of the text stands inside brackets: the pseudo-language wrapped each message, and what is left is data. */
const allBracketed = (text: string): boolean => {
  let depth = 0
  for (const c of text) {
    if (c === '[') depth++
    else if (c === ']') depth = Math.max(0, depth - 1)
    else if (depth === 0 && /\p{L}/u.test(c)) return false
  }
  return true
}

/** Every visible text of the screen is a catalog message. The DNS figure is the domains package's. */
async function expectPseudo(page: Page): Promise<void> {
  // example values of technical fields (a site id, two rates), kept as data in allowed.json
  const technical = new Set(['google', '100/m', '10/s'])
  const texts = await visibleTexts(main(page))
  expect(texts.length).toBeGreaterThan(8)
  expect(texts.filter((t) => !technical.has(t) && /\p{L}/u.test(t) && !allBracketed(t))).toEqual([])
}

async function enqueue(spec: { rcpts: string[]; tenant: string; campaign: string; pool?: string }): Promise<void> {
  const res = await fetch(`${url()}/__test/enqueue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(spec),
  })
  expect(res.ok).toBe(true)
}

/** A deferred item in the queue; its sender is the returned name. */
async function deferredItem(): Promise<string> {
  const sender = await newUser('frq')
  await sendMail({
    port: Number(process.env.ADMIN_E2E_SUBMISSION),
    from: sender.name,
    to: [`rcpt@${unique('d')}.defer.test`],
    auth: { username: sender.name, password: sender.password },
  })
  return sender.name
}

/** A campaign of two deferred items, one in the pool `bulk`. */
async function campaignOf(): Promise<string> {
  const campaign = unique('promo')
  const domain = `${unique('b')}.defer.test`
  await enqueue({ rcpts: [`a@${domain}`, `b@${domain}`], tenant: 'acme', campaign, pool: 'bulk' })
  await enqueue({ rcpts: [`c@${domain}`], tenant: 'acme', campaign })
  return campaign
}

test.describe('operations in French', () => {
  test('the dashboard', async ({ page }) => {
    const errors = watchErrors(page)
    await signInFrench(page)
    await open(page, 'dashboard')
    await expect(page.locator('#page-title')).toHaveText('Tableau de bord')
    const kpis = page.getByRole('region', { name: 'Résumé du serveur' })
    await expect(kpis.getByText('Santé', { exact: true })).toBeVisible()
    await expect(kpis.getByText('Messages reçus')).toBeVisible()
    await expect(kpis.getByText('Connexions ouvertes')).toBeVisible()
    await expect(kpis.getByText('En file d’attente', { exact: true })).toBeVisible()
    await expect(kpis.getByText(/^\d+ sessions? SMTP$/)).toBeVisible()
    await expect(kpis.getByText(/^\d+\/\d+ vérifications? réussies?$/)).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Trafic' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Stockage' })).toBeVisible()
    await expect(page.getByRole('list', { name: 'Tâches de stockage' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Ouvrir la file d’attente' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Actualiser' })).toBeVisible()
    await expect(page.getByText(/^\d+ séries?$/)).toBeVisible()
    await expectNoEnglish(page)
    expect(errors).toEqual([])
  })

  test('the queue: filter, retry, detail and explanation', async ({ page }) => {
    const errors = watchErrors(page)
    const sender = await deferredItem()
    await signInFrench(page)
    await open(page, 'queue')
    await expect(page.locator('#page-title')).toHaveText('File d’attente')
    const filter = page.getByRole('search', { name: 'Filtre de la file d’attente' })
    await filter.getByLabel('Adresse de l’expéditeur').fill(sender)
    await filter.getByLabel('État').selectOption('deferred')
    const table = page.getByRole('table', { name: 'Éléments de la file d’attente' })
    await expect(async () => {
      await filter.getByRole('button', { name: 'Filtrer' }).click()
      await expect(table.locator('tbody tr')).toHaveCount(1, { timeout: 1000 })
    }).toPass({ timeout: 20_000 })
    await expect(table.locator('tbody tr').getByText('différé', { exact: true })).toBeVisible()
    await expect(table.getByRole('columnheader', { name: 'Prochaine tentative' })).toBeVisible()
    await expectNoEnglish(page)

    await page.getByRole('button', { name: 'Réessayer les résultats' }).click()
    await expect(
      page.getByRole('status').filter({ hasText: 'Nouvelle tentative maintenant pour 1 élément' }),
    ).toBeVisible()

    await filter.getByLabel('Adresse de l’expéditeur').fill(`nobody-${unique('x')}@admin.test`)
    await filter.getByRole('button', { name: 'Filtrer' }).click()
    await expect(page.getByText('Aucun élément de la file d’attente ne correspond.')).toBeVisible()
    await page.getByRole('button', { name: 'Réessayer les résultats' }).click()
    await expect(
      page.getByRole('status').filter({ hasText: 'Nouvelle tentative maintenant pour 0 élément' }),
    ).toBeVisible()
    await expect(page.getByRole('status').filter({ hasText: '0 éléments' })).toHaveCount(0)

    await filter.getByLabel('Adresse de l’expéditeur').fill(sender)
    await filter.getByLabel('État').selectOption('')
    await filter.getByRole('button', { name: 'Filtrer' }).click()
    await table.getByRole('link', { name: sender }).click()
    await expect(page.locator('#page-title')).toHaveText('Élément de la file d’attente')
    await expect(page.getByRole('link', { name: '← File d’attente' })).toBeVisible()
    await expect(page.getByRole('table', { name: 'Destinataires' })).toBeVisible()
    await page.getByRole('link', { name: 'Expliquer' }).click()
    await expect(page.getByRole('table', { name: 'Décisions' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Masquer l’explication' })).toBeVisible()
    await expect(page.getByRole('button', { name: /^Réessayer .+ maintenant$/ })).toBeVisible()
    await expectNoEnglish(page)
    await page.getByRole('button', { name: 'Supprimer' }).click()
    await expect(page.getByText('Supprimer ce message sans envoyer de message de non-livraison?')).toBeVisible()
    await page.getByRole('button', { name: 'Confirmer' }).click()
    await expect(page.locator('#page-title')).toHaveText('File d’attente')
    expect(errors).toEqual([])
  })

  test('the bulk queue: sentences, plurals and notices', async ({ page }) => {
    const errors = watchErrors(page)
    const campaign = await campaignOf()
    await signInFrench(page)
    await open(page, 'bulk')
    await expect(page.locator('#page-title')).toHaveText('Envoi en masse')
    const filter = page.getByRole('search', { name: 'Filtre de l’envoi en masse' })
    await filter.getByLabel('Campagne', { exact: true }).fill(campaign)
    const table = page.getByRole('table', { name: 'Groupes de la file d’attente' })
    const row = table.locator(`[data-group="${campaign}"]`)
    await expect(async () => {
      await filter.getByRole('button', { name: 'Afficher' }).click()
      await expect(row.locator('td').nth(1)).toHaveText('2', { timeout: 1000 })
    }).toPass({ timeout: 20_000 })
    await expectNoEnglish(page)

    const confirm = page.getByRole('region', { name: 'Confirmer' })
    await row.getByRole('button', { name: 'Suspendre' }).click()
    await expect(confirm).toContainText(`Suspendre la campagne ${campaign} (2 en file d’attente)?`)
    await confirm.getByLabel('Pendant').selectOption({ label: 'Jusqu’à la reprise' })
    await confirm.getByRole('button', { name: 'Confirmer' }).click()
    await expect(
      page.getByRole('status').filter({ hasText: `Suspendre${NB}: 2 éléments de «${NB}${campaign}${NB}»` }),
    ).toBeVisible()
    await row.getByRole('button', { name: 'Reprendre' }).click()
    await confirm.getByRole('button', { name: 'Confirmer' }).click()

    await filter.getByLabel('En échec pour').selectOption('dns')
    await filter.getByRole('button', { name: 'Afficher' }).click()
    await row.getByRole('button', { name: 'Réessayer maintenant' }).click()
    await expect(confirm).toContainText(
      `Réessayer jusqu’à 2 éléments de la campagne ${campaign} en échec pour la catégorie dns maintenant?`,
    )
    await confirm.getByRole('button', { name: 'Annuler' }).click()
    await filter.getByLabel('En échec pour').selectOption('')

    await filter.getByLabel('Regrouper par').selectOption('pool')
    await filter.getByRole('button', { name: 'Afficher' }).click()
    await expect(table.locator('[data-group=""]')).toContainText('(aucun groupe d’adresses de sortie)')
    await table.locator('[data-group="bulk"]').getByRole('button', { name: 'Déplacer' }).click()
    await expect(confirm).toContainText('Déplacer 1 élément du groupe d’adresses de sortie bulk vers un autre groupe?')
    await expect(confirm.getByLabel('Vers le groupe')).toBeVisible()
    await expect(confirm.getByRole('option', { name: 'Choix par défaut du groupe' })).toBeAttached()
    await confirm.getByRole('button', { name: 'Annuler' }).click()

    await filter.getByLabel('Regrouper par').selectOption('site')
    await filter.getByRole('button', { name: 'Afficher' }).click()
    await expect(table.locator('tbody tr').first()).toContainText('(1 domaine)')
    await expect(table.getByRole('row', { name: /^Total/ })).toContainText('sur cette page')
    await table.locator('tbody tr').first().getByRole('button', { name: 'Retourner' }).click()
    await expect(confirm.getByLabel('Motif (dans le message de non-livraison)')).toBeVisible()
    await expect(confirm).toContainText('Retourner 2 éléments du site MX')
    await expectNoEnglish(page)
    expect(errors).toEqual([])
  })

  test('egress IPs: states, warm-up, quarantine and restore', async ({ page }) => {
    const errors = watchErrors(page)
    await signInFrench(page)
    await open(page, 'egress')
    await expect(page.locator('#page-title')).toHaveText('IP de sortie')
    const sources = page.getByRole('table', { name: 'Sources de sortie' })
    const ip1 = sources.locator('[data-source=ip1]')
    const ip2 = sources.locator('[data-source=ip2]')
    await expect(ip1).toContainText('Envoi en cours')
    await expect(ip2).toContainText(new RegExp(`Jour \\d+ sur 3650${NB}: 10${NB}000/h, 100${NB}000/j`))
    await expect(ip2).toContainText(new RegExp(`Il en reste [\\d${NB}]+ sur 100${NB}000 aujourd’hui; \\d+ envoyés?`))
    await expect(page.getByRole('table', { name: 'Groupes d’adresses' })).toContainText('ip1 ×1, ip2 ×3')
    await expectNoEnglish(page)

    const form = page.getByRole('region', { name: 'Mettre une source en quarantaine' })
    await form.getByLabel('Source').selectOption('ip1')
    await form.getByLabel('Motif').fill('Inscrite sur SBL')
    await form.getByRole('button', { name: 'Mettre en quarantaine' }).click()
    await expect(form).toContainText(
      `Cesser d’envoyer depuis la source «${NB}ip1${NB}»? Ses groupes enverront depuis leurs autres membres.`,
    )
    await form.getByRole('button', { name: 'Confirmer' }).click()
    await expect(
      page.getByRole('status').filter({ hasText: `Source «${NB}ip1${NB}» mise en quarantaine` }),
    ).toBeVisible()
    await expect(ip1).toContainText('En quarantaine')
    await expect(ip1).toContainText('Inscrite sur SBL (jusqu’au ')
    await expect(page.getByRole('table', { name: 'Groupes d’adresses' })).toContainText('ip1 ×1 (en quarantaine)')
    await ip1.getByRole('button', { name: 'Rétablir' }).click()
    await expect(ip1).toContainText(`Envoyer de nouveau depuis la source «${NB}ip1${NB}»?`)
    await ip1.getByRole('button', { name: 'Confirmer' }).click()
    await expect(
      page.getByRole('status').filter({ hasText: `Source «${NB}ip1${NB}» rétablie (1 quarantaine levée)` }),
    ).toBeVisible()
    await expect(ip1).toContainText('Envoi en cours')
    expect(errors).toEqual([])
  })

  test('shaping: add an override and clear it', async ({ page }) => {
    const errors = watchErrors(page)
    await signInFrench(page)
    await open(page, 'shaping')
    await expect(page.locator('#page-title')).toHaveText('Régulation')
    await expect(page.getByText('Aucune dérogation en vigueur.')).toBeVisible()
    const form = page.getByRole('region', { name: 'Ajouter une dérogation' })
    await form.getByLabel('Dérogation').selectOption('throttle')
    await form.getByRole('combobox', { name: /^Source/ }).selectOption('ip2')
    await form.getByLabel('Site', { exact: true }).fill('google')
    await form.getByLabel('Connexions maximales').fill('2')
    await form.getByLabel('Débit maximal de messages').fill('100/m')
    await form.getByLabel('Pendant').selectOption('15m')
    await form.getByLabel('Motif').fill('Gmail 421 4.7.28')
    await expect(form.getByRole('option', { name: 'Limiter le trajet' })).toBeAttached()
    await expectNoEnglish(page)
    await form.getByRole('button', { name: 'Ajouter', exact: true }).click()
    await expect(
      page.getByRole('status').filter({ hasText: `Limiter le trajet${NB}: ip2 → google jusqu’au ` }),
    ).toBeVisible()
    const row = page.getByRole('table', { name: 'Dérogations en vigueur' }).locator('tbody tr')
    await expect(row).toHaveCount(1)
    await expect(row).toContainText('connexions 2, débit de messages 100/min')
    await expect(row).toContainText('Exploitation')
    await expect(row).toContainText(/dans 1[45] min/)
    await expectNoEnglish(page)
    await row.getByRole('button', { name: 'Retirer' }).click()
    await expect(row).toContainText('Mettre fin maintenant à cette dérogation pour ip2 → google?')
    await row.getByRole('button', { name: 'Confirmer' }).click()
    await expect(
      page.getByRole('status').filter({ hasText: 'Limite du trajet retirée pour ip2 → google' }),
    ).toBeVisible()
    await expect(page.getByText('Aucune dérogation en vigueur.')).toBeVisible()
    expect(errors).toEqual([])
  })

  test('bans: ban, unban and unlock', async ({ page }) => {
    const errors = watchErrors(page)
    await signInFrench(page)
    await open(page, 'bans')
    await expect(page.locator('#page-title')).toHaveText('Bannissements')
    await expect(page.getByText('Aucun bannissement actif.')).toBeVisible()
    const form = page.getByRole('region', { name: 'Bannir une adresse' })
    await form.getByLabel('Adresse ou plage CIDR').fill('999.1.1.1')
    await form.getByRole('button', { name: 'Bannir' }).click()
    await expect(form.getByRole('alert')).toContainText('Saisissez une adresse IPv4 ou IPv6')
    await form.getByLabel('Adresse ou plage CIDR').fill('203.0.113.77')
    await form.getByLabel('Durée').fill('2 h')
    await form.getByRole('button', { name: 'Bannir' }).click()
    await expect(
      page.getByRole('status').filter({ hasText: `Bannissement de «${NB}203.0.113.77${NB}» appliqué` }),
    ).toBeVisible()
    const row = page.getByRole('row').filter({ hasText: '203.0.113.77' })
    await expect(row).toContainText('dans 2 h')
    await form.getByLabel('Durée').fill('2 jours')
    await form.getByLabel('Adresse ou plage CIDR').fill('203.0.113.78')
    await form.getByRole('button', { name: 'Bannir' }).click()
    await expect(form.getByRole('alert')).toContainText('Saisissez une durée comme 15 min, 2 h ou 7 j.')
    await expectNoEnglish(page)
    await row.getByRole('button', { name: 'Lever le bannissement' }).click()
    await expect(row).toContainText(`Lever le bannissement de «${NB}203.0.113.77${NB}»?`)
    await row.getByRole('button', { name: 'Confirmer' }).click()
    await expect(
      page.getByRole('status').filter({ hasText: `Bannissement de «${NB}203.0.113.77${NB}» levé` }),
    ).toBeVisible()
    await expect(page.getByText('Aucun bannissement actif.')).toBeVisible()
    const unlock = page.getByRole('region', { name: 'Déverrouiller un compte' })
    await unlock.getByLabel('Nom d’utilisateur').fill('never-locked@admin.test')
    await unlock.getByRole('button', { name: 'Déverrouiller' }).click()
    await expect(unlock.getByRole('alert')).toBeVisible()
    expect(errors).toEqual([])
  })
})

test.describe('operations in the pseudo-language', () => {
  test('every visible text of each screen is a catalog message', async ({ page }) => {
    await campaignOf()
    await deferredItem()
    await page.goto('/admin/?lang=en-XA')
    await page.locator('input[name=username]').fill(OPERATOR.username)
    await page.locator('input[name=password]').fill(OPERATOR.password)
    await page.locator('main.login button[type=submit]').click()
    await expect(page.locator('header.topbar')).toBeVisible()
    for (const view of ['dashboard', 'queue', 'bulk', 'egress', 'shaping', 'bans']) {
      await page.goto(`/admin/?lang=en-XA#/${view}`)
      await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA')
      await expect(page.locator('#page-title')).toHaveText(/^\[.+\]$/)
      if (view === 'queue' || view === 'bulk')
        await expect(page.locator('table[aria-label] tbody tr').first()).toBeVisible()
      if (view === 'egress' || view === 'shaping') await expect(page.locator('form.form').first()).toBeVisible()
      await expectPseudo(page)
    }
  })
})

for (const phone of [
  { name: 'iPhone', viewport: { width: 390, height: 844 } },
  { name: 'Android', viewport: { width: 412, height: 915 } },
]) {
  test.describe(`operations in French on ${phone.name} (${phone.viewport.width} px)`, () => {
    test.use({ viewport: phone.viewport, hasTouch: true, isMobile: true })

    /** The widest thing on the page, and the buttons whose text does not fit. */
    const measure = (page: Page) =>
      page.evaluate(() => {
        const clipped = [...document.querySelectorAll<HTMLElement>('button, a.button')]
          .filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden')
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => `${el.textContent?.trim()} (${el.scrollWidth} > ${el.clientWidth})`)
        return { page: document.documentElement.scrollWidth, window: document.documentElement.clientWidth, clipped }
      })

    test('each screen fits: no sideways scroll, no clipped button', async ({ page }) => {
      const campaign = await campaignOf()
      await deferredItem()
      await signInFrench(page)
      const widths: string[] = []
      for (const [view, ready] of [
        ['dashboard', 'Tableau de bord'],
        ['queue', 'File d’attente'],
        ['bulk', 'Envoi en masse'],
        ['egress', 'IP de sortie'],
        ['shaping', 'Régulation'],
        ['bans', 'Bannissements'],
      ] as const) {
        await open(page, view)
        await expect(page.locator('#page-title')).toHaveText(ready)
        if (view === 'bulk') {
          await page.getByLabel('Campagne', { exact: true }).fill(campaign)
          await page.getByRole('button', { name: 'Afficher' }).click()
          await expect(page.locator(`[data-group="${campaign}"]`)).toBeVisible()
        }
        if (view === 'queue') await expect(page.locator('table[aria-label] tbody tr').first()).toBeVisible()
        if (view === 'egress' || view === 'shaping') await expect(page.locator('form.form').first()).toBeVisible()
        const m = await measure(page)
        widths.push(`${view} ${m.page}/${m.window}`)
        expect(m.clipped, view).toEqual([])
        expect(m.page, view).toBeLessThanOrEqual(m.window)
      }
      test.info().annotations.push({ type: 'widths', description: widths.join(', ') })
    })
  })
}
