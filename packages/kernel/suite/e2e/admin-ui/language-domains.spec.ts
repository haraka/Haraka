import { expect, type Locator, type Page, type Route, test } from '@playwright/test'
import { ApiClient } from '../../src/admin-ui/api.ts'
import { AuthClient } from '../../src/admin-ui/auth.ts'
import { DirectoryApi } from '../../src/admin-ui/directory.ts'
import { type BlocklistRow, type BlocklistStatus, OnboardApi } from '../../src/admin-ui/onboard.ts'
import { cookieFetch } from '../../test/admin-ui/support/http.ts'
import { ROUTE53_KEY } from '../../test/admin-ui/support/server.ts'
import { OPERATOR, publish, TENANT, TENANT_ADMIN, unique, url, watchErrors } from './support.ts'

// The domain screens in French and in the pseudo-language: domains, DNS, publish, certificates and blocklists.

const NB = '\u00a0'

async function operator() {
  const f = cookieFetch(url())
  const auth = new AuthClient(`${url()}/auth`, f)
  await auth.login(OPERATOR)
  const api = new ApiClient({ base: `${url()}/api/v1`, csrf: auth.csrf, fetch: f })
  return { directory: new DirectoryApi(api), onboard: new OnboardApi(api) }
}

const isLetter = (c: string | undefined): boolean => c !== undefined && c.toLowerCase() !== c.toUpperCase()

/** `word` stands in `text` with no letter beside it (`Domain` is not found in `Domaine`). */
function hasWord(text: string, word: string): boolean {
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1))
    if (!isLetter(text[at - 1]) && !isLetter(text[at + word.length])) return true
  return false
}

/** Every visible text of `scope` and every text attribute, minus brand, data and the server's English. */
async function visibleTexts(scope: Locator, skip: string): Promise<string[]> {
  return scope.evaluateAll((roots, skipSelector) => {
    const keep = (el: Element | null): boolean => {
      if (!el || el.closest(skipSelector)) return false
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
        for (const attr of ['aria-label', 'title', 'placeholder']) {
          const value = el.getAttribute(attr)
          if (value && keep(el)) out.push(value)
        }
      }
    }
    return out
  }, skip)
}

async function expectNoEnglish(scope: Locator, words: readonly string[], skip = 'script, style'): Promise<void> {
  const text = (await visibleTexts(scope, skip)).join('\n')
  for (const word of words) expect(hasWord(text, word), `"${word}" is left on a French screen`).toBe(false)
}

async function signInFrench(page: Page, username: string, password: string): Promise<void> {
  await page.goto('/admin/?lang=fr-CA')
  await page.getByLabel('Nom d’utilisateur ou courriel').fill(username)
  await page.getByLabel('Mot de passe').fill(password)
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Se déconnecter', exact: true })).toBeVisible()
}

const main = (page: Page) => page.locator('main#main')
const h2 = (page: Page, name: string) => page.getByRole('heading', { level: 2, name, exact: true })

