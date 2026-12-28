import { instantTest as test, expect } from './fixtures.ts'
import {
  ALICE,
  BOB,
  addMail,
  findEmails,
  identities,
  accountId,
  loginSuite,
  openMail,
  patchIdentity,
  resetIdentities,
  sendMessage,
  unique,
  type StoredIdentity,
} from './suite.ts'

const base = () => process.env.W2_SUITE0_URL as string
const TAB = '/webmail/#/settings/identities'

test.describe.configure({ mode: 'serial' })

let own: StoredIdentity[]
let primary: StoredIdentity
let alias: StoredIdentity

test.beforeEach(async () => {
  own = await resetIdentities(base(), ALICE, 'Alice')
  primary = own.find((i) => i.email === ALICE.username) as StoredIdentity
  alias = own.find((i) => i.email !== ALICE.username) as StoredIdentity
})

const card = (page: import('@playwright/test').Page, address: string) =>
  page.getByRole('form', { name: `Identity ${address}` })

test('WM-IDN-001: the tab has one card per own identity, headed by its address', async ({ page, browserName }) => {
  await loginSuite(page, browserName)
  await page.goto(TAB)
  const forms = page.locator('form.card')
  await expect(forms).toHaveCount(own.length)
  for (const i of own) {
    await expect(card(page, i.email)).toBeVisible()
    await expect(card(page, i.email).getByRole('heading', { level: 3 })).toHaveText(i.email)
  }
  expect(own.length).toBeGreaterThanOrEqual(2)
})

test('WM-IDN-002: every card saves on its own and leaves the others alone', async ({ page, browserName }) => {
  await loginSuite(page, browserName)
  await page.goto(TAB)
  await card(page, alias.email).getByLabel('Signature (plain text)').fill('Postmaster desk')
  await card(page, alias.email).getByRole('button', { name: 'Save' }).click()
  await expect(card(page, alias.email).getByText('Saved')).toBeVisible()
  await expect(card(page, primary.email).getByText('Saved')).toHaveCount(0)
  const now = await identities(base(), ALICE)
  expect(now.find((i) => i.id === alias.id)?.textSignature).toBe('Postmaster desk')
  expect(now.find((i) => i.id === primary.id)?.textSignature).toBe('')
})

test('WM-IDN-003 and WM-IDN-004 and WM-IDN-005 and WM-IDN-006: name, Reply-To (one, several, cleared) and signature reach the server and the sent mail', async ({
  page,
  browserName,
}) => {
  await loginSuite(page, browserName)
  await page.goto(TAB)
  const form = card(page, primary.email)
  await form.getByLabel('Name').fill('Alice Liddell')
  await form.getByLabel('Reply-To').fill('help@example.com')
  await form.getByLabel('Signature (plain text)').fill('Alice\nWonderland Ltd')
  await expect(form.getByLabel('Reply-To')).toHaveAttribute('placeholder', 'optional')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form.getByText('Saved')).toBeVisible()
  let stored = (await identities(base(), ALICE)).find((i) => i.id === primary.id) as StoredIdentity
  expect(stored.name).toBe('Alice Liddell')
  expect(stored.replyTo).toEqual([{ name: null, email: 'help@example.com' }])
  expect(stored.textSignature).toBe('Alice\nWonderland Ltd')

  // mail sent from it carries the name, the Reply-To and (typed by the person) the signature of the new message
  await page.goto('/webmail/#/')
  const withReplyTo = unique('Identity reply-to')
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  // the signature of the chosen identity, not the default one
  await compose.getByLabel('From').selectOption({ value: primary.id })
  await expect(compose.getByLabel('Message')).toHaveValue('\n\n-- \nAlice\nWonderland Ltd')
  await compose.getByRole('button', { name: 'Close' }).click()
  await expect(compose).toHaveCount(0)
  await sendMessage(page, { to: BOB.username, subject: withReplyTo, body: 'hello', fromId: primary.id })
  await expect
    .poll(async () => (await findEmails(base(), BOB, withReplyTo, ['from', 'replyTo'])).length, { timeout: 30_000 })
    .toBe(1)
  const got = (await findEmails(base(), BOB, withReplyTo, ['from', 'replyTo']))[0]
  expect(got?.from).toEqual([{ name: 'Alice Liddell', email: ALICE.username }])
  expect(got?.replyTo).toEqual([{ name: null, email: 'help@example.com' }])

  // a list, shown again as Name <address>
  await page.goto(TAB)
  await form.getByLabel('Reply-To').fill('a@x.test, "B" <b@x.test>')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form.getByText('Saved')).toBeVisible()
  stored = (await identities(base(), ALICE)).find((i) => i.id === primary.id) as StoredIdentity
  expect(stored.replyTo).toEqual([
    { name: null, email: 'a@x.test' },
    { name: 'B', email: 'b@x.test' },
  ])
  await page.reload()
  await expect(form.getByLabel('Reply-To')).toHaveValue('a@x.test, B <b@x.test>')

  // cleared: null, and mail sent afterwards has no Reply-To
  await form.getByLabel('Reply-To').fill('')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form.getByText('Saved')).toBeVisible()
  stored = (await identities(base(), ALICE)).find((i) => i.id === primary.id) as StoredIdentity
  expect(stored.replyTo).toBeNull()
  await page.goto('/webmail/#/')
  const without = unique('Identity no reply-to')
  await sendMessage(page, { to: BOB.username, subject: without, body: 'hello again', fromId: primary.id })
  await expect
    .poll(async () => (await findEmails(base(), BOB, without, ['replyTo'])).length, { timeout: 30_000 })
    .toBe(1)
  expect((await findEmails(base(), BOB, without, ['replyTo']))[0]?.replyTo ?? null).toBeNull()
})

