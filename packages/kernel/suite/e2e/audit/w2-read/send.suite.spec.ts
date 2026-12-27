import { suiteTest, instantTest, expect, knownBug, evidence } from './fixtures.ts'
import {
  ALICE,
  BOB,
  addMail,
  findEmails,
  identities,
  jmap,
  accountId,
  loginSuite,
  mailboxByRole,
  openMail,
  unique,
  sendMessage,
} from './suite.ts'
import { mailSuite, queued } from './smtp.ts'
import type { Page } from '@playwright/test'

const slow = () => process.env.W2_SUITE_URL as string
const instant = () => process.env.W2_SUITE0_URL as string
const bobHas = (base: string, subject: string) =>
  expect.poll(async () => (await findEmails(base, BOB, subject)).length, { timeout: 30_000 })

async function writeAndSend(page: Page, to: string, subject: string): Promise<void> {
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.locator('input[name=to]').fill(to)
  await compose.locator('input[name=subject]').fill(subject)
  await compose.getByLabel('Message').fill('body')
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(compose).toHaveCount(0)
}

suiteTest(
  'WM-SND-002: Undo cancels the message the server holds, brings back the compose pane as it was, and the draft is in Drafts',
  async ({ page, browserName }) => {
    const undone = unique('Undone')
    const later = unique('Sent after the undo')
    await loginSuite(page, browserName)
    await page.keyboard.press('c')
    const compose = page.getByRole('region', { name: 'Compose' })
    await compose.locator('input[name=to]').fill(BOB.username)
    await compose.locator('input[name=subject]').fill(undone)
    await compose.getByLabel('Message').fill('Please do not send me.')
    await compose
      .locator('input[type=file]')
      .setInputFiles({ name: 'kept.txt', mimeType: 'text/plain', buffer: Buffer.from('kept') })
    await expect(compose.locator('.att-name')).toHaveText('kept.txt')
    await compose.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(compose).toHaveCount(0)
    await page.locator('.pending-send').getByRole('button', { name: 'Undo' }).click()
    await expect(compose.locator('input[name=subject]')).toHaveValue(undone)
    await expect(compose.getByLabel('Message')).toHaveValue('Please do not send me.')
    await expect(compose.locator('.att-name')).toHaveText('kept.txt')
    await compose.getByRole('button', { name: 'Close' }).click()
    await expect(compose).toHaveCount(0)
    const inDrafts = async () => {
      const drafts = await mailboxByRole(slow(), ALICE, 'drafts')
      return (await findEmails(slow(), ALICE, undone)).filter((e) => e.mailboxIds[drafts]).length
    }
    await expect.poll(inDrafts).toBe(1)
    // a message sent after it is held for the same time: when that one has arrived, the undone one would have
    await writeAndSend(page, BOB.username, later)
    await bobHas(slow(), later).toBe(1)
    expect((await findEmails(slow(), BOB, undone)).length).toBe(0)
    expect(await inDrafts()).toBe(1)
  },
)