test.describe('French: domains and the domain page', () => {
  test('the list, the domain page, its language setting and the DKIM keys', async ({ page }) => {
    const errors = watchErrors(page)
    const { directory } = await operator()
    const domain = `${unique('fr')}.test`
    await directory.putDomain({
      name: domain,
      tenant: null,
      kind: 'local',
      separators: '+',
      maskedEmail: true,
      videoCalls: false,
    })
    await signInFrench(page, OPERATOR.username, OPERATOR.password)

    await page.goto('/admin/?lang=fr-CA#/domains')
    await expect(page.locator('#page-title')).toHaveText('Domaines')
    await expect(page.getByRole('link', { name: 'Ajouter un domaine' })).toBeVisible()
    const list = page.getByRole('table', { name: 'Domaines', exact: true })
    for (const name of ['Domaine', 'Type', 'Locataire', 'DNS', 'Actions'])
      await expect(list.getByRole('columnheader', { name, exact: true })).toBeVisible()
    const row = list.getByRole('row').filter({ hasText: domain })
    await expect(row).toContainText('local')
    await expect(row).toContainText('pas encore vérifié')
    await expect(row.getByRole('link', { name: 'Configurer' })).toBeVisible()
    await row.getByRole('button', { name: 'Supprimer' }).click()
    await expect(row).toContainText(`Supprimer le domaine ${domain}?`)
    await row.getByRole('button', { name: 'Annuler' }).click()
    await expectNoEnglish(main(page), [
      'Domains',
      'Add domain',
      'Setup',
      'Delete',
      'Tenant',
      'Kind',
      'Cancel',
      'Confirm',
    ])

    await page.goto(`/admin/?lang=fr-CA#/domains/${domain}`)
    await expect(page.locator('#page-title')).toHaveText(domain)
    await expect(page.getByRole('link', { name: 'Assistant de configuration' })).toBeVisible()
    await expect(page.getByRole('link', { name: '← Tous les domaines' })).toBeVisible()
    await expect(main(page).locator('.meta-inline')).toContainText(`Locataire${NB}: aucun`)
    for (const title of [
      'Vérification DNS',
      'Sous-adresses',
      'Langue',
      'Adresses masquées',
      'Pages de réservation',
      'Appels vidéo',
      'Fichiers',
      'Clés DKIM',
      'Publier les enregistrements DNS',
      'Enregistrements DNS',
    ])
      await expect(h2(page, title)).toBeVisible()

    await expect(
      page.getByRole('table', { name: 'Enregistrements DNS à publier' }).locator('[data-record=mx]'),
    ).toContainText('Achemine vers ce serveur les courriels du domaine')
    await page.getByRole('button', { name: 'Vérifier le DNS' }).click()
    const check = page.getByRole('table', { name: 'Vérification DNS' })
    await expect(check.locator('[data-check=mx]')).toHaveAttribute('data-status', 'missing')
    await expect(check.locator('[data-check=mx]')).toContainText(
      `Aucun enregistrement MX${NB}: les courriels destinés à ${domain} ne peuvent pas atteindre ce serveur.`,
    )
    await expect(check.locator('[data-check=mx]').getByText('Manquant', { exact: true })).toBeVisible()
    await expect(page.getByRole('status').filter({ hasText: /manquants?/ })).toContainText(/vérifié le 20\d\d-/)
    await expect(page.getByRole('button', { name: 'Revérifier le DNS' })).toBeVisible()

    // the directory replaces the whole domain: the language form sends the rest of it unchanged
    const language = page.getByRole('region', { name: 'Langue', exact: true })
    const picker = language.getByLabel('Langue par défaut')
    await expect(picker.locator('option')).toHaveText(['Valeur par défaut du serveur', 'English', 'Français (Canada)'])
    await picker.selectOption('fr-CA')
    await language.getByRole('button', { name: 'Enregistrer' }).click()
    await expect(
      page.getByRole('status').filter({ hasText: `Langue enregistrée pour le domaine ${domain}` }),
    ).toBeVisible()
    const saved = await directory.domain(domain)
    expect(saved).toMatchObject({ language: 'fr-CA', separators: '+', maskedEmail: true, videoCalls: false })
    await picker.selectOption('')
    await language.getByRole('button', { name: 'Enregistrer' }).click()
    await expect.poll(async () => (await directory.domain(domain)).language).toBeUndefined()
    expect(await directory.domain(domain)).toMatchObject({ separators: '+', maskedEmail: true, videoCalls: false })

    const keys = page.getByRole('region', { name: 'Clés DKIM', exact: true })
    await expect(keys).toContainText(
      `Aucune clé DKIM pour le moment${NB}: le courriel sortant du domaine ${domain} n’est pas signé.`,
    )
    await keys.getByLabel('Algorithme').selectOption('ed25519-sha256')
    await keys.getByRole('button', { name: 'Générer une clé', exact: true }).click()
    const table = keys.getByRole('table', { name: 'Clés DKIM' })
    await expect(table.locator('tbody tr')).toHaveCount(1)
    await expect(table.locator('tr[data-state=active]')).toContainText('active')
    await keys.getByRole('button', { name: 'Générer une nouvelle clé (en attente)' }).click()
    await expect(table.locator('tr[data-state=pending]')).toContainText('en attente')
    await expect(page.getByRole('status').filter({ hasText: /Clé DKIM .* générée \(en attente\)/ })).toBeVisible()
    await expect(table.locator('tr[data-state=pending]').getByRole('button', { name: 'Activer' })).toBeVisible()
    await expect(table.locator('tr[data-state=pending]').getByRole('button', { name: 'Copier' })).toHaveAttribute(
      'aria-label',
      /^Copier\u00a0: enregistrement DKIM /,
    )
    await expectNoEnglish(main(page), [
      'Subaddress',
      'Masked',
      'Booking',
      'Video',
      'Save',
      'Check DNS',
      'Re-check',
      'Generate',
      'Selector',
      'Algorithm',
      'Activate',
      'Setup wizard',
      'All domains',
      'Server default',
      'Records',
      'Publish',
    ])
    expect(errors).toEqual([])
    await directory.deleteDomain(domain)
  })

  test('the setup wizard from the name to the end', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    const errors = watchErrors(page)
    const domain = `${unique('frw')}.test`
    await signInFrench(page, OPERATOR.username, OPERATOR.password)
    await page.goto('/admin/?lang=fr-CA#/domains/new')
    await expect(page.locator('#page-title')).toHaveText('Ajouter un domaine')
    const steps = page.getByRole('list', { name: 'Étapes de la configuration' })
    await expect(steps.locator('li')).toHaveText([
      'Domaine',
      'Clé DKIM',
      'Enregistrements DNS',
      'Vérification DNS',
      'Terminé',
    ])
    await expect(steps.locator('[aria-current=step]')).toHaveText('Domaine')
    await page.getByLabel('Nom de domaine').fill('not a domain')
    await page.getByRole('button', { name: 'Créer le domaine' }).click()
    await expect(page.getByRole('alert')).toHaveText(`«${NB}not a domain${NB}» n’est pas un nom de domaine valide.`)
    await page.getByLabel('Nom de domaine').fill(domain)
    await page.getByRole('button', { name: 'Créer le domaine' }).click()
    await expect(steps.locator('[aria-current=step]')).toHaveText('Clé DKIM')
    await expect(page.locator('#page-title')).toHaveText(`Configuration du domaine ${domain}`)
    await expect(
      page.getByRole('status').filter({ hasText: `Le domaine ${domain} est prêt à être configuré` }),
    ).toBeVisible()
    await page.getByRole('button', { name: `Suivant${NB}: enregistrements DNS` }).click()
    await expect(page.getByRole('alert')).toContainText(
      `Générez d’abord une clé DKIM${NB}: son enregistrement fait partie de ceux à publier.`,
    )
    await page.getByLabel('Algorithme').selectOption('ed25519-sha256')
    await page.getByRole('button', { name: 'Générer une clé DKIM' }).click()
    await expect(page.getByRole('list', { name: 'Clés DKIM' })).toContainText('active')
    await expect(page.getByRole('button', { name: 'Générer une autre clé' })).toBeVisible()
    await expectNoEnglish(main(page), ['Generate', 'Algorithm', 'Next', 'Setup steps', 'Domain name'])
    await page.getByRole('button', { name: `Suivant${NB}: enregistrements DNS` }).click()
    await expect(steps.locator('[aria-current=step]')).toHaveText('Enregistrements DNS')
    const records = page.getByRole('table', { name: 'Enregistrements DNS à publier' })
    for (const name of ['Enregistrement', 'Type', 'Nom', 'Valeur', 'TTL'])
      await expect(records.getByRole('columnheader', { name, exact: true })).toBeVisible()
    await expect(page.getByText(/^\d+ obligatoires?$/)).toBeVisible()
    await expect(page.getByText(/^\d+ facultatifs?$/)).toBeVisible()
    await expect(records.locator('[data-record=mx]').getByRole('button', { name: 'Copier' })).toHaveCount(2)
    await records
      .locator('[data-record=mx]')
      .getByRole('button', { name: `Copier${NB}: valeur de l’enregistrement MX` })
      .click()
    await expect(
      page.getByRole('button', { name: `Copier${NB}: tous les enregistrements sous forme de fichier de zone` }),
    ).toBeVisible()
    await expect(page.getByRole('button', { name: 'Télécharger le fichier de zone' })).toBeVisible()
    await expect(h2(page, 'Publier les enregistrements DNS')).toBeVisible()
    await expectNoEnglish(main(page), ['Required', 'optional', 'Download', 'Copy', 'Back', 'Publish', 'Value', 'Name'])
    await page.getByRole('button', { name: `Suivant${NB}: vérifier le DNS` }).click()
    await expect(steps.locator('[aria-current=step]')).toHaveText('Vérification DNS')
    await expect(page.getByRole('button', { name: 'Terminer quand même' })).toBeVisible()
    await expect(page.getByRole('status').filter({ hasText: 'À examiner' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Revérifier' })).toBeVisible()
    await page.getByRole('button', { name: 'Terminer quand même' }).click()
    await expect(steps.locator('[aria-current=step]')).toHaveText('Terminé')
    await expect(page.getByRole('status').filter({ hasText: `${domain} est configuré.` })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Ajouter des comptes' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Page du domaine' })).toBeVisible()
    expect(errors).toEqual([])
    await (await operator()).directory.deleteDomain(domain)
  })
})

