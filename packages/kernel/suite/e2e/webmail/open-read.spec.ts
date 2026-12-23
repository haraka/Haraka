import { expect, type Page, test } from '@playwright/test'
import { login, reset, rows, serverState } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

const SUBJECT = 'Re: build failures #48'

/** The tab in the background: Playwright's browser keeps every page visible, so the page is told its state. */
async function setVisibility(page: Page, state: 'hidden' | 'visible'): Promise<void> {
  await page.evaluate((state) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    document.dispatchEvent(new Event('visibilitychange'))
  }, state)
}

test('mail that arrives in the open conversation is read at once: the Inbox count and the row do not rise', async ({
  page,
  request,
  isMobile,
}) => {
  await login(page)
  const inbox = page.locator('[data-role=inbox] .count')
  const unread = Number(await inbox.textContent())
  const first = (await serverState(request)).emails.find((e) => e.subject === SUBJECT)
  const row = rows(page).filter({ hasText: SUBJECT })
  await (isMobile ? row.tap() : row.click())
  await expect(page.locator('.thread-subject')).toBeVisible()
  await expect(inbox).toHaveText(String(unread - 1))
  const messages = await page.locator('.message').count()
  await expect.poll(async () => (await serverState(request)).pushStreams).toBeGreaterThan(0)

  await request.post('/__test/deliver', { data: { subject: SUBJECT, inReplyTo: first?.messageId } })
  await expect(page.locator('.message')).toHaveCount(messages + 1)
  await expect
    .poll(
      async () =>
        (await serverState(request)).emails.find((e) => e.subject === SUBJECT && e.messageId.endsWith('@push.example'))
          ?.keywords.$seen,
    )
    .toBe(true)
  await expect(inbox).toHaveText(String(unread - 1))
  await expect(row.first()).not.toHaveClass(/unread/)
})

test('mail that arrives in the open conversation of a hidden tab is read when the tab is shown', async ({
  page,
  request,
  isMobile,
}) => {
  // No frames come to a hidden tab: the title is written from the timer Preact keeps for that, as in a real one.
  await page.addInitScript(() => {
    window.requestAnimationFrame = () => 0
  })
  await login(page)
  const inbox = page.locator('[data-role=inbox] .count')
  const unread = Number(await inbox.textContent())
  const first = (await serverState(request)).emails.find((e) => e.subject === SUBJECT)
  const row = rows(page).filter({ hasText: SUBJECT })
  await (isMobile ? row.tap() : row.click())
  await expect(inbox).toHaveText(String(unread - 1))
  await setVisibility(page, 'hidden')
  await expect.poll(async () => (await serverState(request)).pushStreams).toBeGreaterThan(0)

  await request.post('/__test/deliver', { data: { subject: SUBJECT, inReplyTo: first?.messageId } })
  await expect(page).toHaveTitle(`Inbox (${unread}) – Haraka Webmail`)
  const arrived = (): Promise<boolean | undefined> =>
    serverState(request).then(
      (s) => s.emails.find((e) => e.subject === SUBJECT && e.messageId.endsWith('@push.example'))?.keywords.$seen,
    )
  expect(await arrived()).toBeUndefined()

  await setVisibility(page, 'visible')
  await expect.poll(arrived).toBe(true)
  await expect(page).toHaveTitle('Haraka Webmail')
  await expect(inbox).toHaveText(String(unread - 1))
  await expect(row.first()).not.toHaveClass(/unread/)
})
