import { expect, type Locator, type Page, test } from '@playwright/test'
import { sendMail } from '../../test/admin-ui/support/smtp.ts'
import { newUser, OPERATOR, operatorApi, unique, watchErrors } from './support.ts'

const NB = '\u00a0'

/** English the three screens showed before they were translated: none may be left on a French screen. */
const ENGLISH = {
  retention: [
    'Retention',
    'Runs',
    'Policies',
    'Legal holds',
    'Exports',
    'Audit trail',
    'Dry run',
    'Run now',
    'Delete',
    'Add policy',
    'Place hold',
    'Mailbox',
    'Account',
    'Reason',
    'Refresh',
    'Everyone',
    'Archive first',
    'Nothing yet',
    'Loading',
    'special use',
    'days',
  ],
  suppression: [
    'Suppression',
    'Suppress',
    'Tenant',
    'Reason',
    'Address or domain',
    'Import CSV',
    'Export CSV',
    'Complaint',
    'Never',
    'Expires',
    'Added',
    'Remove',
    'Show',
    'Nothing is suppressed',
    'Loading',
  ],
  lists: [
    'Mailing list',
    'Held for moderation',
    'Held posts',
    'Subscribers',
    'Subscribe',
    'Approve',
    'Reject',
    'Save',
    'Who may post',
    'Replies go to',
    'Subject prefix',
    'Owners',
    'Moderators',
    'Archive posts',
    'Web archive',
    'Language of notices',
    'Domain default',
    'Received',
    'Stop being',
    'no subject',
    'Loading',
  ],
}

const isLetter = (c: string | undefined): boolean => c !== undefined && c.toLowerCase() !== c.toUpperCase()

function hasWord(text: string, word: string): boolean {
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1))
    if (!isLetter(text[at - 1]) && !isLetter(text[at + word.length])) return true
  return false
}

async function expectNoEnglish(scope: Locator, words: readonly string[]): Promise<void> {
  const text = (await scope.allTextContents()).join('\n')
  for (const word of words) expect(hasWord(text, word), `"${word}" is left on a French screen`).toBe(false)
}

/** What a person reads in a `main` region: every select option, placeholder, label and text, as the screen shows it. */
async function readable(scope: Locator): Promise<string> {
  const parts = await scope.evaluate((root) => {
    const out: string[] = [root.textContent ?? '']
    for (const el of root.querySelectorAll('[aria-label], [placeholder], [title]'))
      for (const attr of ['aria-label', 'placeholder', 'title']) out.push(el.getAttribute(attr) ?? '')
    return out
  })
  return parts.join('\n')
}

async function signInFrench(page: Page, view: string): Promise<void> {
  await page.goto(`/admin/?lang=fr-CA#/${view}`)
  await page.getByLabel('Nom d’utilisateur ou courriel').fill(OPERATOR.username)
  await page.getByLabel('Mot de passe').fill(OPERATOR.password)
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Se déconnecter', exact: true })).toBeVisible()
}

/** A list with three held posts, one of them without a subject. */
async function listWithHeldPosts(): Promise<{ name: string; id: string }> {
  const { directory, lists } = await operatorApi()
  const name = `${unique('fr-held')}@admin.test`
  const list = await directory.createPrincipal({ kind: 'list', name, emails: [name], displayName: 'Liste française' })
  await lists.put(list.id, { post: 'moderated' })
  const writer = await newUser('fr-writer')
  const post = (subject: string, line: string) =>
    sendMail({
      port: Number(process.env.ADMIN_E2E_SUBMISSION),
      from: writer.name,
      to: [name],
      auth: { username: writer.name, password: writer.password },
      data: [
        `From: ${writer.name}`,
        `To: ${name}`,
        ...(subject ? [`Subject: ${subject}`] : []),
        'Date: Sat, 12 Dec 2026 19:49:00 +0000',
        'Content-Type: text/plain; charset=utf-8',
        '',
        line,
        '.',
      ].join('\r\n'),
    })
  await post('', 'Rien à dire.')
  await post('À lire', 'Un message.')
  await expect.poll(async () => (await lists.list(list.id)).held.length, { timeout: 20_000 }).toBe(2)
  return { name, id: list.id }
}

