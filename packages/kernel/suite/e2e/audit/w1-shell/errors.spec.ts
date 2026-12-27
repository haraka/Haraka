import type { Page } from '@playwright/test'
import { useFake } from './fake.ts'
import { expect, fakeLogin, listRows, test } from './kit.ts'
import { reset, serverState } from '../../webmail/support.ts'

useFake({ webmail: { undo_send: '1s' } })
test.beforeEach(async ({ request }) => reset(request))

/** Answers every Email/set of the page with a JMAP method error, as a server that refuses would. */
async function refuseWrites(page: Page, type: string): Promise<void> {
  await page.route('**/jmap/api', async (route) => {
    const body = route.request().postDataJSON() as { methodCalls: [string, unknown, string][] }
    const write = body.methodCalls.filter(([name]) => name === 'Email/set')
    if (write.length === 0) return route.fallback()
    await route.fulfill({
      json: { methodResponses: write.map(([, , id]) => ['error', { type }, id]), sessionState: 'x' },
    })
  })
}

test('WM-PWA-010: with the network down an action says it cannot reach the server and rolls back; a send fails with Open draft', async ({
  page,
  context,
  request,
  problems,
}) => {
  problems.allow.push(/requestfailed|ERR_INTERNET_DISCONNECTED/, /console: Failed to load resource/)
  await fakeLogin(page)
  const subject = (await listRows(page).first().locator('.subject').textContent()) as string
  await context.setOffline(true)
  await page.keyboard.press('j')
  await page.keyboard.press('e')
  await expect(page.getByRole('status')).toContainText('Cannot reach the server')
  await expect(page.locator('.toast')).toHaveClass(/error/)
  await expect(listRows(page).first().locator('.subject')).toHaveText(subject)
  await context.setOffline(false)
  expect((await serverState(request)).emails.find((e) => e.subject === subject)?.mailboxes).toEqual(['Inbox'])
  // a send whose network goes away inside the undo window
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.locator('input[name=to]').fill('bob@example.net')
  await compose.getByLabel('Subject').fill('Offline send')
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await context.setOffline(true)
  const failed = page.locator('.pending-send').filter({ hasText: /Couldn.t send/ })
  await expect(failed).toContainText('Cannot reach the server', { timeout: 20_000 })
  await context.setOffline(false)
  await failed.getByRole('button', { name: 'Open draft' }).click()
  await expect(page.getByRole('region', { name: 'Compose' }).getByLabel('Subject')).toHaveValue('Offline send')
})

const SENTENCES: [string, string][] = [
  ['forbidden', 'You are not allowed to do that.'],
  ['notFound', 'That no longer exists.'],
  ['tooLarge', 'That is too large for this server.'],
  ['rateLimit', 'Too many requests. Try again in a moment.'],
  ['serverUnavailable', 'The server is busy. Try again.'],
  ['overQuota', 'Not enough storage. Delete messages or empty the Trash.'],
  ['accountReadOnly', 'This account is read-only.'],
]

test('WM-PWA-012: each server refusal of a mail action reads as its sentence, and the list is put back', async ({
  page,
}) => {
  await fakeLogin(page)
  for (const [type, sentence] of SENTENCES) {
    await refuseWrites(page, type)
    const subject = (await listRows(page).first().locator('.subject').textContent()) as string
    await page.keyboard.press('j')
    await page.keyboard.press('s')
    await expect(page.getByRole('status')).toContainText(sentence)
    await expect(page.locator('.toast')).toHaveClass(/error/)
    await expect(listRows(page).first().locator('.flag')).toHaveCount(0)
    expect(await listRows(page).first().locator('.subject').textContent(), type).toBe(subject)
    await page.unroute('**/jmap/api')
    await page.getByRole('button', { name: 'Dismiss' }).click()
  }
})

test('WM-PWA-012: an HTTP problem answer (RFC 7807 body) of the JMAP endpoint is told in the same sentence', async ({
  page,
  problems,
}) => {
  problems.allow.push(/429/)
  await fakeLogin(page)
  await page.route('**/jmap/api', (route) =>
    route
      .request()
      .postDataJSON()
      .methodCalls.some(([n]: string[]) => n === 'Email/set')
      ? route.fulfill({ status: 429, json: { type: 'rateLimit', status: 429 } })
      : route.fallback(),
  )
  await page.keyboard.press('j')
  await page.keyboard.press('s')
  await expect(page.getByRole('status')).toContainText('Too many requests. Try again in a moment.')
})
