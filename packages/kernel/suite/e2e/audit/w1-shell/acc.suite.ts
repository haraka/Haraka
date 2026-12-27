import type { Page } from '@playwright/test'
import { evidence, expect, listRows, suiteSignIn, test } from './kit.ts'
import { ALICE, BOB, useSuite } from './suite.ts'

let aliceAccount = ''
let aliceInbox = ''
const suite = useSuite({
  prepare: async (s) => {
    aliceAccount = await s.accountId(ALICE)
    // bob may list, read and keep the seen flag in alice's account, and see her calendars and address books
    await s.admin('PUT', `/accounts/${aliceAccount}/shares/${BOB.username}`, {
      rights: { mailbox: 'lrs', calendar: 'lr', addressbook: 'lr' },
    })
    await s.mail([
      { subject: 'Alice private one', at: '2026-11-03T10:00:00Z', seen: false },
      { subject: 'Alice private two', at: '2026-11-02T10:00:00Z', seen: false },
    ])
    aliceInbox = (await s.boxes()).inbox as string
  },
})

const shared = (page: Page) => page.getByRole('region', { name: ALICE.username })

/** What the server stored for alice's mail, as `who` sees it (the seen flag is each user's own in a shared account). */
async function aliceMail(
  who: { username: string; password: string } = ALICE,
): Promise<{ subject: string; keywords: Record<string, boolean>; inInbox: boolean }[]> {
  const [, got] = await suite.callAs(who, [
    ['Email/query', { accountId: aliceAccount, filter: {} }, 'q'],
    [
      'Email/get',
      {
        accountId: aliceAccount,
        '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
        properties: ['subject', 'keywords', 'mailboxIds'],
      },
      'g',
    ],
  ])
  return (
    (got?.[1].list ?? []) as {
      subject: string
      keywords: Record<string, boolean>
      mailboxIds: Record<string, boolean>
    }[]
  )
    .map((e) => ({ subject: e.subject, keywords: e.keywords, inInbox: e.mailboxIds[aliceInbox] === true }))
    .sort((a, b) => a.subject.localeCompare(b.subject))
}

test.describe.configure({ mode: 'serial' })

test("WM-ACC-001: a shared account opens in the same list and reader, its links stay inside the account and compose stays bob's own", async ({
  page,
}) => {
  await suiteSignIn(page, BOB)
  await shared(page).locator('[data-shared=Inbox] .folder-link').click()
  await expect(page).toHaveURL(new RegExp(`#/account/${aliceAccount}/mailbox/`))
  await expect(page.locator('.list-pane').locator('xpath=..')).toHaveAttribute('data-account', aliceAccount)
  await expect(listRows(page)).toHaveCount(2)
  await listRows(page).filter({ hasText: 'Alice private one' }).click()
  await expect(page).toHaveURL(new RegExp(`#/account/${aliceAccount}/mailbox/.+/thread/`))
  await expect(page.locator('.thread-subject')).toHaveText('Alice private one')
  await page.reload()
  await expect(page.locator('.thread-subject')).toHaveText('Alice private one')
  await page.getByRole('button', { name: 'Compose' }).click()
  const compose = page.getByRole('region', { name: 'Compose' })
  await expect(compose.getByLabel('From')).toContainText(BOB.username)
  await expect(compose.getByLabel('From').locator('option:checked')).not.toContainText(ALICE.username)
})

test('WM-ACC-002: a folder shared read-only offers no archive, delete, move or flag, and a short row menu', async ({
  page,
}) => {
  await suiteSignIn(page, BOB)
  await shared(page).locator('[data-shared=Inbox] .folder-link').click()
  await expect(listRows(page)).toHaveCount(2)
  await listRows(page).first().click()
  const bar = page.getByRole('toolbar', { name: 'Actions' })
  await page.getByRole('button', { name: 'Back' }).click()
  for (const name of ['Archive', 'Delete', 'Spam', 'Move to', 'Flag'])
    await expect(bar.getByRole('button', { name, exact: true }), name).toHaveCount(0)
  await expect(bar.getByRole('button', { name: /^Mark (un)?read$/ })).toBeVisible()
  await listRows(page).first().click({ button: 'right' })
  const menu = page.getByRole('menu', { name: 'Conversation' })
  await expect(menu.getByRole('menuitem', { name: 'Open', exact: true })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'Reply', exact: true })).toBeVisible()
  for (const name of ['Archive', 'Delete', 'Report spam', 'Flag', 'Move to'])
    await expect(menu.getByRole('menuitem', { name }), name).toHaveCount(0)
})

