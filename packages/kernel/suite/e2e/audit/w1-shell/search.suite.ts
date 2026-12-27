import type { Page } from '@playwright/test'
import { subjects } from './helpers.ts'
import { evidence, expect, listRows, suiteSignIn, test } from './kit.ts'
import { accountOf, serverMail, setKeywords } from './seed.ts'
import { type Suite, useSuite } from './suite.ts'

/**
 * The browser's idea of today, so that `after:7d` and `before:today` mean the same on every run: the mail below is dated
 * around it.
 */
const TODAY = '2026-06-15T12:00:00Z'
const LOREM = 'lorem ipsum '.repeat(18_000)

let ids: Record<string, string> = {}

const suite: Suite = useSuite({
  prepare: async (s) => {
    await s.mailbox('Projects')
    await s.mailbox('2027', 'Projects')
    ids = await s.mail([
      {
        subject: 'Invoice March',
        from: 'Dave Lister <dave@example.net>',
        cc: ['Carol Danvers <carol@example.org>'],
        text: 'Payment is due on friday',
        at: '2026-03-10T10:00:00Z',
        attach: { name: 'inv.pdf', type: 'application/pdf', body: 'pdf bytes' },
      },
      {
        subject: 'Invoice April',
        from: 'Eve Polastri <eve@example.net>',
        text: 'Wire transfer details below',
        at: '2026-04-10T10:00:00Z',
        flagged: true,
      },
      {
        subject: 'Lunch plans',
        from: 'Carol Danvers <carol@example.org>',
        to: ['alice@suite.test', 'bob@suite.test'],
        text: 'Sushi on thursday',
        at: '2026-05-01T10:00:00Z',
        seen: false,
      },
      {
        subject: 'Quarterly report',
        cc: ['dave@example.net'],
        text: `ledger ${LOREM}`,
        at: '2026-05-20T10:00:00Z',
      },
      {
        subject: 'Weekly sync',
        from: 'Eve Polastri <eve@example.net>',
        text: 'The xylophone is out of tune',
        at: '2026-06-10T10:00:00Z',
      },
      { subject: 'Zebra crossing', text: 'A zebra in the inbox', at: '2026-06-03T10:00:00Z' },
      {
        subject: 'Yesterday mail',
        from: 'Carol Danvers <carol@example.org>',
        text: 'Written yesterday',
        at: '2026-06-14T10:00:00Z',
        seen: false,
      },
      {
        subject: 'Draft notes',
        box: 'drafts',
        from: 'alice@suite.test',
        to: ['bob@suite.test'],
        text: 'Not sent yet',
        at: '2026-06-12T10:00:00Z',
      },
      { subject: 'Zebra in trash', box: 'trash', text: 'zebra', at: '2026-06-01T10:00:00Z' },
      { subject: 'Zebra in junk', box: 'junk', text: 'zebra', at: '2026-06-02T10:00:00Z' },
      { subject: 'Project plan', box: 'Projects', text: 'Milestones', at: '2026-06-04T10:00:00Z' },
      { subject: 'Budget 2027', box: '2027', text: 'Numbers', at: '2026-06-05T10:00:00Z' },
      { subject: 'Archived thing', box: 'archive', text: 'Old stuff', at: '2026-06-06T10:00:00Z' },
    ])
    await setKeywords(s, {
      [ids['Draft notes'] as string]: { $draft: true },
      [ids['Weekly sync'] as string]: { $answered: true },
    })
    const accountId = await accountOf(s)
    const inbox = (await s.boxes()).inbox
    await s.call([
      [
        'Email/set',
        {
          accountId,
          create: {
            secret: {
              mailboxIds: { [inbox as string]: true },
              keywords: { $seen: true },
              from: [{ name: 'Bob Builder', email: 'bob@suite.test' }],
              to: [{ email: 'alice@suite.test' }],
              bcc: [{ name: 'Zed Quiet', email: 'zed@example.net' }],
              subject: 'Secret copy',
              receivedAt: '2026-06-11T10:00:00Z',
              textBody: [{ partId: 't', type: 'text/plain' }],
              bodyValues: { t: { value: 'Quiet words' } },
            },
          },
        },
        's',
      ],
    ])
  },
})

test.use({ timezoneId: 'UTC', locale: 'en-US' })

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(TODAY)
  await suiteSignIn(page)
  await expect(listRows(page).first()).toBeVisible()
})

/** Runs a search as a person does and waits for its list to settle on `expected` (as a set of subjects). */
async function found(page: Page, query: string, expected: readonly string[]): Promise<void> {
  const search = page.getByLabel('Search mail')
  await search.fill(query)
  await expect(page).toHaveURL(new RegExp(`#/search/${encodeURIComponent(query).replace(/[()]/g, '\\$&')}`))
  await expect
    .poll(async () => [...(await subjects(page))].sort(), { message: `search ${query}` })
    .toEqual([...expected].sort())
  await expect(page.locator('.search-errors')).toHaveCount(0)
}

