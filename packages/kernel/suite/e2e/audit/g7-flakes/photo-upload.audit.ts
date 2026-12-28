import { contactsReady, expect, newUser, PNG, test } from '../w5-contacts/support.ts'

test('a photo still uploading holds Save, so the saved card keeps the photo', async ({ page, signIn }) => {
  const user = await newUser('g7photo')
  await signIn(user, '#/contacts')
  await contactsReady(page)
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/upload/**', async (route) => {
    await held
    await route.continue()
  })
  await page.getByRole('button', { name: 'New contact' }).click()
  const form = page.getByRole('form', { name: 'Edit contact' })
  await form.getByLabel('First name').fill('Pictured')
  await form.getByLabel('Photo').setInputFiles({ name: 'p.png', mimeType: 'image/png', buffer: PNG })
  await expect(form.getByRole('button', { name: 'Save' })).toBeDisabled()
  release()
  await expect(form.getByRole('button', { name: 'Save' })).toBeEnabled()
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('article', { name: 'Pictured' }).locator('img.avatar.photo')).toBeVisible()
})