test.describe('French: the DNS banner', () => {
  test.beforeAll(async () => {
    // nothing is published for the tenant's domain: its latest report fails
    await (await operator()).onboard.doctor(TENANT.domain)
  })

  test('a tenant admin: one domain with problems, the way to publish and the check to fix', async ({ page }) => {
    await signInFrench(page, TENANT_ADMIN.username, TENANT_ADMIN.password)
    const banner = page.getByRole('complementary', { name: 'État du DNS' })
    await expect(banner).toHaveClass(/dns-banner-error/)
    await expect(banner).toContainText(
      `Problèmes DNS sur 1 domaine${NB}: des courriels risquent d’être rejetés, de ne pas être livrés ou d’aboutir dans les pourriels.`,
    )
    await expect(banner.getByRole('link', { name: 'Publier les enregistrements' })).toBeVisible()
    await expect(banner.locator(`li[data-domain="${TENANT.domain}"][data-check="mx"]`)).toContainText(
      `${TENANT.domain}${NB}: MX`,
    )
    await expect(banner.locator(`li[data-domain="${TENANT.domain}"][data-check="mx"] .dns-banner-msg`)).toContainText(
      'Aucun enregistrement MX',
    )
    await expectNoEnglish(banner, ['DNS status', 'Publish', 'tenant', 'more', 'No MX record'])
    await banner.locator(`li[data-domain="${TENANT.domain}"][data-check="mx"]`).getByRole('link').click()
    const row = page.getByRole('table', { name: 'Vérification DNS' }).locator('tr[data-check="mx"]')
    await expect(row).toHaveClass(/highlight/)
    await expect(row.getByRole('button', { name: 'Copier' })).toHaveAttribute(
      'aria-label',
      `Copier${NB}: valeur à définir pour MX`,
    )
  })

  test('the operator: the tenant of each domain is named', async ({ page }) => {
    await signInFrench(page, OPERATOR.username, OPERATOR.password)
    const banner = page.getByRole('complementary', { name: 'État du DNS' })
    await expect(banner).toContainText(/Problèmes DNS sur \d+ domaines?/)
    await expect(banner.locator(`li[data-domain="${TENANT.domain}"]`).first()).toContainText(`locataire ${TENANT.id}`)
  })
})

