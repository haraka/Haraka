import { expect, type Page, test } from '@playwright/test'
import { expectFitsWidth, expectNoEnglish, expectPseudo, screenText } from '../../support/screen-text.ts'

/** The filter editor in French and in the pseudo-language. It runs after the English flow and rewrites its script. */

const ALICE = { username: 'alice@suite.test', password: 'alice-dev-password' }

test.describe.configure({ mode: 'serial' })

async function login(page: Page): Promise<void> {
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(ALICE.username)
  await page.getByLabel('Password').fill(ALICE.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

const open = async (page: Page, lang: string): Promise<void> => {
  await page.goto(`/webmail/?lang=${lang}#/settings/filters`)
  await expect(page.locator('.filters')).toBeVisible()
}

/** What the screen said before it was translated; the person's own words (script and folder names) are not here. */
const ENGLISH = [
  'Filters',
  'Rules',
  'Rule \\d',
  'Rule name',
  'Add rule',
  'Add condition',
  'Add action',
  'Save and turn on',
  'Edit as Sieve',
  'Edit',
  'Turn on',
  'Turn off',
  'Delete',
  'Active',
  'Move up',
  'Move down',
  'Remove rule',
  'Remove condition',
  'Remove action',
  'Keep a copy',
  'Stop here',
  'Mark as read',
  'Has an attachment',
  'Other header',
  'Header name',
  'Comparison',
  'Value',
  'contains',
  'Folder',
  'Match',
  'When',
  'No rules yet',
  'Loading',
  'Saving',
  'Deleting',
  'Check',
  'Sieve source',
  'Sieve script',
  'Vacation response',
]
const PEOPLE = ['.scripts td:first-child', '.action select:not(:first-child)', 'textarea']

test('French: scripts, status words, the rule editor and the name a new rule is given', async ({ page }) => {
  await login(page)
  await open(page, 'fr-CA')
  await expect(page.getByRole('heading', { name: 'Filtres' })).toBeVisible()
  const raw = page.getByRole('form', { name: 'Script Sieve' })
  await expect(raw.getByRole('heading')).toHaveText('Script Sieve «\u00a0webmail-filters\u00a0»')
  await expect(raw).toContainText('Ce script n’a pas été créé par l’éditeur de règles.')
  expectNoEnglish(await screenText(page, '.filters', PEOPLE), ENGLISH)

  const table = page.getByRole('table', { name: 'Scripts de filtrage' })
  await expect(table).toContainText('Actif')
  await table.getByRole('button', { name: 'Désactiver' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Désactivation\u00a0: terminée' })).toBeVisible()
  await table.getByRole('button', { name: 'Supprimer' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Suppression\u00a0: terminée' })).toBeVisible()

  const rules = page.getByRole('form', { name: 'Règles de filtrage' })
  await expect(rules.getByText('Aucune règle pour l’instant.')).toBeVisible()
  await rules.getByRole('button', { name: 'Ajouter une règle' }).click()
  const rule = rules.getByRole('group', { name: 'Règle 1' })
  await expect(rule.getByLabel('Nom de la règle')).toHaveValue('Règle 1')
  const folder = rule.getByLabel('Dossier', { exact: true })
  await expect(folder).toHaveValue('INBOX')
  await expect(folder.locator('option:checked')).toHaveText('Boîte de réception')
  await rule.getByLabel('Condition', { exact: true }).selectOption('size')
  await expect(rule.getByLabel('Comparaison')).toBeVisible()
  await rule.getByLabel('Taille en Ko').fill('100')
  await rule.getByRole('button', { name: 'Ajouter une action' }).click()
  await rule.getByLabel('Action', { exact: true }).nth(1).selectOption('redirect')
  await rule.getByLabel('Adresse de transfert').fill('backup@example.net')
  await expect(rule.getByLabel('Conserver une copie')).toBeChecked()
  const texts = await screenText(page, '.filters', PEOPLE)
  expectNoEnglish(texts, ENGLISH)
  for (const french of [
    'Quand',
    'toutes les conditions sont remplies',
    'Contient une pièce jointe',
    'Transférer à',
    'Ko',
  ])
    expect(texts.join('\n')).toContain(french)

  await rules.getByRole('button', { name: 'Enregistrer et activer' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Enregistrement\u00a0: terminé' })).toBeVisible()
  await expect(table).toContainText('Actif')
})

test('a name given in French stays French when the language changes', async ({ page }) => {
  await login(page)
  await open(page, 'en')
  await expect(page.getByRole('group', { name: 'Rule 1' }).getByLabel('Rule name')).toHaveValue('Règle 1')
  await page.getByRole('button', { name: 'Edit as Sieve' }).click()
  await expect(page.getByLabel('Sieve source')).toHaveValue(/# rule \{"name":"Règle 1"/)
})

test('pseudo-language: every text of the editor comes from the catalog', async ({ page }) => {
  await login(page)
  await open(page, 'en-XA')
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA')
  const rules = page.locator('form.card[aria-label^="["]').first()
  await expect(rules).toBeVisible()
  expectPseudo(await screenText(page, '.filters', PEOPLE))
})

test.describe('on a phone, in French', () => {
  test.use({ viewport: { width: 393, height: 852 } })

  test('the editor fits the width and no button is cut', async ({ page }, info) => {
    await login(page)
    await open(page, 'fr-CA')
    await expect(page.getByRole('group', { name: 'Règle 1' })).toBeVisible()
    const { viewport, widest, cutElsewhere } = await expectFitsWidth(page, '.filters')
    info.annotations.push({
      type: 'width',
      description: `page ${widest} px in a ${viewport} px viewport; cut outside: ${cutElsewhere.join(', ') || 'none'}`,
    })
    await page.screenshot({ path: info.outputPath('filters-fr-phone.png'), fullPage: true })
  })
})
