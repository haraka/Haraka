import { expect, newUser, test } from './support.ts'

test.use({ serviceWorkers: 'block' })

test('D3: closing the permission prompt is not "blocked"; the next click asks again', async ({ page, signIn }) => {
  await page.addInitScript(() => {
    // the headless shell starts with the permission denied
    Object.defineProperty(Notification, 'permission', { get: () => 'default' })
    ;(window as unknown as { asked: number }).asked = 0
    Notification.requestPermission = async () => {
      ;(window as unknown as { asked: number }).asked++
      return 'default'
    }
  })
  await signIn(await newUser('g4d3'), '#/settings/notifications')
  const status = page.locator('[aria-live=polite]').first()
  const button = page.getByRole('button', { name: 'Turn on notifications' })
  await button.click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { asked: number }).asked)).toBe(1)
  await expect(status).toHaveText('')
  await expect(button).toBeEnabled()
  await button.click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { asked: number }).asked)).toBe(2)
})

test('D3: a refusal ("denied") still reads blocked', async ({ page, signIn }) => {
  await page.addInitScript(() => {
    Object.defineProperty(Notification, 'permission', { get: () => 'default' })
    Notification.requestPermission = async () => 'denied'
  })
  await signIn(await newUser('g4d3d'), '#/settings/notifications')
  await page.getByRole('button', { name: 'Turn on notifications' }).click()
  await expect(page.locator('[aria-live=polite]').first()).toHaveText('Notifications are blocked in this browser')
})

test('D5: with S/MIME off the S/MIME tab is gone and its address shows Identities', async ({ page, signIn }) => {
  await page.route('**/config.json', async (route) => {
    const res = await route.fetch()
    await route.fulfill({ response: res, json: { ...(await res.json()), smime: false } })
  })
  await signIn(await newUser('g4d5'), '#/settings/smime')
  await expect(
    page.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name: 'Identities' }),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: 'S/MIME' })).toHaveCount(0)
  await expect(page.getByText('S/MIME is not enabled on this server.')).toHaveCount(0)
})

test('D12: the buttons of a masked address row name the address', async ({ page, signIn }) => {
  await signIn(await newUser('g4d12'), '#/settings/masked')
  await page.getByRole('form', { name: 'New masked address' }).getByRole('button', { name: 'Create' }).click()
  const row = page.locator('.masked-row').first()
  const address = (await row.locator('.masked-email').textContent()) ?? ''
  await expect(row.getByRole('button', { name: `Copy ${address}` })).toBeVisible()
  await expect(row.getByRole('button', { name: `Disable ${address}` })).toBeVisible()
  await expect(row.getByRole('button', { name: `Delete ${address}` })).toBeVisible()
  await row.getByRole('button', { name: `Disable ${address}` }).click()
  await expect(row.getByRole('button', { name: `Enable ${address}` })).toBeVisible()
})

test('D13: a vacation response that ends before it starts is refused with a message', async ({ page, signIn }) => {
  await signIn(await newUser('g4d13'), '#/settings/vacation')
  const form = page.getByRole('form', { name: 'Vacation response' })
  await form.getByLabel('From').fill('2026-12-10T09:00')
  await form.getByLabel('Until').fill('2026-12-01T09:00')
  let saved = 0
  page.on('request', (r) => {
    if (r.method() === 'POST' && (r.postData() ?? '').includes('VacationResponse/set')) saved++
  })
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form).toContainText('“Until” cannot be before “From”.')
  expect(saved).toBe(0)
  await form.getByLabel('Until').fill('2026-12-20T09:00')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form).toContainText('Saved')
  expect(saved).toBe(1)
})
