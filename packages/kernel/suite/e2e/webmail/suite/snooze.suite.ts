import { expect, type Page, test } from '@playwright/test'
import { ALICE } from './global-setup.ts'

/** Imported by a computed path, as in global-setup.ts. */
const suiteServer = '../../../test/webmail/support/suite-server.ts'

type Jmap = (base: string, calls: unknown[]) => Promise<[string, Record<string, unknown>, string][]>

const rows = (page: Page) => page.locator('.row:not(.placeholder)')
const picker = (page: Page) => page.getByRole('dialog', { name: 'Snooze until' })

test.describe.configure({ mode: 'serial' })

async function login(page: Page): Promise<void> {
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(ALICE.username)
  await page.getByLabel('Password').fill(ALICE.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

/** A JMAP call to the suite as alice, for what the test sets up behind the page's back; `accountId` is filled in. */
async function call<T = Record<string, unknown>>(calls: [string, Record<string, unknown>, string][]): Promise<T[]> {
  const { jmap } = (await import(suiteServer)) as { jmap: Jmap }
  const base = process.env.WEBMAIL_SUITE_URL as string
  const basic = `Basic ${Buffer.from(`${ALICE.username}:${ALICE.password}`).toString('base64')}`
  const session = (await (await fetch(`${base}/.well-known/jmap`, { headers: { authorization: basic } })).json()) as {
    primaryAccounts: Record<string, string>
  }
  const accountId = session.primaryAccounts['urn:ietf:params:jmap:mail']
  const responses = await jmap(
    base,
    calls.map(([name, args, id]) => [name, { accountId, ...args }, id]),
  )
  return responses.map(([, result]) => result as T)
}

/** An unread message in alice's Inbox; returns its id. */
async function deliver(subject: string): Promise<string> {
  const [boxes] = await call<{ list: { id: string; role: string }[] }>([['Mailbox/get', { properties: ['role'] }, 'm']])
  const inbox = boxes?.list.find((m) => m.role === 'inbox')?.id as string
  const [set] = await call<{ created: Record<string, { id: string }> }>([
    [
      'Email/set',
      {
        create: {
          c: {
            mailboxIds: { [inbox]: true },
            from: [{ email: 'carol@suite.test', name: 'Carol' }],
            to: [{ email: ALICE.username }],
            subject,
            bodyValues: { b: { value: `Body of ${subject}` } },
            textBody: [{ partId: 'b', type: 'text/plain' }],
          },
        },
      },
      's',
    ],
  ])
  return set?.created.c?.id as string
}

test('snooze from the row, find it in the Snoozed folder with its time, and unsnooze', async ({ page }) => {
  const subject = `Snooze by hand ${Date.now()}`
  await deliver(subject)
  await login(page)
  const row = rows(page).filter({ hasText: subject })
  await row.hover()
  await row.getByRole('button', { name: 'Snooze' }).click()
  await picker(page)
    .getByRole('menuitem', { name: /Tomorrow/ })
    .click()
  await expect(page.getByRole('status')).toContainText('Snoozed 1 conversation until')
  await expect(rows(page).filter({ hasText: subject })).toHaveCount(0)
  await page.reload()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
  await page
    .getByRole('navigation', { name: 'Folders' })
    .getByRole('button', { name: /^Snoozed/ })
    .click()
  const snoozed = rows(page).filter({ hasText: subject })
  await expect(snoozed).toHaveCount(1)
  await expect(snoozed.locator('.snooze-chip')).toContainText(/^Until /)
  await snoozed.click()
  await page.locator('.reader-bar').getByRole('button', { name: 'Unsnooze' }).click()
  await expect(snoozed).toHaveCount(0)
  await page
    .getByRole('navigation', { name: 'Folders' })
    .getByRole('button', { name: /^Inbox/ })
    .click()
  await expect(rows(page).filter({ hasText: subject })).toHaveCount(1)
})

test('the server wakes snoozed mail by itself: unread, at the top, with the page open', async ({ page }) => {
  const subject = `Snooze wakes ${Date.now()}`
  const id = await deliver(subject)
  await login(page)
  await expect(rows(page).first().locator('.subject')).toHaveText(subject)
  const until = new Date(Date.now() + 5000).toISOString().replace(/\.\d+Z$/, 'Z')
  await call([['Email/set', { update: { [id]: { snoozed: { until } } } }, 's']])
  await expect(rows(page).filter({ hasText: subject })).toHaveCount(0)
  // the waker's timer fires, and the push moves the page
  await expect(rows(page).first().locator('.subject')).toHaveText(subject, { timeout: 30_000 })
  await expect(rows(page).first()).toHaveClass(/unread/)
})