/** A domain at the fake Route 53 with credentials stored. */
async function route53Domain(
  prefix: string,
  stored: boolean,
  conflict = false,
): Promise<{ domain: string; dkim: string }> {
  const domain = `${unique(prefix)}.test`
  const { directory, onboard } = await operator()
  await directory.putDomain({ name: domain, tenant: null, kind: 'local' })
  const key = await onboard.generateDkim(domain, 'ed25519-sha256')
  await publish([
    { name: domain, type: 'SOA', value: 'ns-7.awsdns-07.com hostmaster.example 1 900' },
    { name: domain, type: 'NS', value: 'ns-7.awsdns-07.com' },
  ])
  const sets = conflict ? [{ name: `${domain}.`, type: 'MX', ttl: 300, values: ['5 mx.elsewhere.test.'] }] : []
  const zone = { id: `Z${Date.now().toString(36).toUpperCase()}`, name: domain, sets }
  expect((await fetch(`${url()}/__test/route53`, { method: 'POST', body: JSON.stringify(zone) })).ok).toBe(true)
  // the server keeps one set of Route 53 credentials for every domain at that host: other specs may have saved them
  if (stored) await onboard.saveCredentials(domain, { provider: 'route53', mode: 'keys', ...ROUTE53_KEY })
  else await onboard.removeCredentials(domain).catch(() => undefined)
  return { domain, dkim: key.record.name }
}

test.describe('French: publishing DNS records', () => {
  test('credentials, preview, apply and the wait', async ({ page }) => {
    const errors = watchErrors(page)
    const { domain } = await route53Domain('frp', false, true)
    await signInFrench(page, OPERATOR.username, OPERATOR.password)
    await page.goto(`/admin/?lang=fr-CA#/domains/${domain}`)
    const card = page.getByRole('region', { name: 'Publier les enregistrements DNS', exact: true })
    await expect(card).toContainText(`Votre DNS est hébergé chez Amazon Route 53 (zone ${domain}).`)
    await expect(card.getByText('Accès à Route 53')).toBeVisible()
    await expect(card.getByLabel('Une clé d’accès')).toBeChecked()
    await card.getByText('Politique IAM pour ces identifiants').click()
    await expect(card.locator('pre')).toContainText('route53:ChangeResourceRecordSets')
    await expect(card.getByRole('button', { name: `Copier${NB}: politique IAM` })).toBeVisible()
    await expect(card).toContainText(
      'Les clés sont vérifiées auprès de Route 53, stockées chiffrées et ne sont plus jamais affichées.',
    )
    await expectNoEnglish(card, [
      'Access key',
      'Secret',
      'Hosted zone',
      'Save credentials',
      'never shown',
      'Route 53 access',
    ])
    await card.getByLabel('ID de la clé d’accès').fill(ROUTE53_KEY.accessKeyId)
    await card.getByLabel('Clé d’accès secrète').fill(ROUTE53_KEY.secretAccessKey)
    await card.getByRole('button', { name: 'Enregistrer les identifiants' }).click()
    await expect(card).toContainText('Publication avec la clé d’accès Route 53 AKIA…ITE1.')
    await expect(page.getByRole('status').filter({ hasText: 'Identifiants Amazon Route 53 enregistrés' })).toBeVisible()
    await card.getByRole('button', { name: 'Prévisualiser les modifications' }).click()
    const changes = card.getByRole('table', { name: 'Modifications DNS' })
    for (const name of ['Modification', 'Enregistrement', 'Valeur', 'Raison'])
      await expect(changes.getByRole('columnheader', { name, exact: true })).toBeVisible()
    await expect(changes.locator('tr[data-change="spf"]').getByText('Créer', { exact: true })).toBeVisible()
    const mx = changes.locator('tr[data-change="mx"]')
    await expect(mx).toHaveAttribute('data-kind', 'conflict')
    await expect(mx.getByText('Conflit', { exact: true })).toBeVisible()
    await expect(mx).toContainText(`Les courriels destinés à ${domain} vont maintenant à mx.elsewhere.test.`)
    await expect(mx).toContainText('actuellement')
    const apply = card.getByRole('button', { name: /^Appliquer \d+ modifications?$/ })
    const before = Number((await apply.textContent())?.match(/\d+/)?.[0])
    await mx.getByLabel('Remplacer MX').check()
    await expect(apply).toHaveText(`Appliquer ${before + 1} modifications`)
    await expect(card).toContainText('Seules ces modifications sont écrites')
    await apply.click()
    const wait = page.getByRole('dialog', { name: 'Publication des enregistrements DNS' })
    await expect(wait.locator('tr[data-record="spf"]')).toHaveAttribute('data-state', 'visible')
    await expect(wait.locator('tr[data-record="spf"]')).toContainText('Visible')
    await expect(wait).toContainText('Tous les enregistrements sont publiés et visibles.')
    await expectNoEnglish(wait, ['Published', 'Every record', 'Waiting', 'Close'])
    await wait.getByRole('button', { name: 'Terminé' }).click()
    await expect(wait).toBeHidden()
    await card.getByRole('button', { name: 'Prévisualiser les modifications' }).click()
    await expect(changes.locator('tr[data-change="spf"]')).toHaveAttribute('data-kind', 'unchanged')
    await expect(changes.locator('tr[data-change="spf"]').getByText('Inchangé', { exact: true })).toBeVisible()
    await card.getByRole('button', { name: 'Oublier' }).click()
    await expect(card).toContainText('Oublier ces identifiants?')
    await card.getByRole('button', { name: 'Annuler' }).click()
    expect(errors).toEqual([])
  })

  test('a late wait names the records and counts the minutes the caches may hold', async ({ page }) => {
    const { domain, dkim } = await route53Domain('frl', true)
    const hold = async (names: string[]) =>
      expect((await fetch(`${url()}/__test/dns/hold`, { method: 'POST', body: JSON.stringify({ names }) })).ok).toBe(
        true,
      )
    await hold([domain, dkim])
    try {
      await page.clock.install({ time: Date.UTC(2026, 11, 9, 19) })
      await signInFrench(page, OPERATOR.username, OPERATOR.password)
      await expect(page.locator('#page-title')).toBeVisible()
      await page.goto(`/admin/?lang=fr-CA#/domains/${domain}/publish`)
      const card = page.getByRole('region', { name: 'Publier les enregistrements DNS', exact: true })
      await card.getByRole('button', { name: 'Prévisualiser les modifications' }).click()
      await card.getByRole('button', { name: /^Appliquer \d+ modifications?$/ }).click()
      const wait = page.getByRole('dialog', { name: 'Publication des enregistrements DNS' })
      await expect(wait.locator('tr[data-record="spf"]')).toHaveAttribute('data-state', 'published')
      await expect(wait.locator('tr[data-record="spf"]')).toContainText('Publié')
      await page.clock.fastForward('05:01')
      const late = wait.getByRole('alert')
      await expect(late).toContainText(`Pas encore visible${NB}: MX, SPF, DKIM`)
      await expect(late).toContainText('les caches DNS peuvent conserver l’ancienne réponse jusqu’à 15 minutes')
      await expect(wait.getByRole('button', { name: 'Attendre 5 minutes de plus' })).toBeVisible()
      await wait.getByRole('button', { name: 'Fermer' }).click()
      await expect(wait).toBeHidden()
    } finally {
      await fetch(`${url()}/__test/dns/hold`, { method: 'DELETE' })
    }
  })

  test('a host without an API: its link in the sentence, then the zone file', async ({ page }) => {
    const domain = `${unique('frg')}.test`
    await (await operator()).directory.putDomain({ name: domain, tenant: null, kind: 'local' })
    await publish([
      { name: domain, type: 'SOA', value: 'ns01.domaincontrol.com hostmaster.example 1 300' },
      { name: domain, type: 'NS', value: 'ns01.domaincontrol.com' },
    ])
    await signInFrench(page, OPERATOR.username, OPERATOR.password)
    await page.goto(`/admin/?lang=fr-CA#/domains/${domain}/publish`)
    const card = page.getByRole('region', { name: 'Publier les enregistrements DNS', exact: true })
    await expect(card).toContainText('Votre DNS est hébergé chez GoDaddy')
    await expect(card).toContainText(
      `Ajoutez les enregistrements ci-dessous chez GoDaddy${NB}: copiez chaque valeur, ou téléchargez-les sous forme de fichier de zone à importer.`,
    )
    await expect(card.getByRole('link', { name: 'GoDaddy' })).toHaveAttribute('href', /godaddy\.com/)
    const unknown = `${unique('fru')}.test`
    await (await operator()).directory.putDomain({ name: unknown, tenant: null, kind: 'local' })
    await page.goto(`/admin/?lang=fr-CA#/domains/${unknown}/publish`)
    await expect(page.getByRole('region', { name: 'Publier les enregistrements DNS', exact: true })).toContainText(
      `Aucune zone DNS ne répond pour ${unknown}${NB}: vérifiez que le domaine est enregistré et qu’il a des serveurs de noms.`,
    )
  })
})

