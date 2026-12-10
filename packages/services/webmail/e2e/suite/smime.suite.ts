import path from 'node:path'
import { type Browser, expect, type Page, test } from '@playwright/test'
import { ALICE } from './global-setup.ts'

/** S/MIME between two people in two browsers: bob signs to alice, alice signs and encrypts to bob, bob reads it. */

test.describe.configure({ mode: 'serial' })

const BOB = { username: 'bob@suite.test', password: 'bob-dev-password' }
const file = (name: string) => path.join(process.env.WEBMAIL_SMIME_DIR as string, name)
const rows = (page: Page) => page.locator('.row:not(.placeholder)')

async function signIn(browser: Browser, user: { username: string; password: string }): Promise<Page> {
  const page = await (await browser.newContext()).newPage()
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(user.username)
  await page.getByLabel('Password').fill(user.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  return page
}

/** Settings > S/MIME: trust the test CA, import the user's .p12. */
async function setUp(page: Page, user: string): Promise<void> {
  await page.goto('/webmail/#/settings/smime')
  await page.getByLabel('Certificate to trust').setInputFiles(file('root.pem'))
  await expect(page.getByRole('region', { name: 'Other certificates' })).toContainText('Test S/MIME Root')
  const form = page.getByRole('form', { name: 'Import a certificate' })
  await form.getByLabel('File', { exact: true }).setInputFiles(file(`${user}.p12`))
  await form.getByLabel('File password').fill('p12-pass')
  await form.getByLabel('Passphrase for this browser').fill(`${user} passphrase`)
  await form.getByRole('button', { name: 'Import' }).click()
  await expect(form).toContainText(`Imported the certificate for ${user}@suite.test`)
  await expect(page.getByRole('region', { name: 'Your certificates' })).toContainText(`${user}@suite.test`)
}

async function send(
  page: Page,
  self: string,
  to: string,
  subject: string,
  body: string,
  encrypt: boolean,
): Promise<void> {
  await page.goto('/webmail/#/')
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  // the first identity may be an alias (alice's postmaster) or a shared account's, which the certificate does not name
  const from = compose.getByLabel('From')
  if (await from.isVisible()) {
    const own = from
      .locator('option')
      .filter({ hasText: self })
      .filter({ hasNotText: 'postmaster' })
      .filter({ hasNotText: '(shared)' })
      .first()
    await from.selectOption((await own.getAttribute('value')) as string)
  }
  await compose.locator('input[name=to]').fill(to)
  await compose.locator('input[name=subject]').fill(subject)
  await compose.getByLabel('Message').fill(body)
  await compose.getByRole('checkbox', { name: 'Sign' }).check()
  if (encrypt) await compose.getByRole('checkbox', { name: 'Encrypt' }).check()
  await expect(compose.locator('.smime-missing')).toHaveCount(0)
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Message sent' })).toBeVisible({ timeout: 30_000 })
}

test('import a .p12, send signed and encrypted mail, read it in the other account', async ({ browser }) => {
  test.setTimeout(120_000)
  const alice = await signIn(browser, ALICE)
  const bob = await signIn(browser, BOB)
  await setUp(alice, 'alice')
  await setUp(bob, 'bob')

  // bob's signed mail gives alice his certificate
  await send(bob, BOB.username, ALICE.username, 'Signed by bob', 'Hello from bob', false)
  await alice.goto('/webmail/#/')
  await rows(alice).filter({ hasText: 'Signed by bob' }).click({ timeout: 30_000 })
  const banner = alice.locator('.message.expanded .smime-banner')
  await expect(banner).toContainText('Signed by bob <bob@suite.test>')
  await expect(banner).toHaveClass(/good/)
  await expect(alice.locator('.plain-body')).toContainText('Hello from bob')
  await expect(alice.locator('.message.expanded .attachments')).toHaveCount(0)

  await send(alice, ALICE.username, BOB.username, 'Sealed for bob', 'The secret is 42', true)

  // a new page: the key is locked until bob gives his passphrase
  await bob.reload()
  await expect(bob.locator('.app[data-status=ready]')).toBeAttached()
  await rows(bob).filter({ hasText: 'Sealed for bob' }).click({ timeout: 30_000 })
  const sealed = bob.locator('.message.expanded .smime-banner')
  await expect(sealed).toContainText('Encrypted')
  await sealed.getByRole('button', { name: 'Unlock to read' }).click()
  const dialog = bob.getByRole('dialog', { name: 'Unlock your S/MIME key' })
  await dialog.getByLabel('Passphrase').fill('wrong')
  await dialog.getByRole('button', { name: 'Unlock' }).click()
  await expect(dialog.getByRole('alert')).toHaveText('Wrong passphrase')
  await dialog.getByLabel('Passphrase').fill('bob passphrase')
  await dialog.getByRole('button', { name: 'Unlock' }).click()
  await expect(sealed).toContainText('Signed by alice <alice@suite.test>')
  await expect(bob.locator('.message.expanded .plain-body')).toContainText('The secret is 42')

  // the server holds only the envelope
  await expect(rows(bob).filter({ hasText: 'Sealed for bob' })).not.toContainText('The secret is 42')

  // the suites after this one count the seeded inboxes
  for (const [page, subject] of [
    [alice, 'Signed by bob'],
    [bob, 'Sealed for bob'],
  ] as const) {
    await page.goto('/webmail/#/')
    await rows(page).filter({ hasText: subject }).click()
    await page.keyboard.press('#')
    await expect(rows(page).filter({ hasText: subject })).toHaveCount(0)
  }
})
