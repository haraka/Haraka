import { expect, type Page, test } from '@playwright/test'
import { fitsPhone, suiteLogin } from '../phone.ts'
import { ALICE } from './global-setup.ts'

test.use({ serviceWorkers: 'block' })
test.describe.configure({ mode: 'serial' })

const SHOTS = '/tmp/v4-masked'
const phone = (name: string) => name !== 'chromium'

const rows = (page: Page) => page.locator('.row:not(.placeholder)')

async function composer(page: Page) {
  await page.locator('button[title="Compose (c)"]:visible, .compose-btn:visible').first().click()
  return page.getByRole('region', { name: 'Compose' })
}

async function send(page: Page, to: string, subject: string, from?: string): Promise<void> {
  const compose = await composer(page)
  if (from) await compose.getByLabel('From').selectOption({ label: from })
  await compose.locator('input[name=to]').fill(to)
  await compose.locator('input[name=subject]').fill(subject)
  await compose.getByLabel('Message').fill('Hello.')
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.locator('.pending-send')).toContainText('Message sent', { timeout: 20_000 })
}

/** Waits for a message in the Inbox; WebKit runs without the push stream, so the list is reloaded. */
async function inInbox(page: Page, subject: string): Promise<void> {
  await expect(async () => {
    await page.goto('/webmail/#/')
    await expect(rows(page).filter({ hasText: subject })).toHaveCount(1, { timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
}

let address = ''

/** The messages these tests send to alice would sit in front of the seeded inbox the other suites read. */
test.afterAll(async () => {
  const base = process.env.WEBMAIL_SUITE_URL as string
  const headers = {
    authorization: `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}`,
    'content-type': 'application/json',
  }
  const session = (await (await fetch(`${base}/.well-known/jmap`, { headers })).json()) as {
    primaryAccounts: Record<string, string>
  }
  const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail']
  const call = async (name: string, args: object): Promise<Record<string, unknown>> => {
    const res = await fetch(`${base}/jmap/api`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
        methodCalls: [[name, { accountId, ...args }, 'c']],
      }),
    })
    return (
      ((await res.json()) as { methodResponses: [string, Record<string, unknown>][] }).methodResponses[0]?.[1] ?? {}
    )
  }
  const { ids } = (await call('Email/query', { filter: { subject: 'masked' } })) as { ids?: string[] }
  if (ids?.length) await call('Email/set', { destroy: ids })
})

test('Settings: create a masked address, copy it, disable and enable it', async ({
  page,
  context,
  browserName,
}, info) => {
  const label = `Shop ${info.project.name}`
  if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await suiteLogin(page, browserName, ALICE, '#/settings/masked')
  const form = page.getByRole('form', { name: 'New masked address' })
  await form.getByLabel('Label').fill(label)
  await form.getByLabel('Site').fill('https://shop.example')
  await form.getByRole('button', { name: 'Create' }).click()
  const row = page.locator('.masked-row').filter({ hasText: label })
  await expect(row).toContainText('Enabled')
  address = (await row.locator('.masked-email').textContent()) ?? ''
  expect(address).toMatch(/^[a-z]+\.[a-z]+\d{2,3}@suite\.test$/)
  if (browserName === 'chromium') expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(address)
  await row.getByRole('button', { name: 'Disable' }).click()
  await expect(row).toContainText('Disabled: mail goes to Trash')
  await row.getByRole('button', { name: 'Enable' }).click()
  await expect(row).toContainText('Enabled')
  if (phone(info.project.name))
    await fitsPhone(page, info, 'masked-settings', [
      form.getByRole('button', { name: 'Create' }),
      row.getByRole('button', { name: 'Disable' }),
      row.getByRole('button', { name: 'Delete' }),
    ])
  await page.screenshot({ path: `${SHOTS}/${info.project.name}-settings.png` })
  // the Identities tab leaves the masked address out: its identity follows it
  await page.goto('/webmail/#/settings/identities')
  await expect(page.getByRole('form', { name: `Identity ${ALICE.username}` })).toBeVisible()
  await expect(page.getByRole('form', { name: `Identity ${address}` })).toHaveCount(0)
})

test('mail to a masked address shows its label, and the reply goes from it', async ({ page, browserName }, info) => {
  const subject = `To masked ${info.project.name}`
  await suiteLogin(page, browserName, ALICE)
  await send(page, address, subject)
  await inInbox(page, subject)
  await rows(page).filter({ hasText: subject }).click()
  const message = page.locator('.message.expanded')
  await expect(message.locator('.masked-chip')).toHaveText(`Shop ${info.project.name}`)
  await page.screenshot({ path: `${SHOTS}/${info.project.name}-reader.png` })
  await message.getByRole('button', { name: 'Reply' }).first().click()
  const compose = page.getByRole('region', { name: 'Compose' })
  await expect(compose.getByLabel('From').locator('option:checked')).toHaveText(`${address} (masked)`)
  await page.screenshot({ path: `${SHOTS}/${info.project.name}-reply.png` })
  await compose.getByRole('button', { name: 'Close' }).click()
})

test('compose: "New masked address" makes one and sends from it', async ({ page, browserName }, info) => {
  const subject = `From a new masked address ${info.project.name}`
  await suiteLogin(page, browserName, ALICE)
  const compose = await composer(page)
  await compose.getByLabel('From').selectOption({ label: 'New masked address…' })
  const from = compose.getByLabel('From').locator('option:checked')
  await expect(from).toHaveText(/^[a-z]+\.[a-z]+\d{2,3}@suite\.test \(masked\)$/)
  const made = ((await from.textContent()) ?? '').replace(' (masked)', '')
  await page.screenshot({ path: `${SHOTS}/${info.project.name}-compose.png` })
  await compose.locator('input[name=to]').fill(ALICE.username)
  await compose.locator('input[name=subject]').fill(subject)
  await compose.getByLabel('Message').fill('Hello.')
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.locator('.pending-send')).toContainText('Message sent', { timeout: 20_000 })
  await inInbox(page, subject)
  await expect(rows(page).filter({ hasText: subject })).toContainText(made.split('@')[0] as string)
  await page.goto('/webmail/#/settings/masked')
  await expect(page.locator('.masked-row').filter({ hasText: made })).toContainText('Enabled')
})