test.describe('French: certificates', () => {
  test('the cards, the table headers and an order that is refused', async ({ page }) => {
    const errors = watchErrors(page)
    await signInFrench(page, OPERATOR.username, OPERATOR.password)
    await page.goto('/admin/?lang=fr-CA#/certificates')
    await expect(page.locator('#page-title')).toHaveText('Certificats')
    for (const title of ['Installés', 'Commandes ACME', 'Commander un certificat (ACME HTTP-01)'])
      await expect(h2(page, title)).toBeVisible()
    await expect(page.getByText('Aucun certificat émis par l’API d’administration.')).toBeVisible()
    await expect(page.getByText('Les écouteurs utilisent les fichiers de tls.ini.')).toBeVisible()
    await expect(page.getByText('Aucune commande.')).toBeVisible()
    await page.getByLabel('Noms d’hôte (séparés par des espaces ou des virgules)').fill('not a host')
    await page.getByRole('button', { name: 'Commander le certificat' }).click()
    await expect(page.getByRole('alert')).toHaveText(`Noms d’hôte non valides${NB}: not, a, host`)
    await page.getByLabel('Noms d’hôte (séparés par des espaces ou des virgules)').fill('mail.example.test')
    await page.getByRole('button', { name: 'Commander le certificat' }).click()
    await expect(page.getByRole('alert')).toContainText('ACME')
    await expectNoEnglish(main(page), ['Installed', 'orders', 'Order', 'Host names', 'Certificates', 'No orders'])
    expect(errors).toEqual([])
  })
})

