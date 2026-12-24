import { expect, type Locator, type Page, test } from '@playwright/test'
import { newUser, OPERATOR, operatorApi, signIn, unique, url, watchErrors } from './support.ts'

const NB = '\u00a0'

/** English the screens of accounts, access and My account showed before they were translated. */
const ENGLISH = [
  'Accounts',
  'Aliases',
  'Tenants',
  'Groups',
  'Kind',
  'Search',
  'Display name',
  'Status',
  'active',
  'disabled',
  'enabled',
  'New account',
  'Email address',
  'Tenant',
  'Password',
  'Repeat',
  'Roles',
  'Operator',
  'Create',
  'Mailboxes',
  'Delete',
  'Remove',
  'Revoke',
  'Cancel',
  'Confirm',
  'Save',
  'Address',
  'Label',
  'Created',
  'Last used',
  'Last message',
  'never',
  'Protocols',
  'Members',
  'Member',
  'Delivers to',
  'Loading',
  'Profile',
  'Sign out',
  'Access',
  'Who',
  'Sending',
  'Can read',
  'Can view',
  'Can edit',
  'Delegation',
  'Passkeys',
  'Passkey',
  'Username',
  'Language',
  'Connected',
  'Disconnect',
  'Two-step',
  'Status',
  'Turn on',
  'Turn off',
  'Change',
  'Add',
  'Done',
  'None',
  'More',
]

const isLetter = (c: string | undefined): boolean => c !== undefined && c.toLowerCase() !== c.toUpperCase()

function hasWord(text: string, word: string): boolean {
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1))
    if (!isLetter(text[at - 1]) && !isLetter(text[at + word.length])) return true
  return false
}

