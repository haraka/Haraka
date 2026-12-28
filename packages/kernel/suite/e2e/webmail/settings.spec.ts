import { expect, test } from '@playwright/test'
import { login, reset, serverState } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

test('identity name and signature; the signature appears in compose', async ({ page, request }) => {
  await login(page)
  await page.getByRole('button', { name: 'Settings' }).click()
  const form = page.getByRole('form', { name: 'Identity alice@example.com' })
  await form.getByLabel('Name').fill('Alice Liddell')
  await form.getByLabel('Signature (plain text)').fill('Alice\nWonderland Ltd')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form.getByText('Saved')).toBeVisible()
  const state = await serverState(request)
  expect(state.identities[0]?.textSignature).toBe('Alice\nWonderland Ltd')
  await page.getByRole('button', { name: '← Back to mail' }).click()
  await page.keyboard.press('c')
  await expect(page.getByLabel('Message')).toHaveValue('\n\n-- \nAlice\nWonderland Ltd')
})

test.describe('in Berlin', () => {
  test.use({ timezoneId: 'Europe/Berlin' })

  test('vacation response persists', async ({ page, request }) => {
    await login(page)
    await page.goto('/webmail/#/settings/vacation')
    const form = page.getByRole('form', { name: 'Vacation response' })
    await form.getByLabel('Send an automatic reply').check()
    await form.getByLabel('Subject').fill('Out until Monday')
    await form.getByLabel('Message').fill('I will reply when I am back.')
    await form.getByLabel('Until').fill('2026-12-07T09:00')
    await form.getByRole('button', { name: 'Save' }).click()
    await expect(form.getByText('Saved')).toBeVisible()
    const v = (await serverState(request)).vacation
    expect(v.isEnabled).toBe(true)
    expect(v.subject).toBe('Out until Monday')
    expect(v.toDate).toBe('2026-12-07T08:00:00Z')
    await page.reload()
    const reloaded = page.getByRole('form', { name: 'Vacation response' })
    await expect(reloaded.getByLabel('Subject')).toHaveValue('Out until Monday')
    await expect(reloaded.getByLabel('Until')).toHaveValue('2026-12-07T09:00')
    await page.getByRole('button', { name: 'Filters' }).click()
    await expect(page.getByText(/JMAP Sieve/)).toBeVisible()
  })
})
