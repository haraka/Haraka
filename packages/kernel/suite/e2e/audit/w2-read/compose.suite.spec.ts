import { instantTest as test, expect } from './fixtures.ts'
import { ALICE, BOB, identities, loginSuite, unique } from './suite.ts'

const base = () => process.env.W2_SUITE0_URL as string

test('WM-CMP-016: a saved draft reopens with its fields, attachment, identity and rich mode', async ({
  page,
  browserName,
}) => {
  const own = await identities(base(), ALICE)
  const alias = own.find((i) => i.email !== ALICE.username)
  expect(alias).toBeDefined()
  const subject = unique('Reopened draft')
  await loginSuite(page, browserName)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.getByLabel('From').selectOption({ value: alias?.id as string })
  await compose.getByRole('combobox', { name: 'To' }).fill(`Bob <${BOB.username}>`)
  await compose.getByLabel('Subject').fill(subject)
  await compose.getByRole('button', { name: 'Rich text' }).click()
  const editor = compose.getByRole('textbox', { name: 'Message' })
  await editor.click()
  await page.keyboard.type('plain ')
  await compose.getByRole('button', { name: 'Bold (Ctrl+B)' }).click()
  await page.keyboard.type('strong')
  await compose
    .locator('input[type=file]')
    .setInputFiles({ name: 'kept.txt', mimeType: 'text/plain', buffer: Buffer.from('kept bytes') })
  await expect(compose.locator('.att-name')).toHaveText('kept.txt')
  await expect(compose.locator('.save-state')).toHaveText('Draft saved', { timeout: 10_000 })
  await compose.getByRole('button', { name: 'Close' }).click()
  await expect(compose).toHaveCount(0)

  await page.locator('[data-role=drafts] .folder-link').click()
  await page.locator('.row:not(.placeholder)').filter({ hasText: subject }).click()
  await expect(compose.getByLabel('Subject')).toHaveValue(subject)
  await expect(compose.getByRole('combobox', { name: 'To' })).toHaveValue(`Bob <${BOB.username}>`)
  await expect(compose.locator('.att-name')).toHaveText('kept.txt')
  await expect(compose.getByRole('textbox', { name: 'Message' }).locator('b')).toHaveText('strong')
  await expect(compose.getByRole('button', { name: 'Plain text' })).toBeVisible()
  const selected = await compose.getByLabel('From').evaluate((s: HTMLSelectElement) => s.value)
  expect(selected).toBe(alias?.id)
  expect((await identities(base(), ALICE)).length).toBe(own.length)
})

test('WM-SND-012: the Scheduled list says Nothing is scheduled when it is empty', async ({ page, browserName }) => {
  await loginSuite(page, browserName, BOB)
  await page.getByRole('button', { name: 'Scheduled' }).click()
  await expect(page).toHaveURL(/#\/scheduled$/)
  await expect(page.getByRole('heading', { name: 'Scheduled' })).toBeVisible()
  await expect(page.getByText('Nothing is scheduled.')).toBeVisible()
})