// The suite's server declares documentation addresses only, which are never checked: the blocklist API is answered
// here, the rest of the page by the real server.
const row = (r: Partial<BlocklistRow> & Pick<BlocklistRow, 'address' | 'list' | 'status'>): BlocklistRow => ({
  answers: [],
  meanings: [],
  unchecked: null,
  checkedAt: '2026-12-16T09:00:00.000Z',
  listedSince: null,
  mutedUntil: null,
  delist: null,
  ...r,
})
const ZEN = 'https://check.spamhaus.org/'
const listed = (): BlocklistStatus => ({
  enabled: true,
  dqs: false,
  addresses: ['8.8.8.8', '2a00:1450::1', '9.9.9.9'],
  skipped: [{ value: '10.0.0.1', reason: 'not public' }],
  more: 0,
  lists: [
    { zone: 'zen.spamhaus.org', ipv4: true, ipv6: true, delist: ZEN },
    { zone: 'bl.spamcop.net', ipv4: true, ipv6: false, delist: 'https://www.spamcop.net/bl.shtml' },
  ],
  results: [
    row({
      address: '8.8.8.8',
      list: 'zen.spamhaus.org',
      status: 'listed',
      answers: ['127.0.0.2'],
      meanings: ['SBL: a spam source or spam operation'],
      meaningTexts: [{ code: 'dnsbl.meaning.spamhaus-sbl', params: {} }],
      listedSince: '2026-12-16T09:00:00.000Z',
      delist: ZEN,
    }),
    row({ address: '8.8.8.8', list: 'bl.spamcop.net', status: 'clean' }),
    row({ address: '2a00:1450::1', list: 'zen.spamhaus.org', status: 'clean', delist: ZEN }),
    row({
      address: '9.9.9.9',
      list: 'zen.spamhaus.org',
      status: 'unknown',
      unchecked: 'the list refused the query: it came through a public or open resolver',
      uncheckedText: { code: 'dnsbl.unchecked.refused-open-resolver', params: {} },
      delist: ZEN,
    }),
    row({ address: '9.9.9.9', list: 'bl.spamcop.net', status: 'clean' }),
  ],
  checkedAt: '2026-12-16T09:00:00.000Z',
})

/** Serves the blocklist API from `initial`; PUT mutes, DELETE unmutes, POST is refused as too soon. */
async function serveBlocklists(page: Page, initial: BlocklistStatus): Promise<void> {
  let state = initial
  const json = (route: Route, body: unknown) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  const alerting = () => state.results.filter((r) => r.status === 'listed' && r.mutedUntil === null).length
  await page.route('**/api/v1/onboard/blocklists**', async (route) => {
    const req = route.request()
    if (req.method() === 'GET') return json(route, state)
    if (req.method() === 'POST')
      return route.fulfill({
        status: 429,
        contentType: 'application/problem+json',
        headers: { 'retry-after': '42' },
        body: JSON.stringify({ type: 'rate-limited', title: 'rate-limited', detail: 'checked moments ago' }),
      })
    if (req.method() === 'PUT') {
      const { address, list, days } = req.postDataJSON() as { address: string; list: string; days: number }
      const until = new Date(Date.parse('2026-12-16T09:00:00.000Z') + days * 86_400_000).toISOString()
      state = {
        ...state,
        results: state.results.map((r) => (r.address === address && r.list === list ? { ...r, mutedUntil: until } : r)),
      }
      return json(route, state)
    }
    state = { ...state, results: state.results.map((r) => ({ ...r, mutedUntil: null })) }
    return route.fulfill({ status: 204 })
  })
  await page.route('**/api/v1/todo', async (route) => {
    try {
      const counts = (await (await route.fetch()).json()) as { total: number }
      return await json(route, { ...counts, blocklists: alerting(), total: counts.total + alerting() })
    } catch {
      // the page moved on while the real answer was read
      return route.abort()
    }
  })
}

