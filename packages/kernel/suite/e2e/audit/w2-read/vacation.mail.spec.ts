import { suiteTest as test, expect } from './fixtures.ts'
import { ALICE, BOB, accountId, findEmails, jmap, loginSuite } from './suite.ts'
import { mailSuite, queued, smtpDeliver } from './smtp.ts'

test.describe.configure({ mode: 'serial' })
// the webmail asks for an admin page this suite does not serve
test.beforeEach(({ watch }) => watch.allow(/status of 404/))

/** Makes the senders of one run different from those of an earlier run on the same servers. */
const run = Math.random().toString(36).slice(2, 7)

const send = mailSuite('SEND')
const drop = mailSuite('DROP')

async function setVacation(
  page: import('@playwright/test').Page,
  fields: { subject: string; body?: string; from?: string; until?: string },
): Promise<void> {
  await page.goto('/webmail/#/settings/vacation')
  const form = page.getByRole('form', { name: 'Vacation response' })
  await form.getByLabel('Send an automatic reply').check()
  // every field is filled: the server refuses a null (BUG w2-read-02)
  await form.getByLabel('Subject').fill(fields.subject)
  await form.getByLabel('Message').fill(fields.body ?? 'I am away.')
  await form.getByLabel('From').fill(fields.from ?? local(-1))
  await form.getByLabel('Until').fill(fields.until ?? local(7))
  await form.getByRole('button', { name: 'Save' }).click()
  await expect(form.getByText('Saved')).toBeVisible()
}

const local = (offsetDays: number): string => {
  const d = new Date(Date.now() + offsetDays * 86_400_000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const arrived = (base: string, subject: string) =>
  expect.poll(async () => (await findEmails(base, ALICE, subject)).length, { timeout: 30_000 })

const repliesTo = async (queue: string, address: string) =>
  (await queued(queue)).filter((q) => q.to.includes(address) && /^Subject: .*/m.test(q.raw) && q.from !== address)

test.describe('a server that answers any sender', () => {
  test.use({ baseURL: send.base })

  test('WM-VAC-012: the auto-reply goes out once per sender, with the subject and text from the form', async ({
    page,
    browserName,
  }) => {
    await loginSuite(page, browserName)
    await setVacation(page, { subject: 'Away this week', body: 'Back on Monday.' })
    const sender = `once-sender-${run}@example.net`
    await smtpDeliver(send.smtp, { from: sender, to: ALICE.username, subject: 'First ask', body: 'hello' })
    await smtpDeliver(send.smtp, { from: sender, to: ALICE.username, subject: 'Second ask', body: 'hello again' })
    await arrived(send.base, 'First ask').toBe(1)
    await arrived(send.base, 'Second ask').toBe(1)
    await expect.poll(async () => (await repliesTo(send.queue, sender)).length).toBe(1)
    const [reply] = await repliesTo(send.queue, sender)
    expect(reply?.raw).toMatch(/^Subject: Away this week/m)
    expect(reply?.raw).toContain('Back on Monday.')
    expect(await repliesTo(send.queue, sender)).toHaveLength(1)
  })

  test('WM-VAC-010: with no subject the reply is "Auto: " and the original subject (RFC 5230 §4.3); with no message nothing is sent', async () => {
    // the form cannot save an empty subject or message (BUG w2-read-02): the settings are made as a client that sends nothing else would
    const id = await accountId(send.base, BOB)
    const update = async (patch: Record<string, unknown>) => {
      const [[, res]] = await jmap(send.base, BOB, [
        ['VacationResponse/set', { accountId: id, update: { singleton: patch } }, 's'],
      ])
      expect(res.notUpdated).toBeNull()
    }
    const silent = `no-message-${run}@example.net`
    await update({ isEnabled: true })
    await smtpDeliver(send.smtp, { from: silent, to: BOB.username, subject: 'Anybody there', body: 'hello' })
    await expect
      .poll(async () => (await findEmails(send.base, BOB, 'Anybody there')).length, { timeout: 30_000 })
      .toBe(1)
    expect(await repliesTo(send.queue, silent)).toHaveLength(0)
    const talker = `with-message-${run}@example.net`
    await update({ textBody: 'I am away.' })
    await smtpDeliver(send.smtp, { from: talker, to: BOB.username, subject: 'Anybody home', body: 'hello' })
    await expect.poll(async () => (await repliesTo(send.queue, talker)).length).toBe(1)
    expect((await repliesTo(send.queue, talker))[0]?.raw).toMatch(/^Subject: Auto: Anybody home/m)
  })

  test('WM-VAC-013: replies only inside the From to Until window', async ({ page, browserName }) => {
    await loginSuite(page, browserName)
    const early = `before-window-${run}@example.net`
    const late = `after-window-${run}@example.net`
    const inside = `inside-window-${run}@example.net`
    await setVacation(page, { subject: 'Not yet', from: local(1), until: local(2) })
    await smtpDeliver(send.smtp, { from: early, to: ALICE.username, subject: 'Before the window', body: 'x' })
    await setVacation(page, { subject: 'Too late', from: local(-3), until: local(-2) })
    await smtpDeliver(send.smtp, { from: late, to: ALICE.username, subject: 'After the window', body: 'x' })
    await setVacation(page, { subject: 'In the window', from: local(-1), until: local(1) })
    await smtpDeliver(send.smtp, { from: inside, to: ALICE.username, subject: 'Inside the window', body: 'x' })
    for (const s of ['Before the window', 'After the window', 'Inside the window']) await arrived(send.base, s).toBe(1)
    await expect.poll(async () => (await repliesTo(send.queue, inside)).length).toBe(1)
    expect((await repliesTo(send.queue, inside))[0]?.raw).toMatch(/^Subject: In the window/m)
    expect(await repliesTo(send.queue, early)).toHaveLength(0)
    expect(await repliesTo(send.queue, late)).toHaveLength(0)
  })
})

test.describe('a server that answers only verified senders', () => {
  test.use({ baseURL: drop.base })

  test('WM-VAC-012: a sender that passed no check gets no auto-reply', async ({ page, browserName }) => {
    await loginSuite(page, browserName)
    await setVacation(page, { subject: 'Away this week', body: 'Back on Monday.' })
    const sender = `unverified-sender-${run}@example.net`
    await smtpDeliver(drop.smtp, { from: sender, to: ALICE.username, subject: 'Unverified ask', body: 'hello' })
    await arrived(drop.base, 'Unverified ask').toBe(1)
    expect(await repliesTo(drop.queue, sender)).toHaveLength(0)
  })
})
