import path from 'node:path'
import { expect, type Page, test } from '@playwright/test'
import { expectFitsWidth, expectNoEnglish, expectPseudo, screenText } from '../../support/screen-text.ts'
import { ALICE } from './global-setup.ts'

/** S/MIME in French and in the pseudo-language: Settings, the compose options, the reader's banner, the unlock dialog. */

test.use({ serviceWorkers: 'block' })

const file = (name: string) => path.join(process.env.WEBMAIL_SMIME_DIR as string, name)
const rows = (page: Page) => page.locator('.row:not(.placeholder)')

const ENGLISH = [
  'Your certificates',
  'None yet',
  'Import a certificate',
  'File password',
  'Passphrase',
  'Import',
  'Lock',
  'Unlock',
  'Other people',
  'Collected from',
  'Trust a certificate',
  'Certificate to trust',
  'Trusted',
  'Remove',
  'issued by',
  'until',
  'expired',
  'Sign and encrypt',
  'private key',
]
/** The name or address a certificate carries is the issuer's own word. */
const PEOPLE = ['.cert-row strong']

async function signIn(page: Page): Promise<void> {
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(ALICE.username)
  await page.getByLabel('Password').fill(ALICE.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

test('French: set up, sign and encrypt, read, unlock; then the pseudo-language and a phone', async ({ page }, info) => {
  test.setTimeout(150_000)
  await signIn(page)

  await test.step('Settings → S/MIME', async () => {
    await page.goto('/webmail/?lang=fr-CA#/settings/smime')
    await expect(page.getByRole('heading', { name: 'S/MIME', level: 2 })).toBeVisible()
    await expect(page.getByText('Signez et chiffrez vos courriels avec votre certificat.')).toBeVisible()
    await expect(page.getByRole('region', { name: 'Vos certificats' })).toContainText(
      'Aucun certificat pour l’instant.',
    )
    await page.getByLabel('Certificat à approuver').setInputFiles(file('root.pem'))
    await expect(page.getByText('Confiance accordée à 1 certificat')).toBeVisible()
    const others = page.getByRole('region', { name: 'Autres certificats' })
    await expect(others).toContainText('Test S/MIME Root')
    await expect(others.locator('.chip')).toHaveText('Approuvé')
    await expect(others).toContainText(/émis par .+ · jusqu’au \d{4}-\d{2}-\d{2}/)

    const form = page.getByRole('form', { name: 'Importer un certificat' })
    await form.getByRole('button', { name: 'Importer' }).click()
    await expect(form).toContainText('Choisissez un fichier .p12 ou .pfx')
    await form.getByLabel('Fichier', { exact: true }).setInputFiles(file('alice.p12'))
    await form.getByLabel('Mot de passe du fichier').fill('p12-pass')
    await form.getByLabel('Phrase de passe pour ce navigateur').fill('alice passphrase')
    await form.getByRole('button', { name: 'Importer' }).click()
    await expect(form).toContainText(`Certificat importé pour ${ALICE.username}`)
    await expect(page.getByRole('region', { name: 'Vos certificats' })).toContainText(ALICE.username)
    expectNoEnglish(await screenText(page, '.smime-settings', PEOPLE), ENGLISH)
  })

  await test.step('compose: sign and encrypt to oneself', async () => {
    await page.goto('/webmail/?lang=fr-CA#/')
    await page.keyboard.press('c')
    const compose = page.locator('section.compose')
    const from = compose.locator('.compose-fields select').first()
    if (await from.isVisible()) {
      const own = from
        .locator('option')
        .filter({ hasText: ALICE.username })
        .filter({ hasNotText: 'postmaster' })
        .filter({ hasNotText: '(shared)' })
        .first()
      await from.selectOption((await own.getAttribute('value')) as string)
    }
    await compose.locator('input[name=to]').fill(ALICE.username)
    await compose.locator('input[name=subject]').fill('Message chiffré')
    await compose.locator('textarea.compose-body').fill('Le secret est 42')
    const options = compose.locator('.smime-options')
    await expect(options).toContainText('Signer')
    await options.getByRole('checkbox', { name: 'Signer' }).check()
    await options.getByRole('checkbox', { name: 'Chiffrer' }).check()
    await expect(options.locator('.smime-missing')).toHaveCount(0)
    await compose.locator('.compose-foot .split-btn > button.primary').first().click()
    await expect(rows(page).filter({ hasText: 'Message chiffré' })).toHaveCount(1, { timeout: 30_000 })
  })

  await test.step('the reader: the banner and its details', async () => {
    await rows(page).filter({ hasText: 'Message chiffré' }).click()
    const banner = page.locator('.message.expanded .smime-banner')
    await expect(banner).toContainText('Chiffré')
    await expect(banner).toContainText(`Signé par alice <${ALICE.username}>`)
    await expect(banner).toHaveClass(/good/)
    await expect(page.locator('.message.expanded .plain-body')).toContainText('Le secret est 42')
    await banner.getByRole('button', { name: 'Détails' }).click()
    const details = banner.locator('.smime-details')
    await expect(details).toContainText('Émis par')
    await expect(details).toContainText(/Validité\s*Du .+ au .+/)
    await expect(details).toContainText('Signé (selon l’horloge du signataire)')
    await banner.getByRole('button', { name: 'Masquer' }).click()
  })

  await test.step('a new page: the key is locked until the passphrase is given', async () => {
    await page.reload()
    await expect(page.locator('.app[data-status=ready]')).toBeAttached()
    const banner = page.locator('.message.expanded .smime-banner')
    await expect(banner).toContainText('Chiffré', { timeout: 30_000 })
    await banner.getByRole('button', { name: 'Déverrouiller pour lire' }).click()
    const dialog = page.getByRole('dialog', { name: 'Déverrouiller votre clé S/MIME' })
    await expect(dialog).toContainText('Votre clé privée est stockée dans ce navigateur')
    await dialog.getByLabel('Phrase de passe').fill('wrong')
    await dialog.getByRole('button', { name: 'Déverrouiller' }).click()
    await expect(dialog.getByRole('alert')).toHaveText('Phrase de passe incorrecte')
    await dialog.getByLabel('Phrase de passe').fill('alice passphrase')
    await dialog.getByRole('button', { name: 'Déverrouiller' }).click()
    await expect(banner).toContainText(`Signé par alice <${ALICE.username}>`)
    await expect(page.locator('.message.expanded .plain-body')).toContainText('Le secret est 42')
  })

  await test.step('pseudo-language', async () => {
    await page.goto('/webmail/?lang=en-XA#/settings/smime')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA')
    await expect(page.locator('.cert-row').nth(1)).toBeVisible()
    expectPseudo(await screenText(page, '.smime-settings', PEOPLE), ['S/MIME'])
  })

  await test.step('a phone, in French', async () => {
    await page.setViewportSize({ width: 393, height: 852 })
    await page.goto('/webmail/?lang=fr-CA#/settings/smime')
    await expect(page.getByRole('region', { name: 'Vos certificats' })).toBeVisible()
    const { viewport, widest, cutElsewhere } = await expectFitsWidth(page, '.smime-settings')
    info.annotations.push({
      type: 'width',
      description: `page ${widest} px in a ${viewport} px viewport; cut outside: ${cutElsewhere.join(', ') || 'none'}`,
    })
    await page.screenshot({ path: info.outputPath('smime-fr-phone.png'), fullPage: true })
  })

  await test.step('the suites after this one count the inbox', async () => {
    await page.setViewportSize({ width: 1400, height: 900 })
    await page.goto('/webmail/#/')
    await rows(page).filter({ hasText: 'Message chiffré' }).click()
    await page.keyboard.press('#')
    await expect(rows(page).filter({ hasText: 'Message chiffré' })).toHaveCount(0)
  })
})