test.describe('French: blocklists', () => {
  test('the banner and the card, muting and unmuting, and a check refused as too soon', async ({ page }) => {
    const errors = watchErrors(page)
    await serveBlocklists(page, listed())
    await signInFrench(page, OPERATOR.username, OPERATOR.password)
    const banner = page.getByRole('complementary', { name: 'État des listes de blocage' })
    await expect(banner).toHaveClass(/dns-banner-error/)
    await expect(banner).toContainText(
      `Une adresse d’envoi de ce serveur figure sur une liste de blocage DNS${NB}: les serveurs qui l’utilisent rejettent le courriel ou le classent comme pourriel.`,
    )
    await expect(banner).toContainText('8.8.8.8 sur zen.spamhaus.org')
    await expect(banner).toContainText(`127.0.0.2 (SBL${NB}: une source de pourriels ou une activité de pollupostage)`)
    await expect(banner.getByRole('link', { name: 'Demander le retrait' })).toHaveAttribute('href', ZEN)
    await banner.getByRole('link', { name: 'Voir les listes de blocage' }).click()
    const card = page.getByRole('region', { name: 'Listes de blocage', exact: true })
    await expect(card).toContainText('sont vérifiées chaque jour sur des listes de blocage DNS')
    await expect(card).toContainText(`Dernière vérification${NB}: 2026-12-16 09 h 00 UTC`)
    await expect(card).toContainText(`Non vérifiées${NB}: 10.0.0.1 (n’est pas une adresse publique)`)
    const table = card.getByRole('table', { name: 'Inscriptions aux listes de blocage' })
    for (const name of ['Adresse', 'Liste', 'État', 'Réponse', 'Actions'])
      await expect(table.getByRole('columnheader', { name, exact: true })).toBeVisible()
    const first = table.locator('tr[data-address="8.8.8.8"][data-list="zen.spamhaus.org"]')
    await expect(first.getByText('Inscrit', { exact: true })).toBeVisible()
    await expect(first).toContainText('depuis le 2026-12-16 09 h 00 UTC')
    await expect(table.locator('th[scope=rowgroup]').first()).toContainText('absente de 1 autre liste')
    await expect(
      table.locator('tr[data-address="9.9.9.9"]').getByText('Vérification impossible', { exact: true }),
    ).toBeVisible()
    await expect(table.locator('tr[data-address="9.9.9.9"]')).toContainText(
      `Dernière vérification${NB}: la liste a refusé la requête${NB}: elle est passée par un résolveur public ou ouvert`,
    )
    await expect(card.locator('li[data-address="2a00:1450::1"]')).toContainText(`2a00:1450::1${NB}: absente de 1 liste`)
    await expect(card.locator('[data-note=spamhaus]')).toContainText(`«${NB}vérification impossible${NB}»`)
    await expectNoEnglish(
      card,
      [
        'Listed',
        'Muted',
        'Mute',
        'Ask for',
        'Unmute',
        'Check now',
        'Not checked',
        'sending address',
        'blocklist',
        'Answer',
      ],
      'script, style, code',
    )

    await first
      .getByLabel('Mettre en sourdine 8.8.8.8 sur zen.spamhaus.org pendant')
      .selectOption({ label: '1 semaine' })
    await expect(first.getByText('En sourdine jusqu’au 2026-12-23 09 h 00 UTC')).toBeVisible()
    await expect(
      page.getByRole('status').filter({ hasText: 'Alerte mise en sourdine pour 8.8.8.8 sur zen.spamhaus.org' }),
    ).toBeVisible()
    await expect(banner).toBeHidden()
    await first.getByRole('button', { name: 'Réactiver' }).click()
    await expect(
      page.getByRole('status').filter({ hasText: 'Alerte réactivée pour 8.8.8.8 sur zen.spamhaus.org' }),
    ).toBeVisible()
    await card.getByRole('button', { name: 'Vérifier maintenant' }).click()
    await expect(card.getByRole('alert')).toContainText('Trop de requêtes. Patientez un instant, puis réessayez.')
    expect(errors.filter((e) => !/status of 429/.test(e))).toEqual([])
  })
})

const PSEUDO = /^\[.+\]$/
/** Protocol names and example values that no catalog holds. */
const TOKEN =
  /^(?:(?:MX|A|AAAA|SPF|DKIM|DMARC|MTA-STS|TLS-RPT|Autoconfig|Autodiscover|SRV|TLSA)(?: \(.*\))?|RSA \(rsa-sha256\)|Ed25519 \(ed25519-sha256\)|(?:rsa|ed25519)-sha256|(?:txt|well-known) \(.*\)|Amazon Route 53|Z[0-9A-Z]+|[a-z0-9.-]+\.[a-z]+(?: [a-z0-9.-]+\.[a-z]+)*)$/
const ACCENTED = /[\u00c0-\u024f]/
/** A message with an element inside reaches the page in pieces: the first starts the brackets, the last ends them. */
const isPseudo = (text: string): boolean =>
  PSEUDO.test(text) || text.startsWith('[') || text.endsWith(']') || ACCENTED.test(text)
const DATA = '.mono, code, .meta-inline strong'

async function expectPseudo(scope: Locator, skip = DATA): Promise<number> {
  const texts = await visibleTexts(scope, `script, style, ${skip}`)
  const bare = texts.filter((t) => /\p{L}/u.test(t) && !TOKEN.test(t) && !isPseudo(t))
  expect(bare, 'text that is not a catalog message').toEqual([])
  return texts.length
}

async function signInPseudo(page: Page): Promise<void> {
  await page.goto('/admin/?lang=en-XA')
  await page.locator('input[name=username]').fill(OPERATOR.username)
  await page.locator('input[name=password]').fill(OPERATOR.password)
  await page.locator('main.login button[type=submit]').click()
  await expect(page.locator('header.topbar')).toBeVisible()
}

