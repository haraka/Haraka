import type { Page } from '@playwright/test'
import { SmtpClient } from '../../../test/idn/support/wire.ts'
import { createCard, jmap, accountId, waitForSubject } from '../../../test/idn/support/jmap.ts'
import { ANNA, BEN, type Bed, expect, IDN, knownBug, test, webmailSignIn } from './fixtures.ts'

/** Areas D and I in the webmail: IDN addresses in lists, readers, compose, contacts and search. */

const compose = (page: Page) => page.getByRole('region', { name: 'Compose' })
const user = (who: typeof ANNA) => ({ username: who.username, password: who.password })

let stamp = 0
const unique = (p: string) => `${p} ${Date.now().toString(36)}-${++stamp}`

/** Delivers a message over SMTP, as an outside sender. */
async function inbound(
  bed: Bed,
  opts: { to: string; mailFrom: string; headers: string; subject: string; utf8?: boolean },
): Promise<void> {
  const c = await SmtpClient.connect(bed.port('mx'))
  await c.ehlo()
  await c.cmd(`MAIL FROM:<${opts.mailFrom}>${opts.utf8 ? ' SMTPUTF8' : ''}`)
  await c.cmd(`RCPT TO:<${opts.to}>`)
  const reply = await c.data(
    `${opts.headers}\nSubject: ${opts.subject}\nMessage-ID: <${opts.subject.replaceAll(' ', '-')}@x.example>\nDate: Mon, 28 Dec 2026 10:00:00 +0000\n\nbody\n`,
  )
  c.close()
  expect(reply.text).toMatch(/^250 /)
}

test('WM-IDN-001: sign-in with the A-label address works', async ({ page }) => {
  await webmailSignIn(page, ANNA)
})

// Chromium's type=email field sends the Punycode form of the domain, so the page works where /auth/login refuses the U-label (IDN-AUTH-1)
test('WM-IDN-002: sign-in with the U-label address works in the page', async ({ page }) => {
  await webmailSignIn(page, { username: `anna@${IDN.u}`, password: ANNA.password })
})

test('WM-IDN-003: the message list shows an A-label sender without a name in its U-label form', async ({
  page,
  bed,
}) => {
  knownBug('IDN-UI-1', 'the list shows plain@xn--bcher-kva.example')
  const subject = unique('plain sender')
  await inbound(bed, {
    to: `anna@${IDN.a}`,
    mailFrom: `plain@${IDN.a}`,
    headers: `From: plain@${IDN.a}\nTo: anna@${IDN.a}`,
    subject,
  })
  await webmailSignIn(page, ANNA)
  const row = page.locator('.row:not(.placeholder)', { hasText: subject })
  await expect(row).toContainText(`plain@${IDN.u}`)
})

test('WM-IDN-004: the reader shows the recipients in their U-label form', async ({ page, bed }) => {
  knownBug('IDN-UI-1', 'the reader shows anna@xn--bcher-kva.example')
  const subject = unique('reader forms')
  await inbound(bed, {
    to: `anna@${IDN.a}`,
    mailFrom: `plain@${IDN.a}`,
    headers: `From: Pia <plain@${IDN.a}>\nTo: anna@${IDN.a}`,
    subject,
  })
  await webmailSignIn(page, ANNA)
  await page.locator('.row:not(.placeholder)', { hasText: subject }).click()
  await expect(page.locator('.message.expanded')).toContainText(`anna@${IDN.u}`)
})

test('WM-IDN-005: Compose offers the From identity in its U-label form', async ({ page }) => {
  knownBug('IDN-UI-1', 'the From select reads anna <anna@xn--bcher-kva.example>')
  await webmailSignIn(page, ANNA)
  await page.keyboard.press('c')
  await expect(compose(page).getByLabel('From')).toBeVisible()
  const text = await compose(page)
    .getByLabel('From')
    .evaluate((s: HTMLSelectElement) => s.selectedOptions[0]?.textContent ?? '')
  expect(text).toContain(IDN.u)
})

test('WM-IDN-006: a message to the A-label address of a local user arrives, and the Sent copy is kept', async ({
  page,
  bed,
}) => {
  const subject = unique('to a-label')
  await webmailSignIn(page, ANNA)
  await page.keyboard.press('c')
  await compose(page).locator('input[name=to]').fill(`ben@${IDN.a}`)
  await compose(page).locator('input[name=subject]').fill(subject)
  await compose(page).getByLabel('Message').fill('hello')
  await compose(page).getByRole('button', { name: 'Send', exact: true }).click()
  await expect(compose(page)).toHaveCount(0)
  expect(await waitForSubject(bed, user(BEN), subject, 15_000)).toBeDefined()
})

test("WM-IDN-007: a message to the U-label address of a local user arrives in that user's Inbox", async ({
  page,
  bed,
}) => {
  knownBug('IDN-SUB-2', 'the message is queued for the internet and never reaches the local Inbox')
  const subject = unique('to u-label')
  await webmailSignIn(page, ANNA)
  await page.keyboard.press('c')
  await compose(page).locator('input[name=to]').fill(`ben@${IDN.u}`)
  await compose(page).locator('input[name=subject]').fill(subject)
  await compose(page).getByLabel('Message').fill('hello')
  await compose(page).getByRole('button', { name: 'Send', exact: true }).click()
  await expect(compose(page)).toHaveCount(0)
  expect(await waitForSubject(bed, user(BEN), subject, 15_000)).toBeDefined()
})

