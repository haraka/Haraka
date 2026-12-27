import type { BrowserContext, Page } from '@playwright/test'
import {
  composer,
  evidenceIfFails,
  expect,
  jmap,
  outbound,
  rows,
  signIn,
  smtpSend,
  subjectsIn,
  test,
  type User,
  userOf,
  userWithoutMasked,
} from './support.ts'

const ADDRESS = /^[a-z]+\.[a-z]+\d{2,3}@suite\.test$/
const toast = (page: Page) => page.locator('.toast')
const maskedRows = (page: Page) => page.locator('.masked-row')

async function openMasked(page: Page, browserName: string, user: User): Promise<void> {
  await signIn(page, browserName, user, '#/settings/masked')
  await expect(page.locator('.masked-new')).toBeVisible()
}

/** Creates an address through the form and returns its row. */
async function create(page: Page, label: string, site = '') {
  const form = page.getByRole('form', { name: 'New masked address' })
  await form.getByLabel('Label').fill(label)
  await form.getByLabel('Site').fill(site)
  await form.getByRole('button', { name: 'Create' }).click()
  const row = maskedRows(page).filter({ hasText: label })
  await expect(row).toHaveCount(1)
  return row
}

const addressOf = async (row: ReturnType<Page['locator']>): Promise<string> =>
  ((await row.locator('.masked-email').textContent()) ?? '').trim()

async function grantClipboard(context: BrowserContext, browserName: string): Promise<void> {
  if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'])
}

const readClipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText())