test.describe('the pseudo-language on the domain screens', () => {
  test('the list, a domain page, the setup wizard and the publish card', async ({ page }) => {
    const { directory, onboard } = await operator()
    const domain = `${unique('xa')}.test`
    await directory.putDomain({ name: domain, tenant: null, kind: 'local' })
    await onboard.generateDkim(domain, 'ed25519-sha256')
    const { domain: aws } = await route53Domain('xap', false)
    await signInPseudo(page)

    await page.goto('/admin/?lang=en-XA#/domains')
    await expect(page.locator('tr', { hasText: domain })).toBeVisible()
    expect(await expectPseudo(main(page), `${DATA}, td:nth-child(3)`)).toBeGreaterThan(15)

    await page.goto(`/admin/?lang=en-XA#/domains/${domain}`)
    await expect(page.locator('section.card').first()).toBeVisible()
    await page.locator('section.card button').first().click()
    await expect(page.getByRole('table').first()).toBeVisible()
    expect(await expectPseudo(main(page))).toBeGreaterThan(40)

    await page.goto(`/admin/?lang=en-XA#/domains/${aws}`)
    await expect(page.locator('form.form input[name=accessKeyId]')).toBeVisible()
    expect(
      await expectPseudo(page.locator('section.card', { has: page.locator('input[name=accessKeyId]') })),
    ).toBeGreaterThan(8)

    await page.goto('/admin/?lang=en-XA#/domains/new')
    await expect(page.locator('input[name=name]')).toBeVisible()
    expect(await expectPseudo(main(page))).toBeGreaterThan(5)
    await page.locator('input[name=name]').fill(`${unique('xaw')}.test`)
    await page.locator('main button.primary[type=submit]').click()
    await expect(page.locator('ol.steps li.current')).toBeVisible()
    expect(await expectPseudo(main(page))).toBeGreaterThan(10)
  })

  test('certificates and blocklists', async ({ page }) => {
    await serveBlocklists(page, listed())
    await signInPseudo(page)
    await page.goto('/admin/?lang=en-XA#/certificates')
    await expect(page.locator('input[name=names]')).toBeVisible()
    expect(await expectPseudo(main(page))).toBeGreaterThan(15)
    await page.goto('/admin/?lang=en-XA#/domains')
    await expect(page.locator('tr[data-address="8.8.8.8"]').first()).toBeVisible()
    expect(await expectPseudo(page.locator('aside.dns-banner-error[aria-label^="["]'))).toBeGreaterThan(3)
    expect(
      await expectPseudo(
        page.locator('section.card', { has: page.locator('[data-address]') }),
        `${DATA}, td:nth-child(3)`,
      ),
    ).toBeGreaterThan(10)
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
        const clipped = [...document.querySelectorAll<HTMLElement>('button, a.button')]
          .filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden')
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => `${el.textContent?.trim()} (${el.scrollWidth} > ${el.clientWidth})`)
        return { page: document.documentElement.scrollWidth, window: document.documentElement.clientWidth, clipped }
      })

    test('the domain screens fit: no sideways scroll, no clipped button', async ({ page }) => {
      await serveBlocklists(page, listed())
      const { directory, onboard } = await operator()
      const domain = `${unique('frm')}.test`
      await directory.putDomain({ name: domain, tenant: null, kind: 'local' })
      await onboard.generateDkim(domain, 'ed25519-sha256')
      await onboard.generateDkim(domain, 'ed25519-sha256')
      await signInFrench(page, OPERATOR.username, OPERATOR.password)
      const widths: string[] = []
      const fits = async (name: string, ready: Locator) => {
        await expect(ready).toBeVisible()
        const m = await measure(page)
        widths.push(`${name} ${m.page}/${m.window}`)
        expect(m.clipped, name).toEqual([])
        expect(m.page, name).toBeLessThanOrEqual(m.window)
      }
      await page.goto('/admin/?lang=fr-CA#/domains')
      await fits('list', page.getByRole('link', { name: 'Ajouter un domaine' }))
      await expect(page.locator('tr[data-address="8.8.8.8"]').first()).toBeVisible()
      await fits('list with blocklists', page.getByRole('region', { name: 'Listes de blocage', exact: true }))
      await page.goto(`/admin/?lang=fr-CA#/domains/${domain}`)
      await page.getByRole('button', { name: 'Vérifier le DNS' }).click()
      await fits('domain', page.getByRole('table', { name: 'Vérification DNS' }))
      await page.goto('/admin/?lang=fr-CA#/domains/new')
      await fits('wizard', page.getByRole('button', { name: 'Créer le domaine' }))
      await page.goto(`/admin/?lang=fr-CA#/domains/${domain}/setup`)
      await page.getByRole('button', { name: `Suivant${NB}: enregistrements DNS` }).click()
      await fits('wizard records', page.getByRole('button', { name: `Suivant${NB}: vérifier le DNS` }))
      await page.getByRole('button', { name: `Suivant${NB}: vérifier le DNS` }).click()
      await fits('wizard check', page.getByRole('button', { name: 'Terminer quand même' }))
      await page.goto('/admin/?lang=fr-CA#/certificates')
      await fits('certificates', page.getByRole('button', { name: 'Commander le certificat' }))
      test.info().annotations.push({ type: 'widths', description: widths.join(', ') })
    })

    test('the publish card with credentials and the DNS banner fit', async ({ page }) => {
      const { domain } = await route53Domain('frmp', true)
      await signInFrench(page, OPERATOR.username, OPERATOR.password)
      await page.goto(`/admin/?lang=fr-CA#/domains/${domain}/publish`)
      const card = page.getByRole('region', { name: 'Publier les enregistrements DNS', exact: true })
      await card.getByRole('button', { name: 'Prévisualiser les modifications' }).click()
      await expect(card.getByRole('button', { name: /^Appliquer \d+ modifications?$/ })).toBeVisible()
      const m = await measure(page)
      test.info().annotations.push({ type: 'widths', description: `publish ${m.page}/${m.window}` })
      expect(m.clipped).toEqual([])
      expect(m.page).toBeLessThanOrEqual(m.window)
    })
  })
}