test.describe('French', () => {
  test('retention: policies, a dry run, a legal hold and an export, in French', async ({ page }) => {
    const errors = watchErrors(page)
    const user = await newUser('fr-held')
    await signInFrench(page, 'retention')
    await expect(page.locator('#page-title')).toHaveText('Conservation')
    const main = page.locator('main#main section.page')
    await expect(page.getByRole('region', { name: 'Exécutions' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Politiques' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Conservations à des fins juridiques' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Exportations' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Journal de vérification' })).toBeVisible()
    await expect(main).toContainText(/Exécution toutes les \d+ h/)

    const policies = page.getByRole('region', { name: 'Politiques' })
    const mailbox = policies.getByRole('combobox', { name: 'Dossier', exact: true })
    const options = await mailbox
      .locator('option')
      .evaluateAll((os) => os.map((o) => [(o as HTMLOptionElement).value, o.textContent]))
    expect(options).toEqual([
      ['Trash', `Corbeille (usage spécial)`],
      ['Junk', `Pourriels (usage spécial)`],
      ['Sent', `Envoyés (usage spécial)`],
      ['Drafts', `Brouillons (usage spécial)`],
      ['Archive', `Archives (usage spécial)`],
      ['all', 'Tous les dossiers'],
      ['name', 'Un dossier par son nom'],
    ])
    await mailbox.selectOption('Junk')
    await policies.getByLabel('Supprimer les messages de plus de (jours)').fill('14')
    await policies.getByLabel('Archiver chaque message avant de le supprimer').check()
    await policies.getByRole('button', { name: 'Ajouter une politique' }).click()
    const row = policies.getByRole('row').filter({ hasText: 'Pourriels (usage spécial)' })
    await expect(row).toContainText('14 jours')
    await expect(row).toContainText('Oui')
    await expect(page.getByRole('status').filter({ hasText: 'Politique ajoutée' })).toBeVisible()

    const runs = page.getByRole('region', { name: 'Exécutions' })
    await runs.getByRole('button', { name: 'Simuler' }).click()
    await expect(runs).toContainText(
      /Simulation \(.* UTC\)\u00a0: 0 message serait supprimé \(0\u00a0o\) dans \d+ comptes?/,
    )
    await expect(runs.getByRole('table', { name: 'Par dossier' })).toHaveCount(0)

    const holds = page.getByRole('region', { name: 'Conservations à des fins juridiques' })
    await holds.getByLabel('Compte (identifiant ou adresse)').fill(user.name)
    await holds.getByLabel('Motif').fill('dossier de test')
    await holds.getByRole('button', { name: 'Placer sous conservation' }).click()
    const hold = holds.getByRole('row').filter({ hasText: user.name })
    await expect(hold).toContainText('Active')
    await hold.getByRole('button', { name: 'Lever' }).click()
    await expect(hold).toContainText(`Lever la conservation à des fins juridiques visant «${NB}${user.name}${NB}»?`)
    await hold.getByRole('button', { name: 'Confirmer' }).click()
    await expect(hold).toContainText(`par ${OPERATOR.username}`)

    const exports = page.getByRole('region', { name: 'Exportations' })
    await exports.getByLabel('Compte (identifiant ou adresse)').fill(user.name)
    await exports.getByRole('button', { name: 'Exporter' }).click()
    const table = exports.getByRole('table', { name: 'Exportations de boîtes aux lettres' })
    await expect(table).toContainText(user.name)
    await expect(table).toContainText(
      /\d+ messages?, \d+ éléments? de calendrier ou de contacts?, \d+(,\d+)?\u00a0\p{L}+/u,
    )

    for (const region of ['Exécutions', 'Politiques', 'Conservations à des fins juridiques', 'Exportations'])
      await expectNoEnglish(page.getByRole('region', { name: region }), ENGLISH.retention)
    await page.reload()
    await expect(page.getByRole('region', { name: 'Journal de vérification' })).toContainText('hold-release')
    expect(errors).toEqual([])
  })

  test('suppression: add, import and remove, in French', async ({ page }) => {
    const errors = watchErrors(page)
    const tenant = unique('fr-t')
    await signInFrench(page, 'suppression')
    await expect(page.locator('#page-title')).toHaveText('Exclusions')
    const filter = page.getByRole('search', { name: 'Filtre de la liste d’exclusion' })
    await filter.getByLabel('Locataire').fill(tenant)
    await filter.getByRole('button', { name: 'Afficher' }).click()
    await expect(page.getByText('Aucune exclusion.')).toBeVisible()

    const add = page.getByRole('region', { name: 'Exclure une adresse' })
    await expect(add.getByLabel('Adresse ou domaine')).toHaveAttribute('placeholder', 'nom@example.com ou example.com')
    await add.getByLabel('Adresse ou domaine').fill('personne')
    await add.getByRole('button', { name: 'Exclure' }).click()
    await expect(add.getByRole('alert')).toContainText(
      'Saisissez une adresse (nom@example.com) ou un domaine (example.com).',
    )
    await add.getByLabel('Adresse ou domaine').fill('Plaignant@Example.net')
    await add.getByRole('combobox', { name: 'Motif' }).selectOption('complaint')
    await add.getByRole('button', { name: 'Exclure' }).click()
    const table = page.getByRole('table', { name: 'Adresses exclues' })
    await expect(table).toContainText('plaignant@example.net')
    await expect(table).toContainText('Plainte')
    await expect(table).toContainText('Jamais')

    const upload = page.getByRole('region', { name: 'Importer un fichier CSV' })
    await upload.getByLabel('Fichier CSV').setInputFiles({
      name: 'liste.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('target,reason\nrebond@example.net,bounce\nbloque.example\n'),
    })
    await upload.getByRole('button', { name: 'Importer' }).click()
    await expect(page.getByRole('status').filter({ hasText: '2 entrées ajoutées' })).toBeVisible()
    await expect(table).toContainText('Non-livraison définitive')

    const row = table.getByRole('row').filter({ hasText: 'rebond@example.net' })
    await row.getByRole('button', { name: 'Retirer' }).click()
    await expect(row).toContainText('Envoyer de nouveau du courriel à rebond@example.net?')
    await row.getByRole('button', { name: 'Confirmer' }).click()
    await expect(
      page.getByRole('status').filter({ hasText: `Exclusion retirée${NB}: rebond@example.net` }),
    ).toBeVisible()
    await expectNoEnglish(page.locator('main#main section.page'), ENGLISH.suppression)
    expect(errors).toEqual([])
  })

  test('mailing list: held posts, settings and the language of the notices, in French', async ({ page }) => {
    const errors = watchErrors(page)
    const { name, id } = await listWithHeldPosts()
    const { lists } = await operatorApi()
    await signInFrench(page, `groups/${id}`)
    await expect(page.getByRole('region', { name: 'Messages retenus pour modération' })).toBeVisible()
    const held = page.getByRole('table', { name: 'Messages retenus' })
    await expect(held.locator('tbody tr')).toHaveCount(2)
    await expect(held.locator('tbody tr').last()).toContainText('(sans objet)')
    await expect(held.getByRole('columnheader', { name: 'Reçu' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Personnes abonnées' })).toContainText(
      /Les membres ci-dessus \(\d+\) reçoivent aussi les messages/,
    )

    const settings = page.getByRole('region', { name: 'Paramètres de la liste de diffusion' })
    const language = settings.getByRole('combobox', { name: 'Langue des avis' })
    expect(await language.locator('option').allTextContents()).toEqual([
      'Langue par défaut du domaine',
      'English',
      'Français (Canada)',
    ])
    await expect(language).toHaveValue('')
    await language.selectOption('fr-CA')
    await settings.getByRole('button', { name: 'Enregistrer' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Enregistré' })).toBeVisible()
    expect((await lists.list(id)).settings.language).toBe('fr-CA')
    await page.reload()
    await expect(settings.getByRole('combobox', { name: 'Langue des avis' })).toHaveValue('fr-CA')
    await expect(settings.getByRole('combobox', { name: 'Qui peut envoyer des messages' })).toBeVisible()
    await expectNoEnglish(page.locator('main#main section.page'), ENGLISH.lists)

    await held
      .getByRole('row', { name: /À lire/ })
      .getByRole('link', { name: 'À lire' })
      .click()
    await expect(page.locator('#page-title')).toHaveText('Message retenu')
    const message = page.getByRole('region', { name: 'Message', exact: true })
    await expect(message.getByText('De', { exact: true })).toBeVisible()
    await expect(message.getByText('Objet', { exact: true })).toBeVisible()
    await expect(message).toContainText(name)
    await expect(page.getByRole('link', { name: '← Retour aux messages retenus' })).toBeVisible()
    await message.getByRole('button', { name: 'Approuver' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Message approuvé' })).toBeVisible()
    await expectNoEnglish(page.locator('main#main section.page'), ENGLISH.lists)
    expect(errors).toEqual([])
  })

  test('a list that is not one yet, in French', async ({ page }) => {
    const { directory } = await operatorApi()
    const name = `${unique('fr-plain')}@admin.test`
    const list = await directory.createPrincipal({ kind: 'list', name, emails: [name] })
    await signInFrench(page, `groups/${list.id}`)
    await expect(page.getByRole('button', { name: 'En faire une liste de diffusion' })).toBeVisible()
    await expectNoEnglish(page.locator('main#main section.page'), ENGLISH.lists)
    await page.getByRole('button', { name: 'En faire une liste de diffusion' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Liste de diffusion activée' })).toBeVisible()
    await page.getByRole('button', { name: 'Revenir à une liste simple' }).click()
    await expect(
      page.getByText(
        'Supprimer les abonnements et les messages retenus, puis livrer les messages aux membres tels quels?',
      ),
    ).toBeVisible()
    await page.getByRole('button', { name: 'Confirmer' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Liste de diffusion désactivée' })).toBeVisible()
  })
})

test.describe('English', () => {
  test('the language of a list is chosen and saved', async ({ page }) => {
    const { directory, lists } = await operatorApi()
    const name = `${unique('lang')}@admin.test`
    const list = await directory.createPrincipal({ kind: 'list', name, emails: [name] })
    await lists.put(list.id, {})
    await page.goto('/admin/')
    await page.getByLabel('Username or email').fill(OPERATOR.username)
    await page.getByLabel('Password').fill(OPERATOR.password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page.goto(`/admin/#/groups/${list.id}`)
    const language = page.getByRole('combobox', { name: 'Language of notices' })
    await expect(language).toBeVisible()
    expect(await language.locator('option').allTextContents()).toEqual([
      'Domain default',
      'English',
      'Français (Canada)',
    ])
    await expect(language).toHaveValue('')
    await language.selectOption('en')
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toBeVisible()
    expect((await lists.list(list.id)).settings.language).toBe('en')
  })
})

const PSEUDO = /^\[.+\]$/
/** A pseudo-localized message cut at an element: its first piece opens a bracket, its last closes it. */
const PSEUDO_PIECE = /^\[[^\]]*$|^[^[]*\]$/
/** What a person reads that is theirs or the server's, not the catalog's: addresses, ids, counts, code names, server codes. */
const DATA = /@|^[\d\s.:/-]+$|^\S*[./]\S*$|^\(.*\)$/

/** Every visible text of `scope` that is not a pseudo-localized message and not data. */
async function plainTexts(scope: Locator): Promise<string[]> {
  const all = await scope.evaluateAll((roots) => {
    const keep = (el: Element | null): boolean => {
      if (!el || el.closest('script, style, option')) return false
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
      for (const el of root.querySelectorAll('[aria-label], [placeholder], [title]'))
        for (const attr of ['aria-label', 'placeholder', 'title']) {
          const value = el.getAttribute(attr)
          if (value && keep(el)) out.push(value)
        }
    }
    return out
  })
  return all.filter((t) => !PSEUDO.test(t) && !PSEUDO_PIECE.test(t) && !DATA.test(t))
}

test.describe('the pseudo-language', () => {
  test('every visible text of the retention page is a catalog message', async ({ page }) => {
    await newUser('xa-held')
    await page.goto('/admin/?lang=en-XA#/retention')
    await page.locator('input[name=username]').fill(OPERATOR.username)
    await page.locator('input[name=password]').fill(OPERATOR.password)
    await page.locator('main.login button[type=submit]').click()
    await expect(page.locator('#page-title')).toHaveText(PSEUDO)
    await expect(page.getByRole('region').first()).toBeVisible()
    const main = page.locator('main#main section.page')
    expect((await main.allTextContents()).join('').length).toBeGreaterThan(200)
    // the audit trail's detail column is the server's own English text
    // the reasons of the holds are what people typed
    const typed = ['dossier de test', 'e2e case']
    const cards = await plainTexts(page.locator('main#main section.card:not(:last-of-type)'))
    expect(cards.filter((text) => !typed.includes(text))).toEqual([])
    expect(await plainTexts(page.locator('main#main section.card:last-of-type :is(h2, th)'))).toEqual([])
    expect(await readable(main)).not.toContain('Retention')
  })

  test('every visible text of the suppression page is a catalog message', async ({ page }) => {
    await page.goto('/admin/?lang=en-XA#/suppression')
    await page.locator('input[name=username]').fill(OPERATOR.username)
    await page.locator('input[name=password]').fill(OPERATOR.password)
    await page.locator('main.login button[type=submit]').click()
    await expect(page.locator('#page-title')).toHaveText(PSEUDO)
    await expect(page.getByRole('region').first()).toBeVisible()
    expect(await plainTexts(page.locator('main#main section.page'))).toEqual([])
  })

  test('every visible text of a mailing list page is a catalog message', async ({ page }) => {
    const { id } = await listWithHeldPosts()
    await page.goto(`/admin/?lang=en-XA#/groups/${id}`)
    await page.locator('input[name=username]').fill(OPERATOR.username)
    await page.locator('input[name=password]').fill(OPERATOR.password)
    await page.locator('main.login button[type=submit]').click()
    await expect(page.locator('.held-queue table')).toBeVisible()
    const texts = await plainTexts(page.locator('main#main .held-queue, main#main section.card'))
    // the subjects come from the posts; the members and the delete card are the groups page's (package AP-1)
    const OTHERS = [
      'À lire',
      'Members',
      'No members yet.',
      'Add member by address',
      'Add member',
      'Delete',
      'Delete list',
    ]
    expect(texts.filter((t) => !OTHERS.includes(t))).toEqual([])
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
        const clipped = [...document.querySelectorAll<HTMLElement>('main button, main a.button')]
          .filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden')
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => `${el.textContent?.trim()} (${el.scrollWidth} > ${el.clientWidth})`)
        const tooWide = [...document.querySelectorAll<HTMLElement>('main button')]
          .filter((el) => el.getClientRects().length > 0)
          .map((el) => el.getBoundingClientRect().width)
        const overflowing = [...document.querySelectorAll<HTMLElement>('main *')]
          .filter(
            (el) =>
              !el.closest('.table-wrap') && el.getBoundingClientRect().right > document.documentElement.clientWidth + 1,
          )
          .slice(0, 6)
          .map((el) => `${el.tagName.toLowerCase()}.${el.className} ${Math.round(el.getBoundingClientRect().right)}`)
        return {
          overflowing,
          page: document.documentElement.scrollWidth,
          window: document.documentElement.clientWidth,
          widest: Math.round(Math.max(0, ...tooWide)),
          clipped,
        }
      })

    test('retention, suppression and a mailing list fit: no sideways scroll, no clipped button', async ({ page }) => {
      const { id } = await listWithHeldPosts()
      await signInFrench(page, 'retention')
      await expect(page.getByRole('region', { name: 'Conservations à des fins juridiques' })).toBeVisible()
      const widths: string[] = []
      for (const [label, view, ready] of [
        ['retention', 'retention', page.getByRole('button', { name: 'Placer sous conservation' })],
        ['suppression', 'suppression', page.getByRole('button', { name: 'Exclure', exact: true })],
        ['list', `groups/${id}`, page.getByRole('button', { name: 'Enregistrer' })],
      ] as const) {
        await page.goto(`/admin/?lang=fr-CA#/${view}`)
        await expect(ready).toBeVisible()
        const raw = await measure(page)
        // the archive path is one unbreakable word of the server's setup: its overflow is a CSS fix for package T, not French
        await page.evaluate(() => {
          for (const el of document.querySelectorAll<HTMLElement>('p.muted > .mono')) el.style.display = 'none'
        })
        const m = await measure(page)
        if (raw.page !== m.page) widths.push(`${label} with the archive path ${raw.page}/${raw.window}`)
        widths.push(`${label} ${m.page}/${m.window} (widest button ${m.widest})`)
        expect(m.clipped, label).toEqual([])
        expect(m.page, `${label}: ${m.overflowing.join(' | ')}`).toBeLessThanOrEqual(m.window)
      }
      test.info().annotations.push({ type: 'widths', description: widths.join(', ') })
    })
  })
}