/** The visible text of `scope` and its text attributes, without what a person typed or the server stored. */
async function visibleTexts(scope: Locator): Promise<string[]> {
  return scope.evaluateAll((roots) => {
    const keep = (el: Element | null): boolean => {
      if (!el || el.closest('script, style, .brand-name, .who-name, .avatar, dl.stats, aside.dns-banner')) return false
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

/** The storage rows (`dl.stats`, src/admin-ui/storage.ts) and the DNS banner belong to packages AP-3 and AP-2. */
const MAIN = (page: Page) => page.locator('main#main')

/** No English word of the old screens is left in the text and attributes of `scope`. */
async function expectNoEnglish(scope: Locator): Promise<void> {
  const text = (await visibleTexts(scope)).join('\n')
  for (const word of ENGLISH) expect(hasWord(text, word), `"${word}" is left on a French screen`).toBe(false)
}

/** A message with a slot (a badge, a link) is cut into text nodes; the brackets stay on the first and the last. */
const PSEUDO = /^\[.+\]$|^\[[^\]]+$|^[^[]+\]$/

/** Every visible text is a pseudo-localized message, or data: an address, an id, a count, a dash. */
async function expectPseudo(scope: Locator, data: readonly string[] = []): Promise<void> {
  const texts = await visibleTexts(scope)
  expect(texts.length).toBeGreaterThan(8)
  const stray = texts.filter(
    (t) =>
      !PSEUDO.test(t) && !/@|^https?:\/\//.test(t) && !/^[-—\d\s.,()/←]*$/.test(t) && !data.some((d) => t.includes(d)),
  )
  expect(stray).toEqual([])
}

async function signInFrench(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/admin/?lang=fr-CA')
  await page.getByLabel('Nom d’utilisateur ou courriel').fill(username)
  await page.getByLabel('Mot de passe').fill(password)
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Se déconnecter', exact: true })).toBeVisible()
}

const open = async (page: Page, route: string, lang = 'fr-CA') => {
  await page.goto(`/admin/?lang=${lang}#/${route}`)
  await expect(page.locator('#page-title')).toBeVisible()
}

test.describe('French: accounts, groups, aliases and tenants', () => {
  test('the account list, the new account form and a shared mailbox with its access table', async ({ page }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const member = `${unique('membre')}@admin.test`
    const team = `${unique('equipe')}@admin.test`
    const m = await directory.createPrincipal({ name: member, emails: [member], displayName: 'Marie Tremblay' })
    await directory.createPrincipal({ kind: 'group', name: team, emails: [team], members: [m.id] })
    await signInFrench(page, OPERATOR.username, OPERATOR.password)

    await open(page, 'accounts')
    await expect(page.locator('#page-title')).toHaveText('Comptes')
    const list = page.getByRole('table', { name: 'Comptes' })
    await expect(list.getByRole('columnheader', { name: 'État' })).toBeVisible()
    await expect(list.getByRole('columnheader', { name: 'Nom d’affichage' })).toBeVisible()
    await page.getByRole('searchbox', { name: 'Recherche' }).fill(member)
    const row = list.getByRole('row').filter({ hasText: member })
    await expect(row).toContainText('Marie Tremblay')
    await expect(row).toContainText('actif')
    const form = page.getByRole('region', { name: 'Nouveau compte' })
    await expect(form.getByLabel('Adresse courriel')).toBeVisible()
    await expect(form.locator('select[name=tenant]')).toBeVisible()
    await expect(form.getByRole('group', { name: 'Rôles' })).toContainText('Exploitant (accès complet)')
    await expect(form.getByRole('group', { name: 'Rôles' })).toContainText('Administration du locataire (ce locataire)')
    await expect(form.getByPlaceholder(`p. ex. 2${NB}Go`)).toBeVisible()
    await expect(form.getByRole('group', { name: 'Quota (vide = illimité)' })).toBeVisible()
    await expect(form.getByLabel('Dossiers')).toBeVisible()
    await expectNoEnglish(MAIN(page))

    await form.getByLabel('Type').selectOption('shared')
    await expect(form).toContainText('n’a pas de mot de passe (personne ne s’y connecte)')
    const support = `${unique('soutien')}@admin.test`
    await form.getByLabel('Adresse courriel').fill(support)
    await form.getByLabel('Stockage (courriel, calendriers, contacts et fichiers)').fill('1,5 Go')
    await form.getByRole('button', { name: 'Créer le compte' }).click()
    await expect(page.getByRole('status').filter({ hasText: `Compte «${NB}${support}${NB}» créé` })).toBeVisible()
    await expect(page.locator('#page-title')).toHaveText(support)
    await expect(page.getByLabel('Stockage (courriel, calendriers, contacts et fichiers)')).toHaveValue(`1,5${NB}Go`)

    const card = page.getByRole('region', { name: 'Qui peut utiliser cette boîte partagée' })
    await expect(card).toContainText('Les membres utilisent cette boîte avec leur propre connexion')
    const table = card.getByRole('table', { name: 'Accès' })
    await expect(table.getByRole('row').filter({ hasText: 'Tout le monde dans le locataire' })).toContainText(
      'Peut voir seulement libre/occupé',
    )
    await card.getByLabel('Personne ou groupe (adresse)').fill('nobody-here@admin.test')
    await card.getByRole('button', { name: 'Enregistrer l’accès' }).click()
    await expect(card.getByRole('alert')).toContainText(
      `nobody-here@admin.test ne peut pas recevoir d’accès${NB}: seuls les groupes et les personnes du locataire de ce compte le peuvent.`,
    )
    await card.getByLabel('Personne ou groupe (adresse)').fill(team)
    await card.getByRole('button', { name: 'Enregistrer l’accès' }).click()
    const teamRow = table.getByRole('row').filter({ hasText: `Groupe ${team}` })
    await expect(teamRow).toContainText('Peut lire, classer et supprimer')
    await expect(teamRow).toContainText('Peut consulter')
    await expect(teamRow).toContainText('Envoyer en tant que ce compte')
    await teamRow.getByRole('button', { name: `Modifier l’accès pour «${NB}Groupe ${team}${NB}»` }).click()
    await expect(card.getByRole('heading', { name: `Modifier l’accès pour «${NB}Groupe ${team}${NB}»` })).toBeVisible()
    await card.getByLabel('Contacts').selectOption({ label: 'Peut modifier' })
    await card.getByLabel('Envoi').selectOption({ label: 'Envoyer au nom de ce compte' })
    await card.getByRole('button', { name: 'Enregistrer l’accès' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Accès enregistré pour' })).toBeVisible()
    await expect(teamRow).toContainText('Envoyer au nom de ce compte')
    await expect(card.getByLabel('Tout le monde partage un seul état lu/non lu')).toBeChecked()
    await card.getByLabel('Chaque personne garde son propre état lu/non lu').check()
    await card.getByRole('button', { name: 'Enregistrer le paramètre lu/non lu' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Paramètre lu/non lu enregistré' })).toBeVisible()
    await teamRow.getByRole('button', { name: `Modifier l’accès pour «${NB}Groupe ${team}${NB}»` }).click()
    const selects = card.getByRole('form', { name: 'Formulaire d’accès' }).locator('select')
    await expect(selects).toHaveCount(4)
    for (let i = 0; i < 3; i++) await selects.nth(i).selectOption({ label: 'Aucun accès' })
    await selects.nth(3).selectOption({ label: 'Ne peut pas envoyer' })
    await card.getByRole('button', { name: 'Enregistrer l’accès' }).click()
    await expect(
      page.getByRole('status').filter({ hasText: `Accès retiré pour «${NB}Groupe ${team}${NB}»` }),
    ).toBeVisible()
    await expect(teamRow).toHaveCount(0)
    await card.getByLabel('Personne ou groupe (adresse)').fill(team)
    await card.getByRole('button', { name: 'Enregistrer l’accès' }).click()
    await teamRow.getByRole('button', { name: 'Retirer' }).click()
    await expect(teamRow).toContainText(`Retirer tous les accès pour «${NB}Groupe ${team}${NB}»?`)
    await teamRow.getByRole('button', { name: 'Confirmer' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Accès retiré pour' })).toBeVisible()
    await expectNoEnglish(MAIN(page))
    expect(errors).toEqual([])
  })

  test('the groups: member counts at 0, 1 and 2, the held count, the kind badges and the delete question', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const { directory } = await operatorApi()
    const ids: string[] = []
    for (const label of ['a', 'b']) {
      const address = `${unique(`membre-${label}`)}@admin.test`
      ids.push((await directory.createPrincipal({ name: address, emails: [address] })).id)
    }
    const make = async (kind: 'group' | 'list', members: string[]) => {
      const name = `${unique(kind === 'group' ? 'groupe' : 'liste')}@admin.test`
      return directory.createPrincipal({ kind, name, emails: [name], members })
    }
    const none = await make('group', [])
    const one = await make('group', ids.slice(0, 1))
    const two = await make('list', ids)
    await signInFrench(page, OPERATOR.username, OPERATOR.password)
    await open(page, 'groups')
    await expect(page.locator('#page-title')).toHaveText('Groupes et listes')
    await expect(page.getByText('Un groupe partage les droits d’accès de ses membres')).toBeVisible()
    const table = page.getByRole('table', { name: 'Groupes et listes' })
    await expect(table.getByRole('row').filter({ hasText: none.name })).toContainText('groupe 0 membre')
    await expect(table.getByRole('row').filter({ hasText: one.name })).toContainText('groupe 1 membre')
    await expect(table.getByRole('row').filter({ hasText: two.name })).toContainText('liste 2 membres')
    const form = page.getByRole('region', { name: 'Nouveau groupe ou nouvelle liste' })
    await expect(form.getByLabel('Type')).toContainText('Liste de diffusion')
    await expectNoEnglish(MAIN(page))

    // fr-CA sorts accents from the end of the word: cote, côte, coté, côté (the default order puts coté before côte)
    const suffix = unique('tri')
    for (const word of ['côté', 'coté', 'côte', 'cote'])
      await directory.createPrincipal({
        kind: 'group',
        name: `${word}-${suffix}@admin.test`,
        emails: [`${word}-${suffix}@admin.test`],
      })
    await page.reload()
    await expect(table.getByRole('row').filter({ hasText: suffix })).toHaveCount(4)
    const names = await table.getByRole('row').filter({ hasText: suffix }).locator('th[scope=row] a').allTextContents()
    expect(names.map((n) => n.split('-')[0])).toEqual(['cote', 'côte', 'coté', 'côté'])

    await page.goto(`/admin/?lang=fr-CA#/groups/${encodeURIComponent(two.id)}`)
    await expect(page.locator('#page-title')).toHaveText(two.name)
    await expect(page.getByRole('link', { name: '← Tous les groupes et listes' })).toBeVisible()
    const members = page.getByRole('region', { name: 'Membres' })
    await expect(members.getByRole('columnheader', { name: 'Membre' })).toBeVisible()
    await members.getByLabel('Ajouter un membre par son adresse').fill('personne-ici@admin.test')
    await members.getByRole('button', { name: 'Ajouter le membre' }).click()
    await expect(members.getByRole('alert')).toContainText(
      'Aucun compte n’a l’adresse «\u00a0personne-ici@admin.test\u00a0».',
    )
    const first = (await directory.principal(ids[0] as string)).name
    await members.getByLabel('Ajouter un membre par son adresse').fill(first)
    await members.getByRole('button', { name: 'Ajouter le membre' }).click()
    await expect(members.getByRole('alert')).toContainText(`${first} est déjà membre.`)
    await members.getByRole('button', { name: `Retirer «${NB}${first}${NB}»` }).click()
    await expect(page.getByRole('status').filter({ hasText: `Membre «${NB}${first}${NB}» retiré` })).toBeVisible()
    await page.getByRole('region', { name: 'Supprimer' }).getByRole('button', { name: 'Supprimer la liste' }).click()
    await expect(page.getByRole('region', { name: 'Supprimer' })).toContainText(`Supprimer «${NB}${two.name}${NB}»?`)
    await page.getByRole('button', { name: 'Annuler' }).click()
    await expectNoEnglish(MAIN(page))
    expect(errors).toEqual([])
  })

  test('aliases and tenants: forms, refusals and confirmations', async ({ page }) => {
    const errors = watchErrors(page)
    await signInFrench(page, OPERATOR.username, OPERATOR.password)
    await open(page, 'aliases')
    await expect(page.locator('#page-title')).toHaveText('Alias')
    const form = page.getByRole('region', { name: 'Ajouter ou modifier un alias' })
    const alias = `${unique('alias')}@admin.test`
    await form.getByLabel('Adresse de l’alias').fill(alias)
    await form.getByLabel('Destinations (adresses, une par ligne ou séparées par des virgules)').fill('pas-une-adresse')
    await form.getByRole('button', { name: 'Enregistrer l’alias' }).click()
    await expect(form.getByRole('alert')).toHaveText(`Destinations non valides${NB}: pas-une-adresse`)
    await form.getByLabel('Destinations (adresses, une par ligne ou séparées par des virgules)').fill('x@admin.test')
    await form.getByRole('button', { name: 'Enregistrer l’alias' }).click()
    await expect(page.getByRole('status').filter({ hasText: `Alias «${NB}${alias}${NB}» enregistré` })).toBeVisible()
    const row = page.getByRole('table', { name: 'Alias' }).getByRole('row').filter({ hasText: alias })
    await expect(page.getByRole('columnheader', { name: 'Livré à' })).toBeVisible()
    await row.getByRole('button', { name: 'Supprimer' }).click()
    await expect(row).toContainText(`Supprimer l’alias «${NB}${alias}${NB}»?`)
    await row.getByRole('button', { name: 'Confirmer' }).click()
    await expect(page.getByRole('status').filter({ hasText: `Alias «${NB}${alias}${NB}» supprimé` })).toBeVisible()
    await expectNoEnglish(MAIN(page))

    await open(page, 'tenants')
    await expect(page.locator('#page-title')).toHaveText('Locataires')
    const add = page.getByRole('region', { name: 'Ajouter ou renommer un locataire' })
    await add.getByLabel('Identifiant du locataire').fill('pas valide')
    await add.getByRole('button', { name: 'Enregistrer le locataire' }).click()
    await expect(page.getByRole('alert')).toHaveText(
      'L’identifiant se compose de lettres minuscules, de chiffres et de tirets.',
    )
    const id = unique('loc')
    await add.getByLabel('Identifiant du locataire').fill(id)
    await add.getByRole('button', { name: 'Enregistrer le locataire' }).click()
    await expect(page.getByRole('status').filter({ hasText: `Locataire «${NB}${id}${NB}» enregistré` })).toBeVisible()
    const tenantRow = page.getByRole('table', { name: 'Locataires' }).getByRole('row').filter({ hasText: id })
    await tenantRow.getByRole('button', { name: 'Supprimer' }).click()
    await expect(tenantRow).toContainText(`Supprimer le locataire «${NB}${id}${NB}»?`)
    await tenantRow.getByRole('button', { name: 'Confirmer' }).click()
    await expect(page.getByRole('status').filter({ hasText: `Locataire «${NB}${id}${NB}» supprimé` })).toBeVisible()
    await expectNoEnglish(MAIN(page))
    expect(errors).toEqual([])
  })
})

test.describe('French: one account, its credentials and sign-ins', () => {
  test('the account page: password, app password counts, masked addresses, connected apps and the delete question', async ({
    page,
  }) => {
    const errors = watchErrors(page)
    const user = await newUser('detail')
    const { directory } = await operatorApi()
    const res = await fetch(`${url()}/__test/masked`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ principal: user.id, description: 'Infolettre' }),
    })
    const { email } = (await res.json()) as { email: string }
    await page.route('**/api/v1/oauth/grants?*', (route) =>
      route.fulfill({
        json: {
          grants: [
            {
              id: 'g1',
              client: 'Assistant',
              scopes: ['mail'],
              createdAt: Date.now(),
              lastUsedAt: Date.now(),
              historyDays: 1,
            },
            {
              id: 'g2',
              client: 'Autre',
              scopes: ['mail'],
              createdAt: Date.now(),
              lastUsedAt: Date.now(),
              historyDays: 30,
            },
          ],
        },
      }),
    )
    await signInFrench(page, OPERATOR.username, OPERATOR.password)
    const reload = async () => {
      await page.goto(`/admin/?lang=fr-CA#/accounts/${encodeURIComponent(user.id)}`)
      await page.reload()
      await expect(page.locator('#page-title')).toHaveText(user.name)
    }
    await reload()
    await expect(page.getByRole('link', { name: '← Tous les comptes' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Profil' }).getByLabel('Adresses (une par ligne)')).toBeVisible()
    await expect(page.getByRole('region', { name: 'Stockage' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Délégation' })).toContainText(
      `Personnes autorisées à utiliser le courriel, les calendriers et les contacts du compte «${NB}${user.name}${NB}», et à envoyer en son nom.`,
    )

    const masked = page.getByRole('region', { name: 'Adresses masquées' })
    const maskedRow = masked.locator(`tr[data-masked="${email}"]`)
    await expect(maskedRow).toContainText('Infolettre')
    await expect(maskedRow).toContainText('activée')
    await expect(maskedRow).toContainText('jamais')
    await maskedRow.getByRole('button', { name: 'Désactiver' }).click()
    await expect(maskedRow).toContainText('désactivée')
    await expect(page.getByRole('status').filter({ hasText: `Adresse «${NB}${email}${NB}» désactivée` })).toBeVisible()
    await maskedRow.getByRole('button', { name: 'Activer' }).click()
    await expect(maskedRow).toContainText('activée')

    const password = page.getByRole('region', { name: 'Définir le mot de passe' })
    await expect(password.getByText('0 mot de passe d’application')).toBeVisible()
    await password.getByLabel('Nouveau mot de passe', { exact: true }).fill('court')
    await password.getByLabel('Répéter le nouveau mot de passe').fill('court')
    await password.getByRole('button', { name: 'Définir le mot de passe' }).click()
    await expect(password.getByRole('alert')).toHaveText('Le mot de passe doit compter au moins 8 caractères.')
    await directory.createAppPassword(user.id, { label: 'Téléphone', scopes: ['imap'] })
    await reload()
    await expect(password.getByText('1 mot de passe d’application')).toBeVisible()
    await directory.createAppPassword(user.id, { label: 'Portable', scopes: [] })
    await reload()
    await expect(password.getByText('2 mots de passe d’application')).toBeVisible()

    const apps = page.getByRole('region', { name: 'Mots de passe d’application' })
    const appsTable = apps.getByRole('table', { name: 'Mots de passe d’application' })
    await expect(appsTable.getByRole('columnheader', { name: 'Dernière utilisation' })).toBeVisible()
    await expect(appsTable.getByRole('row').filter({ hasText: 'Portable' })).toContainText('tous')
    await expect(appsTable.getByRole('row').filter({ hasText: 'Portable' })).toContainText('jamais')
    await apps.getByLabel('Étiquette', { exact: true }).fill('Tablette')
    await apps.getByRole('button', { name: 'Créer un mot de passe d’application' }).click()
    await expect(apps.getByRole('status')).toContainText(
      `Nouveau mot de passe d’application Tablette. Copiez-le maintenant${NB}: il ne sera plus affiché.`,
    )
    await expect(apps.getByRole('status').locator('strong')).toHaveText('Tablette')
    await apps.getByRole('button', { name: 'Terminer' }).click()
    const phone = appsTable.getByRole('row').filter({ hasText: 'Téléphone' })
    await phone.getByRole('button', { name: 'Révoquer' }).click()
    await expect(phone).toContainText(`Révoquer «${NB}Téléphone${NB}»?`)
    await phone.getByRole('button', { name: 'Confirmer' }).click()
    await expect(
      page.getByRole('status').filter({ hasText: `Mot de passe d’application «${NB}Téléphone${NB}» révoqué` }),
    ).toBeVisible()

    const connected = page.getByRole('region', { name: 'Applications connectées' })
    await expect(connected.getByRole('row').filter({ hasText: 'Assistant' })).toContainText(
      'limité au dernier jour de courriels',
    )
    await expect(connected.getByRole('row').filter({ hasText: 'Autre' })).toContainText(
      'limité aux 30 derniers jours de courriels',
    )
    await expect(connected.getByRole('columnheader', { name: 'Dernière utilisation' })).toBeVisible()
    await connected
      .getByRole('row')
      .filter({ hasText: 'Assistant' })
      .getByRole('button', { name: 'Déconnecter' })
      .click()
    await expect(connected).toContainText(
      `Déconnecter «${NB}Assistant${NB}»? L’application perd son accès immédiatement.`,
    )
    await connected.getByRole('button', { name: 'Annuler' }).click()

    await page
      .getByRole('region', { name: 'Se déconnecter partout' })
      .getByRole('button', { name: 'Se déconnecter partout' })
      .click()
    await expect(page.getByRole('region', { name: 'Se déconnecter partout' })).toContainText(
      `Fermer toutes les sessions du compte «${NB}${user.name}${NB}», déconnecter ses applications et révoquer ses mots de passe d’application?`,
    )
    await page.getByRole('region', { name: 'Se déconnecter partout' }).getByRole('button', { name: 'Annuler' }).click()
    await page.getByRole('region', { name: 'Supprimer' }).getByRole('button', { name: 'Supprimer le compte' }).click()
    await expect(page.getByRole('region', { name: 'Supprimer' })).toContainText('Cette action est irréversible.')
    await page.getByRole('region', { name: 'Supprimer' }).getByRole('button', { name: 'Annuler' }).click()
    await expectNoEnglish(MAIN(page))
    expect(errors).toEqual([])
  })

  test('My account: the language setting, two-step, passkeys and the confirmations', async ({ page }) => {
    const errors = watchErrors(page)
    const user = await newUser('moi')
    await page.route('**/api/v1/me/oauth/grants', (route) =>
      route.fulfill({
        json: {
          grants: [
            {
              id: 'g1',
              client: 'Assistant',
              scopes: ['mail'],
              createdAt: Date.now(),
              lastUsedAt: Date.now(),
              historyDays: 7,
            },
          ],
        },
      }),
    )
    await signInFrench(page, user.name, user.password)
    await open(page, 'me')
    await expect(page.locator('#page-title')).toHaveText('Mon compte')
    await expect(page.getByText('Nom d’utilisateur', { exact: true })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Langue' }).getByLabel('Langue')).toHaveValue('')
    await expect(page.getByRole('region', { name: 'Fichiers' })).toContainText('Montez vos fichiers dans le Finder')
    const two = page.getByRole('region', { name: 'Connexion en deux étapes' })
    await expect(two).toContainText('État')
    await expect(two.locator('.badge')).toHaveText('désactivée')
    await two.getByRole('button', { name: 'Configurer la connexion en deux étapes' }).click()
    await expect(two.getByRole('img', { name: 'Code QR pour votre application d’authentification' })).toBeVisible()
    await expect(two).toContainText('Numérisez le code avec une application d’authentification')
    await two.getByLabel('Code de l’application').fill('12')
    await two.getByRole('button', { name: 'Activer' }).click()
    await expect(two.getByRole('alert')).toHaveText('Saisissez les six chiffres que votre application affiche.')
    await two.getByRole('button', { name: 'Annuler' }).click()
    const keys = page.getByRole('region', { name: 'Clés d’accès' })
    await expect(keys).toContainText('Une clé d’accès vous connecte sans mot de passe')
    await expect(keys).toContainText('Aucune clé d’accès.')
    await expect(keys.getByRole('button', { name: 'Ajouter une clé d’accès' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Applications connectées' })).toContainText(
      'limité aux 7 derniers jours de courriels',
    )
    const change = page.getByRole('region', { name: 'Changer le mot de passe' })
    await change.getByLabel('Mot de passe actuel').fill(user.password)
    await change.getByLabel('Nouveau mot de passe', { exact: true }).fill('un-bon-mot-de-passe-2')
    await change.getByLabel('Répéter le nouveau mot de passe').fill('un-bon-mot-de-passe-2')
    await change.getByRole('button', { name: 'Changer le mot de passe' }).click()
    await expect(
      page
        .getByRole('status')
        .filter({ hasText: 'Mot de passe changé. Les autres sessions de ce compte ont été fermées.' }),
    ).toBeVisible()
    await page
      .getByRole('region', { name: 'Se déconnecter partout' })
      .getByRole('button', { name: 'Se déconnecter partout' })
      .click()
    await expect(page.getByRole('region', { name: 'Se déconnecter partout' })).toContainText(
      'Fermer toutes vos sessions, déconnecter vos applications et révoquer vos mots de passe d’application?',
    )
    await expectNoEnglish(MAIN(page))
    expect(errors).toEqual([])
  })

  test('the language setting: the picker, the device memory and the line for a sign-in without an account', async ({
    page,
    browser,
  }) => {
    const errors = watchErrors(page)
    const user = await newUser('langue')
    await signIn(page, user.name, user.password)
    await page.goto('/admin/#/me')
    const card = page.getByRole('region', { name: 'Language' })
    await expect(card.getByLabel('Language')).toHaveValue('')
    await expect(card.getByLabel('Language').locator('option')).toHaveText([
      'Automatic',
      'English',
      'Français (Canada)',
    ])
    await expect(card).not.toContainText('kept on this device only')
    await card.getByLabel('Language').selectOption('fr-CA')
    await expect(page.locator('html')).toHaveAttribute('lang', 'fr-CA')
    await expect(page.locator('#page-title')).toHaveText('Mon compte')
    const french = page.getByRole('region', { name: 'Langue' })
    await expect(french.getByLabel('Langue')).toHaveValue('fr-CA')
    await expect(french.getByLabel('Langue').locator('option')).toHaveText([
      'Automatique',
      'English',
      'Français (Canada)',
    ])
    await expect(french).toContainText('Le mode automatique suit la langue de votre navigateur.')
    // the server here runs without the JMAP service, so the account cannot keep the choice: the device holds it
    await expect(french).toContainText('conservé sur cet appareil seulement')
    await french.getByLabel('Langue').selectOption('en')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await expect(page.locator('#page-title')).toHaveText('My account')
    expect(errors).toEqual([])

    // a sign-in without a mailbox account (the page is told so): the choice stays on this device
    const op = await browser.newContext({ baseURL: test.info().project.use.baseURL ?? undefined, locale: 'en-US' })
    try {
      const device = await op.newPage()
      await device.route('**/api/v1/me', async (route) => {
        const res = await route.fetch()
        await route.fulfill({ response: res, json: { ...(await res.json()), account: null } })
      })
      await signIn(device, OPERATOR.username, OPERATOR.password)
      await device.goto('/admin/#/me')
      const opCard = device.getByRole('region', { name: 'Language' })
      await expect(opCard).toContainText(
        'This sign-in has no mailbox account, so your choice is kept on this device only.',
      )
      await opCard.getByLabel('Language').selectOption('fr-CA')
      await expect(device.locator('#page-title')).toHaveText('Mon compte')
      await expect(device.getByRole('region', { name: 'Langue' })).toContainText(
        `Cette connexion n’a pas de boîte aux lettres associée${NB}: votre choix est conservé sur cet appareil seulement.`,
      )
      expect(await device.evaluate(() => localStorage.getItem('haraka.language'))).toBe('fr-CA')
      await device.reload()
      await expect(device.locator('#page-title')).toHaveText('Mon compte')
      await expect(device.getByRole('region', { name: 'Langue' }).getByLabel('Langue')).toHaveValue('fr-CA')
    } finally {
      await op.close()
    }
  })
})

test.describe('the pseudo-language', () => {
  test('every visible text of the account screens is a catalog message', async ({ page }) => {
    const { directory } = await operatorApi()
    const name = `${unique('pseudo')}@admin.test`
    const p = await directory.createPrincipal({ name, emails: [name], password: 'pseudo-password-1' })
    const group = `${unique('pseudog')}@admin.test`
    const g = await directory.createPrincipal({ kind: 'group', name: group, emails: [group], members: [p.id] })
    await directory.createAppPassword(p.id, { label: 'pseudo-app', scopes: ['imap'] })
    const alias = `${unique('pseudoa')}@admin.test`
    await directory.putAlias(alias, [name])
    await page.goto('/admin/?lang=en-XA')
    await page.locator('input[name=username]').fill(OPERATOR.username)
    await page.locator('input[name=password]').fill(OPERATOR.password)
    await page.locator('main.login button[type=submit]').click()
    await expect(page.locator('header.topbar')).toBeVisible()
    const tenants = await directory.tenants()
    const data = [
      ...tenants.flatMap((t) => [t.id, t.name]),
      'imap',
      'IMAP',
      'POP3',
      'SMTP',
      'HTTP',
      'FILES',
      'pseudo-app',
      'acme',
      'Marie Tremblay',
      'admin.test',
      'Acme Inc',
    ]
    for (const route of ['accounts', 'groups', 'aliases', 'tenants', `accounts/${p.id}`, `groups/${g.id}`, 'me']) {
      await page.goto(`/admin/?lang=en-XA#/${route}`)
      await expect(page.locator('#page-title')).toBeVisible()
      await expect(page.getByText('Loading', { exact: false })).toHaveCount(0)
      await page.waitForTimeout(400)
      await expectPseudo(MAIN(page), data)
    }
  })
})

for (const phone of [
  { name: 'iPhone', viewport: { width: 390, height: 844 } },
  { name: 'Android', viewport: { width: 412, height: 915 } },
]) {
  test.describe(`French on ${phone.name} (${phone.viewport.width} px)`, () => {
    test.use({ viewport: phone.viewport, hasTouch: true, isMobile: true })

    const measure = (page: Page) =>
      page.evaluate(() => {
        const clipped = [...document.querySelectorAll<HTMLElement>('button, a.button')]
          .filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden')
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => `${el.textContent?.trim()} (${el.scrollWidth} > ${el.clientWidth})`)
        return { page: document.documentElement.scrollWidth, window: document.documentElement.clientWidth, clipped }
      })

    test('the account screens fit: no sideways scroll, no clipped button', async ({ page }) => {
      const { directory } = await operatorApi()
      const name = `${unique('tel')}@admin.test`
      const p = await directory.createPrincipal({ name, emails: [name], password: 'tel-password-1' })
      const shared = `${unique('telp')}@admin.test`
      const s = await directory.createPrincipal({ kind: 'shared', name: shared, emails: [shared] })
      const group = `${unique('telg')}@admin.test`
      const g = await directory.createPrincipal({ kind: 'list', name: group, emails: [group], members: [p.id] })
      await directory.createAppPassword(p.id, { label: 'Téléphone', scopes: ['imap'] })
      await page.goto('/admin/?lang=fr-CA')
      await page.getByLabel('Nom d’utilisateur ou courriel').fill(OPERATOR.username)
      await page.getByLabel('Mot de passe').fill(OPERATOR.password)
      await page.getByRole('button', { name: 'Se connecter', exact: true }).click()
      await expect(page.getByRole('button', { name: 'Menu' })).toBeVisible()
      const widths: string[] = []
      for (const route of [
        'accounts',
        `accounts/${p.id}`,
        `accounts/${s.id}`,
        'groups',
        `groups/${g.id}`,
        'aliases',
        'tenants',
        'me',
      ]) {
        await page.goto(`/admin/?lang=fr-CA#/${route}`)
        await expect(page.locator('#page-title')).toBeVisible()
        await expect(page.getByText('Chargement', { exact: false })).toHaveCount(0)
        const m = await measure(page)
        widths.push(`${route.split('/')[0]} ${m.page}/${m.window}`)
        expect(m.clipped, route).toEqual([])
        expect(m.page, route).toBeLessThanOrEqual(m.window)
      }
      test.info().annotations.push({ type: 'widths', description: widths.join(', ') })
    })
  })
}