test('WM-IDN-007: the signature opens a new message after the "-- " separator', async ({ page, browserName }) => {
  await patchIdentity(base(), ALICE, primary.id, { textSignature: 'Line one\nLine two' })
  await loginSuite(page, browserName)
  await page.keyboard.press('c')
  await page.getByLabel('From').selectOption({ value: primary.id })
  await expect(page.getByLabel('Message')).toHaveValue('\n\n-- \nLine one\nLine two')
})

test('WM-IDN-008: replies and forwards put the signature after the quoted text', async ({ page, browserName }) => {
  await patchIdentity(base(), ALICE, primary.id, { textSignature: 'Sig of Alice' })
  const subject = unique('Signature in replies')
  await addMail(base(), ALICE, { subject, text: 'Original body' })
  await loginSuite(page, browserName)
  await openMail(page, subject)
  const message = page.getByRole('region', { name: 'Compose' }).getByLabel('Message')
  await page.keyboard.press('r')
  await expect(message).toHaveValue(/wrote:\n> Original body[\s\S]*\n-- \nSig of Alice$/)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('region', { name: 'Compose' })).toHaveCount(0)
  await openMail(page, subject)
  await page.keyboard.press('f')
  await expect(message).toHaveValue(/Forwarded message[\s\S]*Original body[\s\S]*\n-- \nSig of Alice$/)
})

test('WM-IDN-009: choosing another From swaps an untouched signature and keeps an edited body', async ({
  page,
  browserName,
}) => {
  await patchIdentity(base(), ALICE, primary.id, { textSignature: 'Primary sig' })
  await patchIdentity(base(), ALICE, alias.id, { textSignature: 'Alias sig' })
  await loginSuite(page, browserName)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  const message = compose.getByLabel('Message')
  const from = compose.getByLabel('From')
  await from.selectOption({ value: primary.id })
  await expect(message).toHaveValue('\n\n-- \nPrimary sig')
  await from.selectOption({ value: alias.id })
  await expect(message).toHaveValue('\n\n-- \nAlias sig')
  await from.selectOption({ value: primary.id })
  await expect(message).toHaveValue('\n\n-- \nPrimary sig')
  // text typed after the signature is not the signature any more
  await message.press('Control+End')
  await message.pressSequentially(' and more')
  await from.selectOption({ value: alias.id })
  await expect(message).toHaveValue('\n\n-- \nPrimary sig and more')
})

test('WM-IDN-010: a save the server refuses shows its text, not Saved', async ({ page, browserName }) => {
  await loginSuite(page, browserName)
  await page.goto(TAB)
  await page.route('**/jmap/api', async (route) => {
    const body = route.request().postDataJSON() as { methodCalls: [string, { accountId: string }, string][] }
    const call = body.methodCalls.find((c) => c[0] === 'Identity/set')
    if (call === undefined) return route.fallback()
    const update = (call[1] as unknown as { update: Record<string, unknown> }).update
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        methodResponses: [
          [
            'Identity/set',
            {
              accountId: call[1].accountId,
              oldState: '1',
              newState: '1',
              notUpdated: Object.fromEntries(
                Object.keys(update).map((id) => [
                  id,
                  { type: 'serverFail', description: 'The directory is read-only' },
                ]),
              ),
            },
            call[2],
          ],
        ],
        sessionState: 'x',
      }),
    })
  })
  const form = card(page, primary.email)
  await form.getByLabel('Name').fill('Nope')
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form.locator('[aria-live=polite]')).toContainText('The directory is read-only')
  await expect(form.getByText('Saved')).toHaveCount(0)
})