test('WM-IDN-008: Reply to a sender with a U-label address keeps the address', async ({ page, bed }) => {
  const subject = unique('reply u-label')
  await inbound(bed, {
    to: `anna@${IDN.a}`,
    mailFrom: `jürgen@${IDN.u}`,
    utf8: true,
    headers: `From: Jürgen <jürgen@${IDN.u}>\nTo: anna@${IDN.a}`,
    subject,
  })
  await webmailSignIn(page, ANNA)
  await page.locator('.row:not(.placeholder)', { hasText: subject }).click()
  await page.locator('.reply-bar').getByRole('button', { name: 'Reply', exact: true }).click()
  await expect(compose(page).locator('input[name=to]')).toHaveValue(new RegExp(`jürgen@${IDN.u}`))
})

test('WM-IDN-009: Reply all drops me when my address is written with the other form of the domain', async ({
  page,
  bed,
}) => {
  knownBug('IDN-UI-2', 'Reply all keeps ben@bücher.example in the recipients of the reply')
  const subject = unique('reply all forms')
  await inbound(bed, {
    to: `ben@${IDN.a}`,
    mailFrom: `plain@${IDN.a}`,
    utf8: false,
    headers: `From: Pia <plain@${IDN.a}>\nTo: anna@${IDN.a}\nCc: ben@${IDN.u}`,
    subject,
  })
  await webmailSignIn(page, BEN)
  await page.locator('.row:not(.placeholder)', { hasText: subject }).click()
  await page.locator('.reply-bar').getByRole('button', { name: 'Reply all' }).click()
  const all = `${await compose(page).locator('input[name=to]').inputValue()}|${await compose(page).getByRole('combobox', { name: 'Cc', exact: true }).inputValue()}`
  expect(all).toContain('plain@')
  expect(all).toContain('anna@')
  expect(all).not.toMatch(/ben@/)
})

test.describe('contacts and suggestions', () => {
  const suggestions = (page: Page) => page.locator('#to-suggestions').getByRole('option')

  test.beforeAll(async ({ bed }) => {
    await createCard(bed, user(ANNA), 'Maria Weber', `maria@${IDN.a}`)
    await createCard(bed, user(ANNA), 'Moritz Fischer', `moritz@${IDN.u}`)
  })

  test('WM-IDN-010: typing the domain in its U-label form suggests a contact stored with the U-label', async ({
    page,
  }) => {
    await webmailSignIn(page, ANNA)
    await page.keyboard.press('c')
    await compose(page).locator('input[name=to]').fill('moritz')
    await expect(suggestions(page)).toHaveCount(1)
  })

  test('WM-IDN-011: typing the U-label domain suggests a contact stored with the A-label', async ({ page }) => {
    knownBug('IDN-UI-3', 'no suggestion for maria@bücher.example: the contact holds the A-label')
    await webmailSignIn(page, ANNA)
    await page.keyboard.press('c')
    await compose(page).locator('input[name=to]').fill(`maria@${IDN.u}`)
    await expect(suggestions(page)).toHaveCount(1)
  })

  test('WM-IDN-012: typing the A-label domain suggests a contact stored with the U-label', async ({ page }) => {
    knownBug('IDN-UI-3', 'no suggestion for moritz@xn--bcher-kva.example: the contact holds the U-label')
    await webmailSignIn(page, ANNA)
    await page.keyboard.press('c')
    await compose(page).locator('input[name=to]').fill(`moritz@${IDN.a}`)
    await expect(suggestions(page)).toHaveCount(1)
  })
})

test.describe('search', () => {
  const subject = unique('search forms')
  const search = async (page: Page, query: string) => {
    const box = page.getByRole('searchbox').first()
    await box.fill(query)
    await box.press('Enter')
  }
  const row = (page: Page) => page.locator('.row:not(.placeholder)', { hasText: subject })

  test.beforeAll(async ({ bed }) => {
    await inbound(bed, {
      to: `anna@${IDN.a}`,
      mailFrom: `jürgen@${IDN.u}`,
      utf8: true,
      headers: `From: Jürgen <jürgen@${IDN.u}>\nTo: anna@${IDN.a}`,
      subject,
    })
  })

  test('WM-IDN-013: searching from:<U-label> finds a message whose From has the U-label', async ({ page }) => {
    await webmailSignIn(page, ANNA)
    await expect(row(page)).toHaveCount(1)
    await expect(async () => {
      await search(page, `from:${IDN.u} subject:"${subject}"`)
      await expect(row(page)).toHaveCount(1, { timeout: 3000 })
    }).toPass({ timeout: 25_000 })
  })

  test('WM-IDN-014: searching from:<A-label> finds a message whose From has the U-label', async ({ page }) => {
    await webmailSignIn(page, ANNA)
    await expect(row(page)).toHaveCount(1)
    await expect(async () => {
      await search(page, `from:${IDN.a} subject:"${subject}"`)
      await expect(row(page)).toHaveCount(1, { timeout: 3000 })
    }).toPass({ timeout: 25_000 })
  })
})

const unused = [jmap, accountId]
void unused
