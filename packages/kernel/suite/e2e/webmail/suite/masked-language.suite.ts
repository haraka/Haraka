import { expect, type Page, test } from '@playwright/test'
import { suiteLogin } from '../phone.ts'
import { answerConfirm } from '../dialog.ts'
import { expectFitsWidth, expectNoEnglish, expectPseudo, screenText } from '../../support/screen-text.ts'
import { ALICE } from './global-setup.ts'

/** Settings → Masked addresses in French and in the pseudo-language. */

test.use({ serviceWorkers: 'block' })
test.describe.configure({ mode: 'serial' })

const ENGLISH = [
  'Masked addresses',
  'New masked address',
  'Label',
  'What it is for',
  'Create',
  'Copy',
  'Enabled',
  'Disabled',
  'Enable',
  'Disable',
  'Delete',
  'Deleted',
  'Pending',
  'Created',
  'last message',
  'no mail yet',
  'No masked addresses',
  'mail goes to',
]
/** The address the server made and the label typed in the form are the person's own. */
const PEOPLE = ['.masked-meta strong']
/** The settings pane; the shell around it belongs to other screens. */
const SCREEN = 'div:has(> form.masked-new)'

async function open(page: Page, browserName: string, lang: string): Promise<void> {
  await suiteLogin(page, browserName, ALICE)
  await page.goto(`/webmail/?lang=${lang}#/settings/masked`)
  await expect(page.locator('.masked-new')).toBeVisible()
}

test('French: create, disable, enable and delete an address', async ({ page, browserName }) => {
  await open(page, browserName, 'fr-CA')
  await expect(page.getByRole('heading', { name: 'Adresses masquées' })).toBeVisible()
  const form = page.getByRole('form', { name: 'Nouvelle adresse masquée' })
  await form.getByLabel('Étiquette').fill('Boutique')
  await expect(form.getByLabel('Étiquette')).toHaveAttribute('placeholder', 'À quoi elle sert')
  await form.getByRole('button', { name: 'Créer' }).click()
  const row = page.locator('.masked-row').filter({ hasText: 'Boutique' })
  await expect(row).toContainText('Activée')
  await expect(row).toContainText(/Créée\u00a0: \d{1,2} h \d{2} · aucun courriel pour l’instant/)
  await row.getByRole('button', { name: 'Désactiver' }).click()
  await expect(row).toContainText('Désactivée\u00a0: les courriels vont dans la corbeille')
  await row.getByRole('button', { name: 'Activer' }).click()
  await expect(row).toContainText('Activée')
  expectNoEnglish(await screenText(page, SCREEN, PEOPLE), ENGLISH)

  await row.getByRole('button', { name: 'Supprimer' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading')).toHaveText(/^Supprimer [^\s]+@suite\.test\?$/)
  await expect(dialog).toContainText('Les courriels envoyés à cette adresse seront refusés.')
  await answerConfirm(page, 'Supprimer')
  await expect(row).toContainText('Supprimée\u00a0: les courriels sont refusés')
})

test('pseudo-language: every text comes from the catalog', async ({ page, browserName }) => {
  await open(page, browserName, 'en-XA')
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA')
  expectPseudo(await screenText(page, SCREEN, PEOPLE))
})

test.describe('on a phone, in French', () => {
  test.use({ viewport: { width: 393, height: 852 } })

  test('the list fits the width and no button is cut', async ({ page, browserName }, info) => {
    await open(page, browserName, 'fr-CA')
    await expect(page.locator('.masked-row').first()).toBeVisible()
    const { viewport, widest, cutElsewhere } = await expectFitsWidth(page, SCREEN)
    info.annotations.push({
      type: 'width',
      description: `page ${widest} px in a ${viewport} px viewport; cut outside: ${cutElsewhere.join(', ') || 'none'}`,
    })
    await page.screenshot({ path: info.outputPath('masked-fr-phone.png'), fullPage: true })
  })
})