test('WM-IDN-014: the tab has no way to add, delete or rename an address', async ({ page, browserName }) => {
  await loginSuite(page, browserName)
  await page.goto(TAB)
  const forms = page.locator('form.card')
  await expect(forms).toHaveCount(own.length)
  for (const f of await forms.all()) {
    // the editor's formatting toolbar apart, Save is the only button
    await expect(f.getByRole('button')).toHaveCount(9)
    await expect(f.getByRole('toolbar').getByRole('button')).toHaveCount(8)
    await expect(f.locator('.form-foot').getByRole('button')).toHaveText(['Save'])
    await expect(f.locator('input, textarea')).toHaveCount(4)
    await expect(
      f.locator('input[name=name], input[name=replyTo], input[name=bcc], textarea[name=signature]'),
    ).toHaveCount(4)
  }
})

test("WM-IDN-012 and WM-CMP-002 and WM-CMP-018: a delegate sees no card for the owner's address, finds it in From as (shared), and writes from their own mail screen", async ({
  page,
  browser,
  browserName,
}, info) => {
  test.skip(info.project.name !== 'chromium', 'the delegate is set up in the desktop Settings menus')
  await loginSuite(page, browserName)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Delegation' }).click()
  await page.getByRole('button', { name: 'Add a delegate' }).click()
  const d = page.getByRole('dialog', { name: 'Add a delegate' })
  await d.getByLabel('Find a person').fill('bob')
  await d.getByRole('button', { name: BOB.username }).click()
  const dlg = page.getByRole('dialog', { name: `Delegate: ${BOB.username}` })
  await dlg.getByLabel('Mail').selectOption({ label: 'Can view' })
  await dlg.getByLabel('Sending').selectOption({ label: 'Can send on my behalf' })
  await dlg.getByRole('button', { name: 'Save' }).click()
  await expect(
    page.getByRole('table', { name: 'Delegates' }).getByRole('row').filter({ hasText: BOB.username }),
  ).toContainText('Can send on my behalf')

  const context = await browser.newContext({ baseURL: base(), locale: 'en-US' })
  try {
    const bob = await context.newPage()
    await loginSuite(bob, browserName, BOB)
    await bob.goto('/webmail/#/settings/identities')
    await expect(bob.locator('form.card')).toHaveCount(1)
    await expect(bob.getByRole('form', { name: `Identity ${BOB.username}` })).toBeVisible()
    await expect(bob.getByRole('form', { name: `Identity ${ALICE.username}` })).toHaveCount(0)
    await bob.goto('/webmail/#/')
    await bob.keyboard.press('c')
    const compose = bob.getByRole('region', { name: 'Compose' })
    const options = await compose.getByLabel('From').locator('option').allTextContents()
    expect(options).toContain(`${ALICE.username} (shared)`)
    await compose.getByRole('button', { name: 'Close' }).click()

    // alice's mail is open in bob's screen: Reply is bob's own message
    const subject = unique('Shared mail')
    await addMail(base(), ALICE, { subject, from: [{ name: 'Nina', email: 'nina@example.net' }] })
    // a delegation reaches a signed-in user's account list within its 10 s cache
    const aliceAccount = await accountId(base(), ALICE)
    const row = bob.locator('.row:not(.placeholder)').filter({ hasText: subject })
    await expect(async () => {
      await bob.goto(`/webmail/#/account/${aliceAccount}/`)
      await bob.reload()
      await expect(row).toBeVisible({ timeout: 1500 })
    }).toPass({ timeout: 30_000 })
    await row.click()
    await expect(bob.locator('.thread-subject')).toHaveText(subject)
    await bob.locator('.reply-bar').getByRole('button', { name: 'Reply', exact: true }).click()
    await expect(compose.locator('input[name=subject]')).toHaveValue(`Re: ${subject}`)
    const from = await compose.getByLabel('From').evaluate((s: HTMLSelectElement) => s.selectedOptions[0]?.textContent)
    // the message was addressed to alice, and bob may send as her: the reply starts from that address, in bob's own compose
    expect(from).toBe(`${ALICE.username} (shared)`)
    expect(await compose.getByLabel('From').locator('option').allTextContents()).toContain(BOB.username)
  } finally {
    await context.close()
  }
})