async function refused(page: Page, query: string, error: string): Promise<void> {
  await page.getByLabel('Search mail').fill(query)
  await expect(page.locator('.search-errors')).toHaveText(error)
  await expect(listRows(page)).toHaveCount(0)
}

test('WM-SRC-002: from:, to:, cc:, bcc:, subject: and body: each match their own field of the stored message', async ({
  page,
}) => {
  await found(page, 'from:carol', ['Lunch plans', 'Yesterday mail'])
  await found(page, 'from:eve@example.net', ['Invoice April', 'Weekly sync'])
  await found(page, 'to:bob', ['Lunch plans', 'Draft notes'])
  await found(page, 'cc:dave', ['Quarterly report'])
  await found(page, 'cc:carol', ['Invoice March'])
  await found(page, 'bcc:zed', ['Secret copy'])
  await found(page, 'subject:invoice', ['Invoice March', 'Invoice April'])
  await found(page, 'body:xylophone', ['Weekly sync'])
  await found(page, 'subject:xylophone', [])
  await found(page, 'xylophone', ['Weekly sync'])
  await found(page, 'ledger', ['Quarterly report'])
})

test('WM-SRC-003: has:attachment finds the message with an attachment and has:star the flagged one', async ({
  page,
}) => {
  await found(page, 'has:attachment', ['Invoice March'])
  await expect(listRows(page).first().getByRole('img', { name: 'Has attachment' })).toBeVisible()
  await found(page, 'has:star', ['Invoice April'])
  await expect(listRows(page).first().locator('.flag')).toBeVisible()
})

test('WM-SRC-004: is:unread, read, flagged, starred, draft and answered match the keyword they name', async ({
  page,
}) => {
  await found(page, 'is:unread', ['Lunch plans', 'Yesterday mail'])
  await found(page, 'is:flagged', ['Invoice April'])
  await found(page, 'is:starred', ['Invoice April'])
  await found(page, 'is:draft', ['Draft notes'])
  await found(page, 'is:answered', ['Weekly sync'])
  await page.getByLabel('Search mail').fill('is:read')
  await expect.poll(async () => (await subjects(page)).length).toBeGreaterThan(5)
  const read = await subjects(page)
  expect(read).not.toContain('Lunch plans')
  expect(read).not.toContain('Yesterday mail')
  expect(read).toContain('Invoice March')
})

test('WM-SRC-005: in: takes a folder name, a nested path or a role; in:all and in:anywhere also search Trash and Junk', async ({
  page,
}) => {
  await found(page, 'in:archive', ['Archived thing'])
  await found(page, 'in:Archive', ['Archived thing'])
  await found(page, 'in:Projects/2027', ['Budget 2027'])
  await found(page, 'in:projects', ['Project plan'])
  await found(page, 'in:drafts', ['Draft notes'])
  await found(page, 'in:trash', ['Zebra in trash'])
  await found(page, 'in:junk zebra', ['Zebra in junk'])
  await found(page, 'in:all zebra', ['Zebra crossing', 'Zebra in trash', 'Zebra in junk'])
  await found(page, 'in:anywhere zebra', ['Zebra crossing', 'Zebra in trash', 'Zebra in junk'])
  await refused(page, 'in:nowhere', 'no folder "nowhere"')
})

test('WM-SRC-006: a search without in: skips Trash and Junk', async ({ page }) => {
  await found(page, 'zebra', ['Zebra crossing'])
  await found(page, 'subject:"Zebra in"', [])
  await found(page, 'in:all subject:"Zebra in"', ['Zebra in trash', 'Zebra in junk'])
})

test('WM-SRC-007: before: and after: take YYYY-MM-DD, YYYY/MM/DD, today, yesterday and Nd, Nw, Nm, Ny; others say cannot read', async ({
  page,
}) => {
  await found(page, 'before:2026-04-01', ['Invoice March'])
  await found(page, 'after:2026/06/11 before:2026/06/13', ['Secret copy', 'Draft notes'])
  await found(page, 'after:7d', ['Weekly sync', 'Secret copy', 'Draft notes', 'Yesterday mail'])
  await found(page, 'after:1w', ['Weekly sync', 'Secret copy', 'Draft notes', 'Yesterday mail'])
  await found(page, 'after:yesterday', ['Yesterday mail'])
  await found(page, 'after:today', [])
  await found(page, 'before:yesterday after:2026-06-10', ['Weekly sync', 'Secret copy', 'Draft notes'])
  await found(page, 'before:1y', [])
  await found(page, 'after:1y before:2026-03-11', ['Invoice March'])
  await refused(page, 'before:soon', 'cannot read before:soon')
  await refused(page, 'after:2026-13-45', 'cannot read after:2026-13-45')
})