test('WM-ACC-003: e, s and # do nothing in a shared account; g, / ? and Shift+C still work', async ({ page }) => {
  await suiteSignIn(page, BOB)
  await shared(page).locator('[data-shared=Inbox] .folder-link').click()
  await expect(listRows(page)).toHaveCount(2)
  const before = await aliceMail()
  await page.keyboard.press('j')
  for (const key of ['e', 's', '#', '!', 'y']) await page.keyboard.press(key)
  await expect(page.getByRole('status')).toHaveCount(0)
  await expect(listRows(page)).toHaveCount(2)
  await expect(page.locator('.row .flag')).toHaveCount(0)
  expect(await aliceMail()).toEqual(before)
  await page.keyboard.press('?')
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.keyboard.press('/')
  await expect(page.getByLabel('Search mail')).toBeFocused()
  await page.keyboard.press('Escape')
  await page.keyboard.press('g')
  await page.keyboard.press('i')
  await expect(page).not.toHaveURL(/#\/account\//)
  // Shift+C marks the shared folder read: bob has the seen right there
  await shared(page).locator('[data-shared=Inbox] .folder-link').click()
  await expect(listRows(page)).toHaveCount(2)
  await suite.mail([{ subject: 'Alice unread now', at: '2026-11-04T10:00:00Z', seen: false }])
  await page.reload()
  await expect(listRows(page)).toHaveCount(3)
  await expect.poll(async () => (await aliceMail(BOB)).filter((m) => !m.keywords.$seen).length).toBeGreaterThan(0)
  await page.keyboard.press('Shift+C')
  await expect(page.getByRole('status')).toContainText(/Marked \d+ messages? in Inbox read/)
  await expect.poll(async () => (await aliceMail(BOB)).filter((m) => !m.keywords.$seen).length).toBe(0)
  // the seen flag is bob's own: alice still has her mail unread
  expect((await aliceMail()).filter((m) => !m.keywords.$seen).length).toBeGreaterThan(0)
})

test("WM-ACC-004: My calendars and My contacts lead back from a shared account to bob's own", async ({ page }) => {
  await suiteSignIn(page, BOB)
  await page.getByRole('tab', { name: 'Calendar' }).click()
  const group = page.getByRole('region', { name: ALICE.username })
  await group.getByRole('button', { name: `Manage ${ALICE.username}` }).click()
  await group.getByLabel('Show Calendar').check()
  await group.getByRole('button', { name: 'Done' }).click()
  await group.getByRole('button', { name: 'Calendar', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`#/account/${aliceAccount}/calendar`))
  await expect(page.getByRole('button', { name: 'New event' })).toHaveCount(0)
  await page.getByRole('button', { name: 'My calendars' }).click()
  await expect(page).not.toHaveURL(/#\/account\//)
  await expect(page.getByRole('button', { name: 'New event' })).toBeVisible()
  await page.getByRole('tab', { name: 'Contacts' }).click()
  const people = page.getByRole('region', { name: ALICE.username })
  await people.getByRole('button', { name: `Manage ${ALICE.username}` }).click()
  await people.locator('input[type=checkbox]').first().check()
  await people.getByRole('button', { name: 'Done' }).click()
  await people.locator('[data-shared], button:not([aria-label^=Manage])').first().click()
  await expect(page).toHaveURL(new RegExp(`#/account/${aliceAccount}/contacts`))
  await page.getByRole('button', { name: 'My contacts' }).click()
  await expect(page).not.toHaveURL(/#\/account\//)
  await expect(page.getByRole('button', { name: /New contact/ })).toBeVisible()
})

test("WM-ACC-005: settings and scheduled ignore the account prefix and open bob's own", async ({ page }) => {
  await suiteSignIn(page, BOB)
  await page.goto(`/webmail/#/account/${aliceAccount}/settings`)
  await expect(page.getByRole('heading', { name: 'Identities & signatures' })).toBeVisible()
  await expect(page.getByRole('heading', { name: BOB.username })).toBeVisible()
  await expect(page.getByLabel('Name')).toHaveValue(BOB.username)
  await page.goto(`/webmail/#/account/${aliceAccount}/scheduled`)
  await expect(page.getByRole('heading', { name: 'Scheduled' })).toBeVisible()
  await expect(page.getByText('Nothing is scheduled')).toBeVisible()
})

test('WM-ACC-003: Escape closes a compose opened while a shared account is on screen', async ({ page }) => {
  test.fail(true, 'BUG w1-shell-01: Esc and Ctrl+Enter do nothing in compose while a shared account is on screen')
  await suiteSignIn(page, BOB)
  await shared(page).locator('[data-shared=Inbox] .folder-link').click()
  await expect(listRows(page).first()).toBeVisible()
  await page.getByRole('button', { name: 'Compose' }).click()
  await expect(page.getByRole('region', { name: 'Compose' })).toBeVisible()
  await page.keyboard.press('Escape')
  await evidence(page, 'w1-shell-01')
  await expect(page.getByRole('region', { name: 'Compose' })).toBeHidden({ timeout: 2000 })
})

test('WM-ACC-003: Ctrl+Enter sends a compose opened while a shared account is on screen', async ({ page }) => {
  test.fail(true, 'BUG w1-shell-01: Esc and Ctrl+Enter do nothing in compose while a shared account is on screen')
  await suiteSignIn(page, BOB)
  await shared(page).locator('[data-shared=Inbox] .folder-link').click()
  await page.getByRole('button', { name: 'Compose' }).click()
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.locator('input[name=to]').fill(BOB.username)
  await compose.getByLabel('Subject').fill('Sent by keyboard from a shared view')
  await page.keyboard.press('Control+Enter')
  await expect(compose).toBeHidden({ timeout: 2000 })
})

test("WM-ACC-003: control for the two bugs above: in bob's own inbox Escape closes compose and Ctrl+Enter sends it", async ({
  page,
}) => {
  await suiteSignIn(page, BOB)
  await page.getByRole('button', { name: 'Compose' }).click()
  const compose = page.getByRole('region', { name: 'Compose' })
  await page.keyboard.press('Escape')
  await expect(compose).toBeHidden()
  await page.getByRole('button', { name: 'Compose' }).click()
  await compose.locator('input[name=to]').fill(BOB.username)
  await compose.getByLabel('Subject').fill('Sent by keyboard from the own inbox')
  await page.keyboard.press('Control+Enter')
  await expect(compose).toBeHidden()
})
