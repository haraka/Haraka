import { type Browser, expect, type Page, test } from '@playwright/test'
import { ALICE } from './global-setup.ts'

const BOB = { username: 'bob@suite.test', password: 'bob-dev-password' }
const OPERATOR = { username: 'admin@suite.test', password: 'admin-dev-password' }
type Who = { username: string; password: string }
// biome-ignore lint/suspicious/noExplicitAny: JMAP and admin API answers, read loosely by the test
type Json = Record<string, any>

test.describe.configure({ mode: 'serial' })

const base = () => process.env.WEBMAIL_SUITE_URL as string
const basic = (w: Who) => `Basic ${Buffer.from(`${w.username}:${w.password}`).toString('base64')}`

/** JMAP calls as a user, for set-up and checks outside the browser. */
async function jmap(who: Who, calls: unknown[]): Promise<Json[]> {
  const res = await fetch(`${base()}/jmap/api`, {
    method: 'POST',
    headers: { authorization: basic(who), 'content-type': 'application/json' },
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:principals'],
      methodCalls: calls,
    }),
  })
  return ((await res.json()) as { methodResponses: Json[] }).methodResponses.map((r) => r[1])
}

async function accountOf(who: Who): Promise<string> {
  const s = (await (
    await fetch(`${base()}/.well-known/jmap`, { headers: { authorization: basic(who) } })
  ).json()) as Json
  return s.primaryAccounts['urn:ietf:params:jmap:mail']
}