test('WM-SRC-008: larger: and smaller: take bytes, k, M and G', async ({ page }) => {
  await found(page, 'larger:100k', ['Quarterly report'])
  await found(page, 'larger:200000', ['Quarterly report'])
  await found(page, 'larger:1M', [])
  await found(page, 'larger:1G', [])
  await page.getByLabel('Search mail').fill('smaller:100k')
  await expect.poll(async () => (await subjects(page)).length).toBeGreaterThan(8)
  expect(await subjects(page)).not.toContain('Quarterly report')
  await refused(page, 'larger:big', 'cannot read larger:big')
})

test('WM-SRC-009: quotes find a phrase, - negates, OR joins, parentheses group; broken syntax is reported', async ({
  page,
}) => {
  await found(page, 'subject:"Invoice" -from:dave', ['Invoice April'])
  await found(page, '"wire transfer"', ['Invoice April'])
  await found(page, '"transfer wire"', [])
  await found(page, 'subject:"Invoice April"', ['Invoice April'])
  await found(page, 'from:carol OR from:dave', ['Lunch plans', 'Yesterday mail', 'Invoice March'])
  await found(page, '(from:carol OR from:dave) subject:invoice', ['Invoice March'])
  await found(page, 'from:carol -is:unread', [])
  await refused(page, '(from:carol', 'missing )')
  await refused(page, 'from:carol)', 'unmatched )')
  await refused(page, `${'('.repeat(101)}from:carol`, 'too deeply nested')
})

test('WM-SRC-010: the words that matched are marked in the subject and the preview of each result', async ({
  page,
}) => {
  await page.getByLabel('Search mail').fill('invoice')
  await expect(listRows(page)).toHaveCount(2)
  for (const row of await listRows(page).all()) await expect(row.locator('.subject mark')).toHaveText(/^Invoice$/i)
  await page.getByLabel('Search mail').fill('payment')
  await expect(listRows(page)).toHaveCount(1)
  await expect(listRows(page).first().locator('.preview mark')).toHaveText(/^Payment$/i)
  await expect(listRows(page).first().locator('.subject mark')).toHaveCount(0)
  await evidence(page, 'w1-shell-src-010')
})

test('WM-LST-007: each sort order lists the Inbox in its order, and the choice stays while another folder is opened', async ({
  page,
}) => {
  await page.getByRole('tab', { name: 'All' }).click()
  const order = async (label: string, expected: string[], strict = true) => {
    await page.locator('.list-head').getByRole('button', { name: 'Actions', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Sort' }).click()
    await page.getByRole('menuitemcheckbox', { name: label }).click()
    await expect
      .poll(async () => (await subjects(page)).slice(0, expected.length))
      .toEqual(strict ? expected : expect.anything())
  }
  await expect
    .poll(() => subjects(page))
    .toEqual([
      'Yesterday mail',
      'Secret copy',
      'Weekly sync',
      'Zebra crossing',
      'Quarterly report',
      'Lunch plans',
      'Invoice April',
      'Invoice March',
    ])
  await order('Oldest first', [
    'Invoice March',
    'Invoice April',
    'Lunch plans',
    'Quarterly report',
    'Zebra crossing',
    'Weekly sync',
    'Secret copy',
    'Yesterday mail',
  ])
  await order('Sender', [
    'Secret copy',
    'Zebra crossing',
    'Quarterly report',
    'Yesterday mail',
    'Lunch plans',
    'Invoice March',
    'Weekly sync',
    'Invoice April',
  ])
  await order('Subject', [
    'Invoice April',
    'Invoice March',
    'Lunch plans',
    'Quarterly report',
    'Secret copy',
    'Weekly sync',
    'Yesterday mail',
    'Zebra crossing',
  ])
  await order('Largest first', ['Quarterly report'])
  // a sort kept while the session lasts: another folder, and back
  await page.locator('[data-role=archive] .folder-link').click()
  await page.locator('[data-role=inbox] .folder-link').click()
  await expect.poll(async () => (await subjects(page))[0]).toBe('Quarterly report')
  await page.locator('.list-head').getByRole('button', { name: 'Actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Sort' }).click()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Largest first' })).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  // not kept over a reload
  await page.reload()
  await expect.poll(async () => (await subjects(page))[0]).toBe('Yesterday mail')
})

test('WM-LST-005: the VIPs tab shows no mail while no contact is marked a VIP', async ({ page }) => {
  await page.getByRole('tab', { name: 'VIPs' }).click()
  await expect(page.locator('.empty')).toHaveText('No messages from your VIPs. Mark a contact as a VIP from its menu.')
  await expect(listRows(page)).toHaveCount(0)
})

test('WM-SRC-005: the stored mail is what the search sees (the seed is where the tests assume)', async () => {
  const mail = await serverMail(suite)
  expect(mail['Zebra in trash']?.boxes).toEqual(['trash'])
  expect(mail['Budget 2027']?.boxes).toEqual(['2027'])
  expect(mail['Draft notes']?.keywords).toContain('$draft')
})
