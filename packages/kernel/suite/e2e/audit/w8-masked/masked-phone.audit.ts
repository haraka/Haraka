import { expectFitsWidth } from '../../support/screen-text.ts'
import { fitsPhone } from '../../webmail/phone.ts'
import { expect, signIn, smtpSend, subjectsIn, test, userOf } from './support.ts'

/** The masked-address screens on the iphone and android projects. */

test.describe.configure({ mode: 'serial' })

const toast = (page: import('@playwright/test').Page) => page.locator('.toast')

test('WM-MSK-003: create, then WM-MSK-008 to WM-MSK-011: disable, enable, cancel and delete, on a phone', async ({
  page,
  browserName,
}, info) => {
  const user = userOf(info.project.name === 'iphone' ? 'm21' : 'm22')
  await signIn(page, browserName, user, '#/settings/masked')
  const form = page.getByRole('form', { name: 'New masked address' })
  await form.getByLabel('Label').fill(`Shop ${info.project.name}`)
  await form.getByLabel('Site').fill('https://shop.example')
  await form.getByRole('button', { name: 'Create' }).click()
  const row = page.locator('.masked-row').filter({ hasText: `Shop ${info.project.name}` })
  await expect(row.locator('.chip')).toHaveText('Enabled')
  await expect(toast(page)).toContainText(/New address (copied|could not)|Could not copy the new address/)
  const address = ((await row.locator('.masked-email').textContent()) ?? '').trim()
  expect(address).toMatch(/^[a-z]+\.[a-z]+\d{2,3}@suite\.test$/)
  await fitsPhone(page, info, 'masked-settings', [
    form.getByRole('button', { name: 'Create' }),
    row.getByRole('button', { name: 'Disable' }),
    row.getByRole('button', { name: 'Delete' }),
  ])

  await row.getByRole('button', { name: 'Disable' }).click()
  await expect(row.locator('.chip')).toHaveText('Disabled: mail goes to Trash')
  await smtpSend({ from: 'shop@sender.example', to: [address], subject: `Disabled ${info.project.name}` })
  await expect.poll(() => subjectsIn(user, 'trash')).toContain(`Disabled ${info.project.name}`)
  await row.getByRole('button', { name: 'Enable' }).click()
  await expect(row.locator('.chip')).toHaveText('Enabled')

  await row.getByRole('button', { name: 'Delete' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
  await expect(row.locator('.chip')).toHaveText('Enabled')
  await row.getByRole('button', { name: 'Delete' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(row.locator('.chip')).toHaveText('Deleted: mail is refused')
  const refused = await smtpSend({ from: 'shop@sender.example', to: [address], subject: 'Refused' })
  expect(refused.rcpt[0]).toMatch(/^550 5\.1\.1/)
})

test('WM-MSK-022: the list fits a phone in English and in French', async ({ page, browserName }, info) => {
  await signIn(page, browserName, userOf(info.project.name === 'iphone' ? 'm21' : 'm22'), '#/settings/masked')
  await expect(page.locator('.masked-row').first()).toBeVisible()
  for (const lang of ['en-US', 'fr-CA']) {
    await page.goto(`/webmail/?lang=${lang}#/settings/masked`)
    await expect(page.locator('.masked-row').first()).toBeVisible()
    const { viewport, widest, cutElsewhere } = await expectFitsWidth(page, 'div:has(> form.masked-new)')
    info.annotations.push({
      type: `width ${lang}`,
      description: `page ${widest} px in ${viewport} px; cut: ${cutElsewhere.join(', ') || 'none'}`,
    })
  }
  await expect(page.getByRole('heading', { name: 'Adresses masquées' })).toBeVisible()
})