test.describe('Settings → Masked addresses', () => {
  test('WM-MSK-001: the tab, its form and the empty list', async ({ page, browserName }) => {
    await signIn(page, browserName, userOf('m01'), '#/settings/identities')
    await page.locator('.settings-tabs').getByRole('button', { name: 'Masked addresses' }).click()
    await expect(page).toHaveURL(/#\/settings\/masked$/)
    await expect(page.getByRole('heading', { name: 'Masked addresses' })).toBeVisible()
    const form = page.getByRole('form', { name: 'New masked address' })
    await expect(form.getByLabel('Label')).toHaveAttribute('placeholder', 'What it is for')
    await expect(form.getByLabel('Site')).toHaveAttribute('placeholder', 'https://example.com')
    await expect(form.getByRole('button', { name: 'Create' })).toBeEnabled()
    await expect(page.getByText('No masked addresses yet.')).toBeVisible()
  })

  test('WM-MSK-002: a server without masked addresses says so', async ({ page }) => {
    await page.goto(`${process.env.AUDIT_FAKE_URL}/webmail/`)
    await page.getByLabel('Email address').fill('alice@example.com')
    await page.getByLabel('Password').fill('alice-password')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.locator('.app[data-status=ready]')).toBeAttached()
    await page.goto(`${process.env.AUDIT_FAKE_URL}/webmail/#/settings/masked`)
    await expect(page.getByText('This server does not offer masked addresses.')).toBeVisible()
    await expect(page.locator('.masked-new')).toHaveCount(0)
  })

  test('WM-MSK-003: create with a label and a site', async ({ page, context, browserName }) => {
    await grantClipboard(context, browserName)
    await openMasked(page, browserName, userOf('m02'))
    await create(page, 'Older shop')
    const form = page.getByRole('form', { name: 'New masked address' })
    await form.getByLabel('Label').fill('Shop m02')
    await form.getByLabel('Site').fill('https://shop.example')
    await form.getByRole('button', { name: 'Create' }).click()
    await expect(toast(page)).toContainText('New address copied')
    const row = maskedRows(page).first()
    await expect(row.locator('strong')).toHaveText('Shop m02')
    await expect(row.locator('.chip')).toHaveText('Enabled')
    await expect(row.locator('.masked-meta')).toContainText(/Created .+ · no mail yet/)
    const address = await addressOf(row)
    expect(address).toMatch(ADDRESS)
    await expect(maskedRows(page)).toHaveCount(2)
    await expect(form.getByLabel('Label')).toHaveValue('')
    await expect(form.getByLabel('Site')).toHaveValue('')
    if (browserName === 'chromium') expect(await readClipboard(page)).toBe(address)
  })

  test('WM-MSK-004: create with no label and no site', async ({ page, browserName }) => {
    await openMasked(page, browserName, userOf('m03'))
    const form = page.getByRole('form', { name: 'New masked address' })
    await expect(form.getByLabel('Label')).toHaveAttribute('maxlength', '255')
    await expect(form.getByLabel('Site')).toHaveAttribute('maxlength', '255')
    await form.getByRole('button', { name: 'Create' }).click()
    const row = maskedRows(page).first()
    await expect(row).toBeVisible()
    expect(await addressOf(row)).toMatch(ADDRESS)
    await expect(row.locator('.chip')).toHaveText('Enabled')
    await expect(row.locator('strong')).toHaveCount(0)
  })

  test('WM-MSK-005: a site alone becomes the label', async ({ page, browserName }) => {
    await openMasked(page, browserName, userOf('m04'))
    const form = page.getByRole('form', { name: 'New masked address' })
    await form.getByLabel('Site').fill('https://shop.example/x')
    await form.getByRole('button', { name: 'Create' }).click()
    await expect(maskedRows(page).first().locator('strong')).toHaveText('shop.example')
  })

  test('WM-MSK-006: a refused create shows an error and no row', async ({ page, browserName }) => {
    const user = await userWithoutMasked()
    await openMasked(page, browserName, user)
    await page.getByRole('form', { name: 'New masked address' }).getByRole('button', { name: 'Create' }).click()
    await expect(toast(page)).toHaveClass(/error/)
    await expect(toast(page)).toContainText(/allow/i)
    await expect(maskedRows(page)).toHaveCount(0)
    await expect(page.getByText('No masked addresses yet.')).toBeVisible()
  })

  test('WM-MSK-007: the Copy button copies, or says it could not', async ({ page, context, browserName }) => {
    await grantClipboard(context, browserName)
    await openMasked(page, browserName, userOf('m05'))
    const row = await create(page, 'Copy me')
    const address = await addressOf(row)
    await row.getByRole('button', { name: 'Copy' }).click()
    await expect(toast(page)).toContainText('Address copied')
    if (browserName === 'chromium') expect(await readClipboard(page)).toBe(address)
    await page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new DOMException('denied', 'NotAllowedError'))
    })
    await row.getByRole('button', { name: 'Copy' }).click()
    await expect(toast(page)).toContainText('Could not copy the address')
    await expect(toast(page)).toHaveClass(/error/)
  })

  test('WM-MSK-008: a disabled address files mail in Trash', async ({ page, browserName }) => {
    const user = userOf('m06')
    await openMasked(page, browserName, user)
    const row = await create(page, 'Disable me')
    const address = await addressOf(row)
    await row.getByRole('button', { name: 'Disable' }).click()
    await expect(row.locator('.chip')).toHaveText('Disabled: mail goes to Trash')
    await expect(row.getByRole('button', { name: 'Enable' })).toBeVisible()
    const sent = await smtpSend({ from: 'shop@sender.example', to: [address], subject: 'While disabled m06' })
    expect(sent.data).toMatch(/^250/)
    await expect.poll(() => subjectsIn(user, 'trash')).toContain('While disabled m06')
    expect(await subjectsIn(user, 'inbox')).not.toContain('While disabled m06')
  })

  test('WM-MSK-009: an enabled address delivers to the Inbox again', async ({ page, browserName }) => {
    const user = userOf('m07')
    await openMasked(page, browserName, user)
    const row = await create(page, 'Back on')
    const address = await addressOf(row)
    await row.getByRole('button', { name: 'Disable' }).click()
    await expect(row.locator('.chip')).toHaveText('Disabled: mail goes to Trash')
    await row.getByRole('button', { name: 'Enable' }).click()
    await expect(row.locator('.chip')).toHaveText('Enabled')
    await smtpSend({ from: 'shop@sender.example', to: [address], subject: 'After enabling m07' })
    await expect.poll(() => subjectsIn(user, 'inbox')).toContain('After enabling m07')
    expect(await subjectsIn(user, 'trash')).not.toContain('After enabling m07')
  })

  test('WM-MSK-010: a deleted address is refused at SMTP and can be enabled again', async ({ page, browserName }) => {
    const user = userOf('m08')
    await openMasked(page, browserName, user)
    const row = await create(page, 'Delete me')
    const address = await addressOf(row)
    await row.getByRole('button', { name: 'Delete' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('heading')).toHaveText(`Delete ${address}?`)
    await expect(dialog).toContainText('Mail to it will be refused.')
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(row.locator('.chip')).toHaveText('Deleted: mail is refused')
    await expect(row.getByRole('button', { name: 'Delete' })).toHaveCount(0)
    await expect(row.getByRole('button', { name: 'Enable' })).toBeVisible()
    const sent = await smtpSend({ from: 'shop@sender.example', to: [address], subject: 'To a deleted address' })
    expect(sent.rcpt[0]).toMatch(/^550 5\.1\.1/)
    expect(sent.data).toBeNull()
    await row.getByRole('button', { name: 'Enable' }).click()
    await expect(row.locator('.chip')).toHaveText('Enabled')
    const again = await smtpSend({ from: 'shop@sender.example', to: [address], subject: 'After undeleting m08' })
    expect(again.data).toMatch(/^250/)
    await expect.poll(() => subjectsIn(user, 'inbox')).toContain('After undeleting m08')
  })

  test('WM-MSK-011: Cancel on the delete question changes nothing', async ({ page, browserName }) => {
    const user = userOf('m09')
    await openMasked(page, browserName, user)
    const row = await create(page, 'Keep me')
    const address = await addressOf(row)
    await row.getByRole('button', { name: 'Delete' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(row.locator('.chip')).toHaveText('Enabled')
    const sent = await smtpSend({ from: 'shop@sender.example', to: [address], subject: 'Kept m09' })
    expect(sent.data).toMatch(/^250/)
  })

  test('WM-MSK-012: an address made through JMAP starts pending', async ({ page, browserName }) => {
    const user = userOf('m10')
    const [[, res]] = await jmap(user, [
      ['MaskedEmail/set', { create: { m: { state: 'pending', description: 'Fastmail style' } } }, 'c'],
    ])
    expect((res.created as Record<string, { state: string }>).m?.state).toBe('pending')
    await openMasked(page, browserName, user)
    const row = maskedRows(page).filter({ hasText: 'Fastmail style' })
    await expect(row.locator('.chip')).toHaveText('Pending')
    await expect(row.getByRole('button', { name: 'Disable' })).toBeVisible()
    await expect(row.getByRole('button', { name: 'Enable' })).toHaveCount(0)
  })

  test('WM-MSK-013: the row names the last message once mail has come', async ({ page, browserName }) => {
    const user = userOf('m11')
    await openMasked(page, browserName, user)
    const row = await create(page, 'Has mail')
    const address = await addressOf(row)
    await smtpSend({ from: 'shop@sender.example', to: [address], subject: 'First mail m11' })
    await expect.poll(() => subjectsIn(user, 'inbox')).toContain('First mail m11')
    await page.reload()
    await expect(maskedRows(page).filter({ hasText: 'Has mail' }).locator('.masked-meta')).toContainText(
      /Created .+ · last message .+/,
    )
  })

  test('WM-MSK-014: a change from another browser shows without a reload', async ({ page, browser, browserName }) => {
    test.skip(browserName !== 'chromium', 'WebKit runs without the push stream')
    test.fail(true, 'BUG w8-masked-01: the server pushes no MaskedEmail state change until unrelated mail arrives')
    const user = userOf('m12')
    await openMasked(page, browserName, user)
    const row = await create(page, 'Two browsers')
    const other = await (await browser.newContext()).newPage()
    await signIn(other, browserName, user, '#/settings/masked')
    const otherRow = maskedRows(other).filter({ hasText: 'Two browsers' })
    await otherRow.getByRole('button', { name: 'Disable' }).click()
    await expect(otherRow.locator('.chip')).toHaveText('Disabled: mail goes to Trash')
    await evidenceIfFails(page, 'w8-masked-01', () =>
      expect(row.locator('.chip')).toHaveText('Disabled: mail goes to Trash', { timeout: 15_000 }),
    )
    await other.context().close()
  })

  test('WM-MSK-015: the buttons are disabled while a request runs', async ({ page, browserName }) => {
    await openMasked(page, browserName, userOf('m13'))
    const row = await create(page, 'Slow request')
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route('**/jmap/api', async (route) => {
      if ((route.request().postData() ?? '').includes('MaskedEmail/set')) await gate
      await route.continue()
    })
    await row.getByRole('button', { name: 'Disable' }).click()
    const form = page.getByRole('form', { name: 'New masked address' })
    await expect(row.getByRole('button', { name: 'Disable' })).toBeDisabled()
    await expect(row.getByRole('button', { name: 'Delete' })).toBeDisabled()
    await expect(form.getByRole('button', { name: 'Create' })).toBeDisabled()
    release()
    await expect(row.locator('.chip')).toHaveText('Disabled: mail goes to Trash')
    await expect(form.getByRole('button', { name: 'Create' })).toBeEnabled()
    await expect(row.getByRole('button', { name: 'Enable' })).toBeEnabled()
  })

  test('WM-MSK-016: a masked address has no card in Identities', async ({ page, browserName }) => {
    const user = userOf('m14')
    await openMasked(page, browserName, user)
    const row = await create(page, 'No card')
    const address = await addressOf(row)
    await page.locator('.settings-tabs').getByRole('button', { name: 'Identities' }).click()
    await expect(page.getByRole('form', { name: `Identity ${user.username}` })).toBeVisible()
    await expect(page.getByRole('form', { name: `Identity ${address}` })).toHaveCount(0)
    await expect(page.locator('.settings-body')).not.toContainText(address)
  })

  test('WM-MSK-021: a disabled address is no longer offered in compose', async ({ page, browserName }) => {
    await openMasked(page, browserName, userOf('m15'))
    const row = await create(page, 'Offered then not')
    const address = await addressOf(row)
    await page.goto('/webmail/#/')
    let compose = await composer(page)
    await expect(compose.getByLabel('From').locator('option', { hasText: address })).toHaveCount(1)
    await compose.getByRole('button', { name: 'Close' }).click()
    await page.goto('/webmail/#/settings/masked')
    await maskedRows(page).filter({ hasText: 'Offered then not' }).getByRole('button', { name: 'Disable' }).click()
    await expect(maskedRows(page).first().locator('.chip')).toHaveText('Disabled: mail goes to Trash')
    await page.goto('/webmail/#/')
    compose = await composer(page)
    await expect(compose.getByLabel('From').locator('option', { hasText: address })).toHaveCount(0)
  })
})

test.describe('mail through a masked address', () => {
  test('WM-MSK-017: mail to the address shows its label, and WM-MSK-018: the reply goes from it', async ({
    page,
    browserName,
  }) => {
    const user = userOf('m16')
    await openMasked(page, browserName, user)
    const row = await create(page, 'Shop m16', 'https://shop.example')
    const address = await addressOf(row)
    const sent = await smtpSend({ from: 'orders@shop.example', to: [address], subject: 'Your order m16' })
    expect(sent.data).toMatch(/^250/)
    await expect.poll(() => subjectsIn(user, 'inbox')).toContain('Your order m16')
    await page.goto('/webmail/#/')
    await rows(page).filter({ hasText: 'Your order m16' }).click()
    const message = page.locator('.message.expanded')
    await expect(message.locator('.masked-chip')).toHaveText('Shop m16')
    await expect(message.locator('.masked-chip')).toHaveAttribute('title', `Sent to your masked address ${address}`)
    await message.getByRole('button', { name: 'Reply' }).first().click()
    const compose = page.getByRole('region', { name: 'Compose' })
    await expect(compose.getByLabel('From').locator('option:checked')).toHaveText(`${address} (masked)`)
  })

  test('WM-MSK-019: "New masked address…" in compose makes one and sends from it', async ({ page, browserName }) => {
    const user = userOf('m17')
    await signIn(page, browserName, user)
    const compose = await composer(page)
    await compose.getByLabel('From').selectOption({ label: 'New masked address…' })
    const from = compose.getByLabel('From').locator('option:checked')
    await expect(from).toHaveText(/^[a-z]+\.[a-z]+\d{2,3}@suite\.test \(masked\)$/)
    const made = ((await from.textContent()) ?? '').replace(' (masked)', '')
    await expect(toast(page)).toContainText(`Sending from ${made}`)
    await compose.locator('input[name=to]').fill('friend@elsewhere.example')
    await compose.locator('input[name=subject]').fill('From a new address m17')
    await compose.getByLabel('Message').fill('Hello.')
    await compose.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(page.locator('.pending-send')).toContainText('Message sent', { timeout: 20_000 })
    await expect.poll(() => outbound().some((m) => m.raw.includes('Subject: From a new address m17'))).toBe(true)
    await page.goto('/webmail/#/settings/masked')
    await expect(maskedRows(page).filter({ hasText: made }).locator('.chip')).toHaveText('Enabled')
  })

  test('WM-MSK-020: mail sent from an address names only that address', async ({ page, browserName }) => {
    const user = userOf('m18')
    await openMasked(page, browserName, user)
    const row = await create(page, 'Outgoing')
    const address = await addressOf(row)
    await page.goto('/webmail/#/')
    const compose = await composer(page)
    await compose.getByLabel('From').selectOption({ label: `${address} (masked)` })
    await compose.locator('input[name=to]').fill('friend@elsewhere.example')
    await compose.locator('input[name=subject]').fill('Sent masked m18')
    await compose.getByLabel('Message').fill('Hello from a mask.')
    await compose.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(page.locator('.pending-send')).toContainText('Message sent', { timeout: 20_000 })
    await expect.poll(() => outbound().find((m) => m.raw.includes('Subject: Sent masked m18'))).toBeDefined()
    const mail = outbound().find((m) => m.raw.includes('Subject: Sent masked m18'))
    if (mail === undefined) throw new Error('not sent')
    const [head] = mail.raw.split('\r\n\r\n')
    expect(mail.from).toBe(address)
    expect(mail.rcpt).toEqual(['friend@elsewhere.example'])
    expect(head).toMatch(new RegExp(`^From: <?${address.replace('.', '\\.')}>?\\r?$`, 'm'))
    expect(head).not.toMatch(/^(Sender|Reply-To):/im)
    expect(head).not.toContain(user.username)
    expect(head).toMatch(/^DKIM-Signature:[\s\S]*?\bd=suite\.test\b/m)
    expect(mail.raw).not.toContain(user.username)
  })
})