async function admin(method: string, path: string, body?: unknown): Promise<Json> {
  const login = await fetch(`${base()}/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(OPERATOR),
  })
  const { access_token } = (await login.json()) as Json
  const res = await fetch(`${base()}/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${access_token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  expect(res.ok, `${method} ${path}`).toBe(true)
  return res.status === 204 ? {} : ((await res.json()) as Json)
}

/** From and Sender of the messages with `subject` in `who`'s inbox. */
async function fromAndSender(who: Who, subject: string): Promise<string[]> {
  const account = await accountOf(who)
  const [boxes] = await jmap(who, [['Mailbox/get', { accountId: account, ids: null }, 'm']])
  const inbox = boxes?.list.find((m: Json) => m.role === 'inbox').id
  const [, got] = await jmap(who, [
    ['Email/query', { accountId: account, filter: { subject, inMailbox: inbox } }, 'q'],
    [
      'Email/get',
      {
        accountId: account,
        '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
        properties: ['from', 'sender'],
      },
      'g',
    ],
  ])
  return (got?.list ?? []).map((e: Json) => `${e.from?.[0]?.email}|${e.sender?.[0]?.email ?? ''}`).sort()
}

async function login(page: Page, who: Who): Promise<void> {
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(who.username)
  await page.getByLabel('Password').fill(who.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

async function as(browser: Browser, who: Who): Promise<Page> {
  const page = await (await browser.newContext()).newPage()
  await login(page, who)
  return page
}

const rows = (page: Page) => page.locator('.row:not(.placeholder)')

/** A message straight into a mailbox of `account` (one the user may add to). */
async function put(who: Who, account: string, mailbox: string, subject: string): Promise<void> {
  const [r] = await jmap(who, [
    [
      'Email/set',
      {
        accountId: account,
        create: {
          e: {
            mailboxIds: { [mailbox]: true },
            from: [{ name: 'Dana Scully', email: 'dana@example.org' }],
            to: [{ email: ALICE.username }],
            subject,
            textBody: [{ partId: 't', type: 'text/plain' }],
            bodyValues: { t: { value: `${subject} body` } },
          },
        },
      },
      'e',
    ],
  ])
  expect(r?.created?.e, JSON.stringify(r)).toBeTruthy()
}

test('alice shares a folder and a calendar with bob read-only; bob sees them and cannot change them', async ({
  page,
  browser,
}) => {
  const alice = await accountOf(ALICE)
  const [made] = await jmap(ALICE, [['Mailbox/set', { accountId: alice, create: { m: { name: 'Team notes' } } }, 'm']])
  const box = made?.created?.m?.id as string
  await put(ALICE, alice, box, 'Quarterly plan')

  await login(page, ALICE)
  const folder = page.locator('.folder[data-mailbox="Team notes"]')
  await folder.hover()
  await folder.getByRole('button', { name: 'Share Team notes' }).click()
  const dialog = page.getByRole('dialog', { name: 'Share folder “Team notes”' })
  await expect(dialog.getByText('Only you.')).toBeVisible()
  await dialog.getByLabel('Access level').selectOption({ label: 'Can view' })
  await dialog.getByLabel('Find people or groups').fill('bob')
  await dialog.getByRole('button', { name: BOB.username }).click()
  await expect(dialog.getByLabel(`Access for ${BOB.username}`)).toHaveValue('read')
  await dialog.getByRole('button', { name: 'Done' }).click()

  await page.getByRole('tab', { name: 'Calendar' }).click()
  const cal = page.locator('.cal-item').first()
  const calName = (await cal.getAttribute('data-calendar')) as string
  await cal.hover()
  await cal.getByRole('button', { name: `Share ${calName}` }).click()
  const calDialog = page.getByRole('dialog', { name: `Share calendar “${calName}”` })
  await expect(calDialog.getByLabel('Access level')).toHaveValue('read')
  await calDialog.getByLabel('Find people or groups').fill('bob')
  await calDialog.getByRole('button', { name: BOB.username }).click()
  await expect(calDialog.getByLabel(`Access for ${BOB.username}`)).toHaveValue('read')
  await calDialog.getByRole('button', { name: 'Done' }).click()

  const bob = await as(browser, BOB)
  // notifications: someone shared X with you
  await bob.getByRole('button', { name: /Sharing notifications: [1-9]/ }).click()
  const notes = bob.getByRole('dialog', { name: 'Shared with you' })
  await expect(notes).toContainText(`shared the folder Team notes with you (Can view)`)
  await expect(notes).toContainText(`shared the calendar ${calName} with you (Can view)`)
  await notes.locator('li').filter({ hasText: 'Team notes' }).getByRole('button', { name: 'Show it' }).click()
  await expect(rows(bob).filter({ hasText: 'Quarterly plan' })).toHaveCount(1)
  // read-only: no archive, delete, move or flag; reading works
  const toolbar = bob.getByRole('toolbar', { name: 'Actions' })
  await expect(toolbar.getByRole('button', { name: 'Archive' })).toHaveCount(0)
  await expect(toolbar.getByRole('button', { name: 'Delete' })).toHaveCount(0)
  await expect(toolbar.getByRole('button', { name: 'Flag' })).toHaveCount(0)
  await rows(bob).filter({ hasText: 'Quarterly plan' }).click()
  await expect(bob.locator('.plain-body')).toContainText('Quarterly plan body')
  const shared = bob.getByRole('region', { name: ALICE.username })
  await expect(shared.locator('.folder.current')).toHaveAttribute('data-shared', 'Team notes')
  // an archive key press in alice's folder does nothing to bob's own mail
  await bob.keyboard.press('e')
  await expect(rows(bob).filter({ hasText: 'Quarterly plan' })).toHaveCount(1)

  // the calendar: listed under alice, viewable, no New event
  await bob.getByRole('tab', { name: 'Calendar' }).click()
  await bob.getByRole('region', { name: ALICE.username }).getByRole('button', { name: calName }).click()
  await expect(bob).toHaveURL(/#\/account\/[^/]+\/calendar\/week/)
  await expect(bob.getByRole('button', { name: 'New event' })).toHaveCount(0)
  await bob.getByRole('button', { name: 'My calendars' }).click()
  await expect(bob.getByRole('button', { name: 'New event' })).toBeVisible()

  // bob hides alice's folder, then shows it again
  await bob.getByRole('tab', { name: 'Mail' }).click()
  const group = bob.getByRole('region', { name: ALICE.username })
  await group.getByRole('button', { name: `Manage ${ALICE.username}` }).click()
  await group.getByLabel('Show Team notes').uncheck()
  await group.getByRole('button', { name: 'Done' }).click()
  await expect(group.locator('[data-shared="Team notes"]')).toHaveCount(0)
  await group.getByRole('button', { name: `Manage ${ALICE.username}` }).click()
  await group.getByLabel('Show Team notes').check()
  await group.getByRole('button', { name: 'Done' }).click()
  await expect(group.locator('[data-shared="Team notes"]')).toHaveCount(1)

  // alice removes bob; the folder leaves bob's sidebar
  await page.getByRole('tab', { name: 'Mail' }).click()
  await folder.hover()
  await folder.getByRole('button', { name: 'Share Team notes' }).click()
  await dialog.getByRole('button', { name: `Remove ${BOB.username}` }).click()
  await expect(dialog.getByText('Only you.')).toBeVisible()
  await dialog.getByRole('button', { name: 'Done' }).click()
  await bob.reload()
  await expect(bob.locator('.app[data-status=ready]')).toBeAttached()
  await expect(bob.locator('[data-shared="Team notes"]')).toHaveCount(0)
  await bob.context().close()
})

test('alice gives bob delegation; bob sends on her behalf', async ({ page, browser }) => {
  await login(page, ALICE)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Delegation' }).click()
  await page.getByRole('button', { name: 'Add a delegate' }).click()
  const d = page.getByRole('dialog', { name: 'Add a delegate' })
  await d.getByLabel('Find a person').fill('bob')
  await d.getByRole('button', { name: BOB.username }).click()
  const dlg = page.getByRole('dialog', { name: `Delegate: ${BOB.username}` })
  await dlg.getByLabel('Mail').selectOption({ label: 'Can view' })
  await dlg.getByLabel('Calendars').selectOption({ label: 'Can edit' })
  await dlg.getByLabel('Sending').selectOption({ label: 'Can send on my behalf' })
  await dlg.getByRole('button', { name: 'Save' }).click()
  const row = page.getByRole('table', { name: 'Delegates' }).getByRole('row').filter({ hasText: BOB.username })
  await expect(row).toContainText('Can view')
  await expect(row).toContainText('Can edit')
  await expect(row).toContainText('Can send on my behalf')

  const bob = await as(browser, BOB)
  await bob.keyboard.press('c')
  const compose = bob.getByRole('region', { name: 'Compose' })
  await compose.getByLabel('From').selectOption({ label: `${ALICE.username} (shared)` })
  await compose.locator('input[name=to]').fill(BOB.username)
  await compose.getByLabel('Subject').fill('Sent for Alice')
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(bob.getByRole('status')).toContainText('Message sent', { timeout: 20_000 })
  // it arrives From alice with bob as Sender (RFC 5322 §3.6.2); bob sent it to himself to keep alice's inbox as seeded
  await expect.poll(() => fromAndSender(BOB, 'Sent for Alice')).toEqual([`${ALICE.username}|${BOB.username}`])

  // alice removes the delegation: bob loses the address
  await row.getByRole('button', { name: `Change ${BOB.username}` }).click()
  await page
    .getByRole('dialog', { name: `Delegate: ${BOB.username}` })
    .getByRole('button', { name: 'Remove access' })
    .click()
  await expect(page.getByText('Nobody has access to your account.')).toBeVisible()
  await bob.reload()
  await expect(bob.locator('.app[data-status=ready]')).toBeAttached()
  await bob.keyboard.press('c')
  // the From menu stays for "New masked address", but alice's address is no longer in it
  const from = bob.getByRole('region', { name: 'Compose' }).getByLabel('From')
  await expect(from).toBeVisible()
  await expect(from.locator('option', { hasText: ALICE.username })).toHaveCount(0)
  await bob.context().close()
})

test('support@ is a shared account alice and bob both use', async ({ page, browser }) => {
  const team = await admin('POST', '/directory/principals', {
    kind: 'group',
    name: 'helpdesk@suite.test',
    emails: ['helpdesk@suite.test'],
  })
  const members: string[] = []
  for (const u of [ALICE.username, BOB.username])
    members.push((await admin('GET', `/directory/principals?search=${encodeURIComponent(u)}`)).items[0].id)
  await admin('PATCH', `/directory/principals/${team.id}`, { members })
  const support = await admin('POST', '/directory/principals', {
    kind: 'shared',
    name: 'support@suite.test',
    emails: ['support@suite.test'],
    displayName: 'Support',
  })
  await admin('PUT', `/accounts/${support.account}/shares/helpdesk@suite.test`, {
    rights: { mailbox: 'lrswipkte' },
    send: 'as',
  })
  // a group grant is announced to nobody: a user whose account list is cached (an open page, a call a moment ago)
  // sees it within ACCOUNTS_TTL_MS (10 s, jmap/server.ts)
  let boxes: Json | undefined
  await expect
    .poll(
      async () => {
        ;[boxes] = await jmap(BOB, [['Mailbox/get', { accountId: support.account, ids: null }, 'm']])
        return boxes?.list !== undefined
      },
      { timeout: 20_000 },
    )
    .toBe(true)
  const inbox = boxes?.list.find((m: Json) => m.role === 'inbox').id
  await put(BOB, support.account, inbox, 'Printer is on fire')

  for (const [p, who] of [
    [page, ALICE],
    [await (await browser.newContext()).newPage(), BOB],
  ] as const) {
    await login(p, who)
    const group = p.getByRole('region', { name: 'Support' })
    // a new group membership reaches a signed-in user's account list within 10 s (s3-jmap's cache)
    await expect(async () => {
      await p.reload()
      await expect(group).toBeVisible({ timeout: 1000 })
    }).toPass({ timeout: 20_000 })
    // a group grant starts unsubscribed: pick the folder once
    await group.getByRole('button', { name: 'Manage Support' }).click()
    await group.getByLabel('Show Inbox').check()
    await group.getByRole('button', { name: 'Done' }).click()
    await group.locator('[data-shared=Inbox] .folder-link').click()
    await expect(rows(p).filter({ hasText: 'Printer is on fire' })).toHaveCount(1)
    // a team member may file and flag
    const toolbar = p.getByRole('toolbar', { name: 'Actions' })
    await expect(toolbar.getByRole('button', { name: 'Archive' })).toBeVisible()
    // the shared account's actions report in a toast with Undo
    await toolbar.getByRole('button', { name: 'Mark all as read' }).click()
    await expect(p.getByRole('status')).toContainText('Marked 1 message in Inbox read')
    await expect(p.locator('.row.unread')).toHaveCount(0)
    await p.getByRole('status').getByRole('button', { name: 'Undo' }).click()
    await expect(p.getByRole('status')).toContainText('Undone')
    const unread = p.locator('.row.unread').filter({ hasText: 'Printer is on fire' })
    await expect(unread).toHaveCount(1)
    // the folder menu and Shift+C, as on the user's own folders
    await expect(group.locator('[data-shared=Inbox] .count')).toBeVisible()
    await group.locator('[data-shared=Inbox]').click({ button: 'right' })
    await p.getByRole('menuitem', { name: 'Mark all as read', exact: true }).click()
    await expect(p.getByRole('status')).toContainText('Marked 1 message in Inbox read')
    await expect(unread).toHaveCount(0)
    await p.getByRole('status').getByRole('button', { name: 'Undo' }).click()
    await expect(unread).toHaveCount(1)
    await p.keyboard.press('Shift+C')
    await expect(p.getByRole('status')).toContainText('Marked 1 message in Inbox read')
    await expect(unread).toHaveCount(0)
    await p.getByRole('status').getByRole('button', { name: 'Undo' }).click()
    await expect(unread).toHaveCount(1)
    await p.goto('/webmail/#/')
    await p.keyboard.press('c')
    const compose = p.getByRole('region', { name: 'Compose' })
    await compose.getByLabel('From').selectOption({ label: 'Support <support@suite.test> (shared)' })
    await compose.locator('input[name=to]').fill(BOB.username)
    await compose.getByLabel('Subject').fill(`Reply as support from ${who.username}`)
    await compose.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(p.getByRole('status')).toContainText('Message sent', { timeout: 20_000 })
  }
  // send as: From support@, no Sender
  await expect
    .poll(() => fromAndSender(BOB, 'Reply as support from'))
    .toEqual(['support@suite.test|', 'support@suite.test|'])
})

test('the company directory is a read-only address book with search', async ({ page }) => {
  await login(page, BOB)
  await page.getByRole('tab', { name: 'Contacts' }).click()
  await page.locator('[data-book=Directory] .folder-link').click()
  await expect(page.locator('[data-book=Directory]')).toHaveClass(/current/)
  await expect(page.locator('[data-book=Directory]').getByRole('button', { name: 'Delete Directory' })).toHaveCount(0)
  await page.getByLabel('Search contacts').fill('alice')
  await page.locator('.card-row').filter({ hasText: ALICE.username }).first().click()
  const card = page.getByRole('article').filter({ hasText: ALICE.username })
  await expect(card).toBeVisible()
  await expect(card.getByRole('button', { name: 'Edit' })).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'Delete' })).toHaveCount(0)
  // the user's own book still takes new cards
  await expect(page.getByRole('button', { name: 'New contact', exact: true })).toBeVisible()
})