suiteTest(
  'WM-SND-003: Undo as the window ends says it is too late, and the message is sent',
  async ({ page, browserName }) => {
    const subject = unique('Too late')
    await loginSuite(page, browserName)
    await writeAndSend(page, BOB.username, subject)
    const toast = page.locator('.pending-send')
    await expect(toast).toContainText(/Sending in \d+s/)
    // the click reaches the server only once it has let the message go
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route('**/jmap/api', async (route) => {
      if (route.request().postData()?.includes('canceled')) await gate
      return route.fallback()
    })
    await toast.getByRole('button', { name: 'Undo' }).click()
    await bobHas(slow(), subject).toBe(1)
    release()
    await expect(page.getByRole('status').filter({ hasText: 'Too late to undo: the message was sent' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Compose' })).toHaveCount(0)
  },
)

instantTest(
  'WM-SND-006: when the server cannot file the sent message the toast says so, as an error',
  async ({ page, browserName }) => {
    const subject = unique('Not filed')
    await loginSuite(page, browserName)
    // the server's answer to the filing step (RFC 8621 §7.5 onSuccessUpdateEmail) is changed on its way: that failure cannot be provoked in the suite
    await page.route('**/jmap/api', async (route) => {
      if (!route.request().postData()?.includes('EmailSubmission/set')) return route.fallback()
      const response = await route.fetch()
      const body = (await response.json()) as { methodResponses: [string, Record<string, unknown>, string][] }
      const emailSet = body.methodResponses.find((r) => r[0] === 'Email/set')
      const calls = (
        route.request().postDataJSON() as { methodCalls: [string, { create: { send: { emailId: string } } }][] }
      ).methodCalls
      const draftId = calls[0]?.[1].create.send.emailId as string
      if (emailSet !== undefined) {
        emailSet[1].updated = null
        emailSet[1].notUpdated = { [draftId]: { type: 'overQuota', description: 'Mailbox quota exceeded' } }
      }
      return route.fulfill({ response, json: body })
    })
    await writeAndSend(page, BOB.username, subject)
    const toast = page.locator('.toast.error')
    await expect(toast).toContainText('Message sent, but it was not filed in Sent: Mailbox quota exceeded')
    await bobHas(instant(), subject).toBe(1)
  },
)

instantTest(
  'WM-SND-009: with undo_send=0 the message goes at once: no countdown, no Undo',
  async ({ page, browserName }) => {
    const subject = unique('No undo')
    await loginSuite(page, browserName)
    await writeAndSend(page, BOB.username, subject)
    await expect(page.getByRole('status').filter({ hasText: 'Message sent' })).toBeVisible()
    await expect(page.locator('.pending-send')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Undo' })).toHaveCount(0)
    await bobHas(instant(), subject).toBe(1)
    await page.keyboard.press('g')
    await page.keyboard.press('s')
    await expect(page.locator('.row:not(.placeholder)').filter({ hasText: subject })).toHaveCount(1)
  },
)

suiteTest(
  'WM-SND-011: Send later refuses a time under a minute away and one beyond what the server holds',
  async ({ page, browserName }) => {
    await loginSuite(page, browserName)
    await page.keyboard.press('c')
    const compose = page.getByRole('region', { name: 'Compose' })
    await compose.locator('input[name=to]').fill(BOB.username)
    await compose.locator('input[name=subject]').fill(unique('Never scheduled'))
    await compose.getByRole('button', { name: 'Send later' }).click()
    const schedule = page.getByRole('menuitem', { name: 'Schedule' })
    await expect(schedule).toBeDisabled()
    const local = (ms: number) => {
      const d = new Date(Date.now() + ms)
      const pad = (n: number) => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
    }
    await page.getByLabel('Send at').fill(local(20_000))
    await expect(schedule).toBeEnabled()
    await schedule.click()
    await expect(compose.getByRole('alert')).toHaveText('Pick a time at least a minute from now')
    await compose.getByRole('button', { name: 'Send later' }).click()
    await page.getByLabel('Send at').fill(local(5 * 365 * 86_400_000))
    await page.getByRole('menuitem', { name: 'Schedule' }).click()
    await expect(compose.getByRole('alert')).toHaveText(/^The server holds mail for at most \d+ days?$/)
    await expect(compose).toBeVisible()
  },
)

instantTest(
  'WM-SND-014: a sent reply marks the original answered (row icon), a forward marks it forwarded',
  async ({ page, browserName }) => {
    const replied = unique('To be answered')
    const forwarded = unique('To be forwarded')
    const repliedId = await addMail(instant(), ALICE, {
      subject: replied,
      from: [{ name: 'Nina', email: BOB.username }],
    })
    const forwardedId = await addMail(instant(), ALICE, {
      subject: forwarded,
      from: [{ name: 'Nina', email: BOB.username }],
    })
    await loginSuite(page, browserName)
    await openMail(page, replied)
    await page.keyboard.press('r')
    const compose = page.getByRole('region', { name: 'Compose' })
    await compose.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Message sent' })).toBeVisible()
    const id = await accountId(instant(), ALICE)
    const keywords = async (emailId: string): Promise<Record<string, boolean>> => {
      const [[, res]] = await jmap(instant(), ALICE, [
        ['Email/get', { accountId: id, ids: [emailId], properties: ['keywords'] }, 'k'],
      ])
      return (res.list[0] as { keywords: Record<string, boolean> }).keywords
    }
    await expect.poll(async () => (await keywords(repliedId)).$answered).toBe(true)
    await page.evaluate(() => {
      location.hash = '#/'
    })
    const row = page.locator('.row:not(.placeholder)').filter({ hasText: replied })
    await expect(row.getByRole('img', { name: 'Replied' })).toBeVisible()

    await openMail(page, forwarded)
    await page.keyboard.press('f')
    await compose.locator('input[name=to]').fill(BOB.username)
    await compose.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Message sent' }).last()).toBeVisible()
    await expect.poll(async () => (await keywords(forwardedId)).$forwarded).toBe(true)
    expect((await keywords(forwardedId)).$answered).toBeFalsy()
  },
)

const mail = mailSuite('SEND')

suiteTest.describe('an address outside the suite', () => {
  suiteTest.use({ baseURL: mail.base })

  suiteTest(
    'WM-SND-015: a message to an outside address is queued for outbound delivery',
    async ({ page, browserName, watch }) => {
      watch.allow(/status of 404/)
      const subject = unique('To the outside')
      await loginSuite(page, browserName)
      await page.keyboard.press('c')
      const compose = page.getByRole('region', { name: 'Compose' })
      await compose.getByLabel('From').selectOption({ label: ALICE.username })
      await compose.locator('input[name=to]').fill('friend@elsewhere.invalid')
      await compose.locator('input[name=subject]').fill(subject)
      await compose.getByLabel('Message').fill('body')
      await compose.getByRole('button', { name: 'Send', exact: true }).click()
      await expect(compose).toHaveCount(0)
      await expect(page.getByRole('status').filter({ hasText: 'Message sent' })).toBeVisible()
      await expect
        .poll(async () => (await queued(mail.queue)).filter((q) => q.raw.includes(`Subject: ${subject}`)).length)
        .toBe(1)
      const item = (await queued(mail.queue)).find((q) => q.raw.includes(`Subject: ${subject}`))
      expect(item?.to).toEqual(['friend@elsewhere.invalid'])
      expect(item?.from).toBe(ALICE.username)
      expect(item?.raw).toMatch(/^From: .*alice@suite\.test/m)
    },
  )
})
void sendMessage

suiteTest(
  "WM-CMP-002: a new message is from the account's own address unless another is chosen",
  async ({ page, browserName }) => {
    const [first] = await identities(slow(), ALICE)
    // the server lists the identities in the order of their random ids, so which one is first differs per run
    if (first?.email !== ALICE.username)
      knownBug('BUG w2-read-04: the default From is the first identity the server lists, an alias such as postmaster@')
    await loginSuite(page, browserName)
    await page.keyboard.press('c')
    const compose = page.getByRole('region', { name: 'Compose' })
    const chosen = await compose
      .getByLabel('From')
      .evaluate((s: HTMLSelectElement) => s.selectedOptions[0]?.textContent)
    try {
      expect(chosen).toBe(ALICE.username)
    } catch (err) {
      await evidence(page, 'w2-read-04')
      throw err
    }
    const options = await compose.getByLabel('From').locator('option').allTextContents()
    expect(options).toContain(ALICE.username)
    expect(options.length).toBeGreaterThanOrEqual(2)
  },
)
