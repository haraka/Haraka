import { expect, importOwn, P12_PASSWORD, signIn, smimeFile, test, userOf } from './support.ts'

const tab = (page: import('@playwright/test').Page) => page.locator('.settings-tabs')
const yours = (page: import('@playwright/test').Page) => page.getByRole('region', { name: 'Your certificates' })
const others = (page: import('@playwright/test').Page) => page.getByRole('region', { name: 'Other certificates' })
const importForm = (page: import('@playwright/test').Page) => page.getByRole('form', { name: 'Import a certificate' })

async function chooseAndImport(
  page: import('@playwright/test').Page,
  file: string,
  password = P12_PASSWORD,
  passphrase = 'a passphrase',
): Promise<void> {
  const form = importForm(page)
  await form.getByLabel('File', { exact: true }).setInputFiles(smimeFile(file))
  await form.getByLabel('File password').fill(password)
  await form.getByLabel('Passphrase for this browser').fill(passphrase)
  await form.getByRole('button', { name: 'Import' }).click()
}

test.describe('Settings → S/MIME', () => {
  test('WM-SMI-001: the tab, its intro and its two regions', async ({ page, browserName }) => {
    await signIn(page, browserName, userOf('s01'), '#/settings/identities')
    await tab(page).getByRole('button', { name: 'S/MIME' }).click()
    await expect(page).toHaveURL(/#\/settings\/smime$/)
    await expect(page.getByRole('heading', { name: 'S/MIME', level: 2 })).toBeVisible()
    await expect(
      page.getByText(
        'Sign and encrypt mail with your certificate. Your private key stays in this browser, locked with your passphrase; it is never sent to the server. Import it on each browser you use.',
      ),
    ).toBeVisible()
    await expect(yours(page)).toContainText('None yet.')
    await expect(others(page)).toBeVisible()
  })

  test('WM-SMI-002: without S/MIME the tab is not offered and the route shows Identities', async ({ page }) => {
    const fake = process.env.AUDIT_FAKE_URL
    await page.goto(`${fake}/webmail/`)
    await page.getByLabel('Email address').fill('alice@example.com')
    await page.getByLabel('Password').fill('alice-password')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.locator('.app[data-status=ready]')).toBeAttached()
    await page.goto(`${fake}/webmail/#/settings/smime`)
    await expect(tab(page).getByRole('button', { name: 'Identities' })).toHaveClass(/current/)
    await expect(tab(page).getByRole('button', { name: 'S/MIME' })).toHaveCount(0)
    await expect(page.getByText('S/MIME is not enabled on this server.')).toHaveCount(0)
  })

  test('WM-SMI-003: import a certificate and key', async ({ page, browserName }) => {
    await signIn(page, browserName, userOf('s03'), '#/settings/smime')
    const form = importForm(page)
    await form.getByLabel('File', { exact: true }).setInputFiles(smimeFile('s03.p12'))
    await form.getByLabel('File password').fill(P12_PASSWORD)
    await form.getByLabel('Passphrase for this browser').fill('s03 passphrase')
    await form.getByRole('button', { name: 'Import' }).click()
    await expect(form).toContainText('Imported the certificate for s03@suite.test')
    await expect(form.getByLabel('File password')).toHaveValue('')
    await expect(form.getByLabel('Passphrase for this browser')).toHaveValue('')
    const row = yours(page).locator('.cert-row')
    await expect(row).toHaveCount(1)
    await expect(row.locator('strong')).toHaveText('s03@suite.test')
    await expect(row).toContainText(/s03 · issued by Test S\/MIME Root · until \d/)
    await expect(row.getByRole('button', { name: 'Remove' })).toBeVisible()
    await expect(yours(page).getByRole('button', { name: 'Lock', exact: true })).toBeVisible()
  })

  test('WM-SMI-004: Import with no file asks for one', async ({ page, browserName }) => {
    await signIn(page, browserName, userOf('s04'), '#/settings/smime')
    await importForm(page).getByRole('button', { name: 'Import' }).click()
    await expect(importForm(page)).toContainText('Choose a .p12 or .pfx file')
    await expect(yours(page).locator('.cert-row')).toHaveCount(0)
  })

  test('WM-SMI-005: an empty passphrase makes the file password the browser passphrase', async ({
    page,
    browserName,
  }) => {
    await signIn(page, browserName, userOf('s05'), '#/settings/smime')
    await expect(importForm(page).getByLabel('Passphrase for this browser')).toHaveAttribute(
      'placeholder',
      'the file password',
    )
    await chooseAndImport(page, 's05.p12', P12_PASSWORD, '')
    await expect(importForm(page)).toContainText('Imported the certificate for s05@suite.test')
    await page.reload()
    await expect(yours(page).getByRole('button', { name: 'Unlock', exact: true })).toBeVisible()
    await yours(page).getByRole('button', { name: 'Unlock', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Unlock your S/MIME key' })
    await dialog.getByLabel('Passphrase').fill(P12_PASSWORD)
    await dialog.getByRole('button', { name: 'Unlock', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(yours(page).getByRole('button', { name: 'Lock', exact: true })).toBeVisible()
  })

  test('WM-SMI-006: a wrong file password is named', async ({ page, browserName }) => {
    await signIn(page, browserName, userOf('s06'), '#/settings/smime')
    await chooseAndImport(page, 's06.p12', 'not the password')
    await expect(importForm(page)).toContainText('Wrong password for this file')
    await expect(yours(page).locator('.cert-row')).toHaveCount(0)
  })

  test('WM-SMI-007: a file that is not PKCS#12 is named', async ({ page, browserName }) => {
    await signIn(page, browserName, userOf('s07'), '#/settings/smime')
    await chooseAndImport(page, 'root.pem')
    await expect(importForm(page)).toContainText('This is not a PKCS#12 (.p12 or .pfx) file')
  })

  test('WM-SMI-008: a legacy-encrypted .p12 says how to export it again', async ({ page, browserName }) => {
    await signIn(page, browserName, userOf('s08'), '#/settings/smime')
    await chooseAndImport(page, 'legacy.p12')
    await expect(importForm(page)).toContainText(
      /The file’s encryption is not supported \(.+\)\. Export it again with AES/,
    )
    await expect(yours(page).locator('.cert-row')).toHaveCount(0)
  })

  test('WM-SMI-009: a .p12 with no key, and one with no certificate', async ({ page, browserName }) => {
    await signIn(page, browserName, userOf('s09'), '#/settings/smime')
    await chooseAndImport(page, 'no-key.p12')
    await expect(importForm(page)).toContainText('The file has no private key')
    await chooseAndImport(page, 'no-cert.p12')
    await expect(importForm(page)).toContainText('The file has no certificate for its key')
    await expect(yours(page).locator('.cert-row')).toHaveCount(0)
  })

  test('WM-SMI-010: an Ed25519 key is refused', async ({ page, browserName }) => {
    await signIn(page, browserName, userOf('s10'), '#/settings/smime')
    await chooseAndImport(page, 'ed25519.p12')
    await expect(importForm(page)).toContainText(
      'The key type is not supported (RSA, and elliptic curve keys on P-256, P-384 or P-521, are)',
    )
    await expect(yours(page).locator('.cert-row')).toHaveCount(0)
  })

  test('WM-SMI-011: Lock forgets the key, Unlock asks for the passphrase', async ({ page, browserName }) => {
    await signIn(page, browserName, userOf('s11'), '#/settings/smime')
    await importOwn(page, 's11', 'right passphrase')
    await yours(page).getByRole('button', { name: 'Lock', exact: true }).click()
    await expect(yours(page).getByRole('button', { name: 'Unlock', exact: true })).toBeVisible()
    await expect(yours(page).getByRole('button', { name: 'Lock', exact: true })).toHaveCount(0)
    await yours(page).getByRole('button', { name: 'Unlock', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Unlock your S/MIME key' })
    await dialog.getByLabel('Passphrase').fill('wrong passphrase')
    await dialog.getByRole('button', { name: 'Unlock', exact: true }).click()
    await expect(dialog.getByRole('alert')).toHaveText('Wrong passphrase')
    await dialog.getByLabel('Passphrase').fill('right passphrase')
    await dialog.getByRole('button', { name: 'Unlock', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(yours(page).getByRole('button', { name: 'Lock', exact: true })).toBeVisible()
  })

  test('WM-SMI-012: the certificate survives a reload, the key does not', async ({ page, browserName }) => {
    await signIn(page, browserName, userOf('s12'), '#/settings/smime')
    await importOwn(page, 's12')
    await page.reload()
    await expect(yours(page).locator('.cert-row strong')).toHaveText('s12@suite.test')
    await expect(yours(page).getByRole('button', { name: 'Unlock', exact: true })).toBeVisible()
  })

  test('WM-SMI-013: Remove asks first, because the private key goes with it; Cancel keeps it', async ({
    page,
    browserName,
  }) => {
    await signIn(page, browserName, userOf('s13'), '#/settings/smime')
    await importOwn(page, 's13')
    await yours(page).locator('.cert-row').getByRole('button', { name: 'Remove' }).click()
    const ask = page.getByRole('dialog', { name: 'Remove the certificate for s13@suite.test?' })
    await expect(ask).toContainText('you will not be able to open mail encrypted for this certificate')
    await ask.getByRole('button', { name: 'Cancel' }).click()
    await expect(yours(page).locator('.cert-row')).toHaveCount(1)
    await yours(page).locator('.cert-row').getByRole('button', { name: 'Remove' }).click()
    await ask.getByRole('button', { name: 'Remove' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(yours(page).locator('.cert-row')).toHaveCount(0)
    await expect(yours(page)).toContainText('None yet.')
    await page.reload()
    await expect(yours(page)).toContainText('None yet.')
  })

  test('WM-SMI-014: trust a certificate authority', async ({ page, browserName }) => {
    await signIn(page, browserName, userOf('s14'), '#/settings/smime')
    await page.getByLabel('Certificate to trust').setInputFiles(smimeFile('root.pem'))
    await expect(page.locator('.toast')).toContainText('Trusted 1 certificate')
    const row = others(page).locator('.cert-row')
    await expect(row).toHaveCount(1)
    await expect(row.locator('.chip')).toHaveText('Trusted')
    await expect(row).toContainText('Test S/MIME Root')
  })

  test('WM-SMI-015: a file with no certificate gives an error', async ({ page, browserName }) => {
    await signIn(page, browserName, userOf('s15'), '#/settings/smime')
    await page.getByLabel('Certificate to trust').setInputFiles(smimeFile('not-a-certificate.txt'))
    await expect(page.locator('.toast')).toHaveClass(/error/)
    await expect(others(page).locator('.cert-row')).toHaveCount(0)
  })

  test('WM-SMI-019: an expired certificate says "expired"', async ({ page, browserName }) => {
    await signIn(page, browserName, userOf('s19'), '#/settings/smime')
    await page.getByLabel('Certificate to trust').setInputFiles(smimeFile('expired.cert.pem'))
    const row = others(page).locator('.cert-row')
    await expect(row).toContainText(/issued by Test S\/MIME Root · expired \d/)
    await expect(row).not.toContainText('until')
  })
})
