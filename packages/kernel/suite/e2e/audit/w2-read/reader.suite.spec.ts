import { suiteTest as test, expect } from './fixtures.ts'
import {
  ALICE,
  BOB,
  accountId,
  addMail,
  jmap,
  loginSuite,
  mailboxByRole,
  openMail,
  searchFor,
  unique,
  upload,
} from './suite.ts'

const base = () => process.env.W2_SUITE_URL as string
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

test('WM-RDR-008: the People menu on a recipient and on the sender: write to, invite, find, copy, add to contacts', async ({
  page,
  context,
  browserName,
  isMobile,
}) => {
  test.skip(browserName !== 'chromium', 'clipboard permission is a Chromium feature')
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const subject = unique('People menu')
  // a second project (android) runs on the same server: a fixed address would already be a contact
  const kai = `kai-${Date.now().toString(36)}@example.net`
  const kaiFind = encodeURIComponent(kai)
  await addMail(base(), ALICE, {
    subject,
    from: [{ name: 'Nina Sender', email: 'nina@example.net' }],
    cc: [{ name: 'Kai Cc', email: kai }],
  })
  await loginSuite(page, browserName)
  await openMail(page, subject)
  const card = page.locator('.message.expanded').last()
  const menu = page.getByRole('menu')
  // a phone keeps the recipients behind Details
  const recipients = isMobile ? card.locator('dl.details') : card.locator('.recipients')
  const showRecipients = async () => {
    if (isMobile) await card.getByRole('button', { name: 'Details' }).click()
  }
  await showRecipients()
  const person = recipients.getByRole('button', { name: 'Kai Cc' })
  await expect(person).toHaveAttribute('title', kai)
  await person.click()
  await expect(menu.getByRole('menuitem')).toHaveText([
    'Write to',
    'Invite to an event',
    'Find mail',
    'Copy address',
    'Copy name and address',
    'Add to contacts',
  ])
  await menu.getByRole('menuitem', { name: 'Copy address' }).click()
  await expect(page.getByRole('status')).toContainText('Address copied')
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(kai)
  await expect(menu).toHaveCount(0)
  await person.click()
  await menu.getByRole('menuitem', { name: 'Copy name and address' }).click()
  await expect(page.getByRole('status')).toContainText('Name and address copied')
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`Kai Cc <${kai}>`)
  await expect(menu).toHaveCount(0)
  await person.click()
  await menu.getByRole('menuitem', { name: 'Write to' }).click()
  const compose = page.getByRole('region', { name: 'Compose' })
  await expect(compose.locator('input[name=to]')).toHaveValue(`Kai Cc <${kai}>, `)
  await compose.getByRole('button', { name: 'Close' }).click()
  await openMail(page, subject)
  await showRecipients()
  await person.click()
  await menu.getByRole('menuitem', { name: 'Invite to an event' }).click()
  await expect(page).toHaveURL(/#\/calendar/)
  await expect(
    page.getByRole('dialog', { name: 'New event' }).getByRole('textbox', { name: 'Participants' }),
  ).toHaveValue(`Kai Cc <${kai}>`)
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    location.hash = '#/'
  })
  await openMail(page, subject)
  await showRecipients()
  // right-click on the card head opens the menu for the sender
  await card.locator('.message-head').click({ button: 'right' })
  await expect(menu.getByRole('menuitem', { name: 'Copy address' })).toBeVisible()
  await menu.getByRole('menuitem', { name: 'Copy address' }).click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('nina@example.net')
  await person.click()
  await menu.getByRole('menuitem', { name: 'Find mail' }).click()
  await expect(page).toHaveURL(new RegExp(`#/search/from%3A${kaiFind}%20OR%20to%3A${kaiFind}`))
  await expect(page.locator('.row:not(.placeholder)').filter({ hasText: subject })).toHaveCount(1)
  await openMail(page, subject)
  await showRecipients()
  await person.click()
  await menu.getByRole('menuitem', { name: 'Add to contacts' }).click()
  await expect(page.getByRole('status')).toContainText('Added Kai Cc to contacts')
  await expect(page).toHaveURL(/#\/contacts/)
})

test('WM-RDR-009: Details also lists Cc and Bcc when the message has them', async ({ page, browserName }) => {
  const subject = unique('Details Cc Bcc')
  await addMail(base(), ALICE, {
    subject,
    cc: [{ name: 'Kai Cc', email: 'kai@example.net' }],
    bcc: [{ name: 'Bea Blind', email: 'bea@example.net' }],
  })
  await loginSuite(page, browserName)
  await openMail(page, subject)
  const card = page.locator('.message.expanded').last()
  await card.getByRole('button', { name: 'Details' }).click()
  await expect(card.locator('dl.details dt')).toHaveText(['From', 'To', 'Cc', 'Bcc', 'Date', 'Size'])
  await expect(card.locator('dl.details dd').nth(2)).toContainText('Kai Cc')
  await expect(card.locator('dl.details dd').nth(3)).toContainText('Bea Blind')
})

test('WM-RDR-010: a message in two folders has a chip for each', async ({ page, browserName, isMobile }) => {
  const subject = unique('Two folders')
  const id = await accountId(base(), ALICE)
  const folder = unique('Chips')
  const [[, made]] = await jmap(base(), ALICE, [
    ['Mailbox/set', { accountId: id, create: { f: { name: folder } } }, 'f'],
  ])
  const folderId = made.created.f.id as string
  await addMail(base(), ALICE, { subject, mailboxIds: [await mailboxByRole(base(), ALICE, 'inbox'), folderId] })
  await loginSuite(page, browserName)
  await openMail(page, subject)
  // a phone keeps the folders behind Details
  if (isMobile) await page.locator('.message.expanded').last().getByRole('button', { name: 'Details' }).click()
  await expect(page.locator('.message.expanded').last().locator('.chip')).toHaveText(['Inbox', folder])
})

test('WM-RDR-012: Unsubscribe: https opens a new tab, mailto opens a draft, other schemes are ignored, drafts have none', async ({
  page,
  context,
  browserName,
  isMobile,
}) => {
  const https = unique('Unsub https')
  const mailto = unique('Unsub mailto')
  const other = unique('Unsub other')
  const draft = unique('Unsub draft')
  const header = (v: string) => ({ 'header:List-Unsubscribe:asRaw': ` ${v}` })
  await addMail(base(), ALICE, {
    subject: https,
    headers: header('<mailto:leave@lists.example>, <https://lists.example/leave?id=7>'),
  })
  await addMail(base(), ALICE, {
    subject: mailto,
    headers: header('<mailto:leave@lists.example?subject=stop%20please&body=remove%20me>'),
  })
  await addMail(base(), ALICE, {
    subject: other,
    headers: header('<http://lists.example/plain>, <javascript:alert(1)>, <ftp://x.example/y>'),
  })
  const original = `unsub-${Math.random().toString(36).slice(2)}@example.net`
  await addMail(base(), ALICE, { subject: draft, messageId: original, receivedAt: '2026-12-01T10:00:00Z' })
  await addMail(base(), ALICE, {
    subject: `Re: ${draft}`,
    inReplyTo: original,
    keywords: { $draft: true },
    mailboxIds: [await mailboxByRole(base(), ALICE, 'drafts')],
    headers: header('<https://lists.example/leave>'),
    receivedAt: '2026-12-01T11:00:00Z',
  })
  // nothing leaves the machine: the new tab is answered here
  await context.route('https://lists.example/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>left</title>' }),
  )
  await loginSuite(page, browserName)
  const link = () => page.locator('.message.expanded').last().getByRole('button', { name: 'Unsubscribe' })
  // a phone keeps the link behind Details
  const reveal = async () => {
    if (isMobile) await page.locator('.message.expanded').last().getByRole('button', { name: 'Details' }).click()
  }

  await openMail(page, https)
  await reveal()
  await expect(link()).toHaveAttribute('title', 'Stop getting mail from this mailing list')
  const opened = context.waitForEvent('page')
  await link().click()
  const tab = await opened
  expect(tab.url()).toBe('https://lists.example/leave?id=7')
  expect(await tab.evaluate(() => window.opener)).toBeNull()
  await tab.close()

  await openMail(page, mailto)
  await reveal()
  await link().click()
  const compose = page.getByRole('region', { name: 'Compose' })
  await expect(compose.locator('input[name=to]')).toHaveValue('leave@lists.example')
  await expect(compose.locator('input[name=subject]')).toHaveValue('stop please')
  await expect(compose.getByLabel('Message')).toHaveValue(/^remove me/)
  await compose.getByRole('button', { name: 'Discard' }).click()

  await openMail(page, other)
  await reveal()
  await expect(page.locator('.message.expanded').last().locator('.recipients')).toBeVisible()
  await expect(link()).toHaveCount(0)

  // a draft in a conversation: its card offers no Unsubscribe
  await openMail(page, draft)
  const cards = page.locator('.message')
  await expect(cards).toHaveCount(2)
  await expect(cards.last().getByRole('button', { name: 'Edit draft' })).toBeVisible()
  await expect(cards.last().getByRole('button', { name: 'Unsubscribe' })).toHaveCount(0)
})

test('WM-RDR-013: a plain-text body folds quoted text by level and links its URLs safely', async ({
  page,
  browserName,
}) => {
  const subject = unique('Plain quoting')
  await addMail(base(), ALICE, {
    subject,
    text: [
      'See https://docs.example.org/guide?x=1 and www.example.net.',
      '',
      '> first quoted line',
      '> > nested quoted line',
      '',
      'My answer.',
    ].join('\n'),
  })
  await loginSuite(page, browserName)
  await openMail(page, subject)
  const body = page.locator('.message.expanded').last().locator('.plain-body')
  const links = body.locator('a')
  await expect(links.first()).toHaveAttribute('href', 'https://docs.example.org/guide?x=1')
  await expect(links.first()).toHaveAttribute('target', '_blank')
  await expect(links.first()).toHaveAttribute('rel', 'noopener noreferrer')
  const quotes = body.locator('details.quote')
  await expect(quotes.first().locator('summary')).toHaveText('Quoted text')
  await expect(quotes.first()).not.toHaveAttribute('open', '')
  await expect(quotes.first().locator('blockquote')).toBeHidden()
  await expect(quotes).toHaveCount(2)
  await expect(quotes.nth(0)).toHaveCSS('--level', '1')
  await expect(quotes.nth(1)).toHaveCSS('--level', '2')
  await quotes.first().locator('summary').click()
  await expect(quotes.first().locator('blockquote')).toContainText('first quoted line')
  await expect(body).toContainText('My answer.')
})

test('WM-RDR-016 and WM-ATT-001: an inline cid image is fetched through the client; the attachment list leaves it out', async ({
  page,
  browserName,
}) => {
  const subject = unique('Inline image')
  const logo = await upload(base(), ALICE, PNG, 'image/png')
  const note = await upload(base(), ALICE, Buffer.from('some notes'), 'text/plain')
  await addMail(base(), ALICE, {
    subject,
    html: '<p>Logo: <img id="logo" alt="logo" src="cid:logo123"></p>',
    attachments: [
      { blobId: logo, type: 'image/png', name: 'logo.png', disposition: 'inline', cid: 'logo123' },
      { blobId: note, type: 'text/plain', name: 'notes.txt', disposition: 'attachment' },
    ],
  })
  const remote: string[] = []
  page.on('request', (r) => {
    if (!r.url().startsWith(base()) && !r.url().startsWith('blob:') && !r.url().startsWith('data:'))
      remote.push(r.url())
  })
  await loginSuite(page, browserName)
  await openMail(page, subject)
  const img = page.frameLocator('.html-body iframe').locator('#logo')
  await expect(img).toHaveAttribute('src', /^blob:/)
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1)
  await expect(page.locator('.remote-bar')).toHaveCount(0)
  expect(remote).toEqual([])
  // the list names notes.txt only
  await expect(page.locator('ul.attachments').getByRole('button')).toHaveText([/notes\.txt/])
})

test('WM-RDR-017: Reply goes to Reply-To; Reply all keeps the others and drops me; Forward carries the attachment; the identity is the one addressed', async ({
  page,
  browserName,
}) => {
  const subject = unique('Reply rules')
  const id = await accountId(base(), ALICE)
  const [[, identities]] = await jmap(base(), ALICE, [['Identity/get', { accountId: id }, 'i']])
  const alias = (identities.list as { email: string }[]).find((i) => i.email !== ALICE.username)
  test.skip(alias === undefined, 'no alias identity on the suite')
  const file = await upload(base(), ALICE, Buffer.from('forward me'), 'text/plain')
  await addMail(base(), ALICE, {
    subject,
    from: [{ name: 'Nina Sender', email: 'nina@example.net' }],
    replyTo: [{ name: 'Help Desk', email: 'help@example.net' }],
    to: [
      { name: null, email: (alias as { email: string }).email },
      { name: 'Bob', email: BOB.username },
    ],
    cc: [{ name: 'Kai Cc', email: 'kai@example.net' }],
    attachments: [{ blobId: file, type: 'text/plain', name: 'fwd.txt', disposition: 'attachment' }],
    text: 'Original text',
  })
  await loginSuite(page, browserName)
  await openMail(page, subject)
  const bar = page.locator('.reply-bar')
  const compose = page.getByRole('region', { name: 'Compose' })
  const to = compose.locator('input[name=to]')
  await bar.getByRole('button', { name: 'Reply', exact: true }).click()
  await expect(to).toHaveValue(/help@example\.net/)
  await expect(to).not.toHaveValue(/nina@/)
  await expect(compose.locator('input[name=subject]')).toHaveValue(`Re: ${subject}`)
  await expect(compose.getByLabel('From')).toHaveValue(/.+/)
  expect(
    await compose.getByLabel('From').evaluate((s: HTMLSelectElement) => s.selectedOptions[0]?.textContent),
  ).toContain((alias as { email: string }).email)
  await compose.getByRole('button', { name: 'Discard' }).click()
  await bar.getByRole('button', { name: 'Reply all' }).click()
  const all = `${await to.inputValue()}|${await compose.getByRole('combobox', { name: 'Cc', exact: true }).inputValue()}`
  expect(all).toContain('help@example.net')
  expect(all).toContain('bob@suite.test')
  expect(all).toContain('kai@example.net')
  expect(all).not.toContain(ALICE.username)
  expect(all).not.toContain((alias as { email: string }).email)
  await compose.getByRole('button', { name: 'Discard' }).click()
  await bar.getByRole('button', { name: 'Forward' }).click()
  await expect(compose.locator('input[name=subject]')).toHaveValue(`Fwd: ${subject}`)
  await expect(compose.getByLabel('Message')).toHaveValue(/---------- Forwarded message ----------[\s\S]*Original text/)
  await expect(compose.locator('.att-name')).toHaveText('fwd.txt')
  await expect(to).toHaveValue('')
})

test('WM-RDR-017: replying to my own message goes to its recipients', async ({ page, browserName }) => {
  const subject = unique('Own message')
  await addMail(base(), ALICE, {
    subject,
    from: [{ name: 'Alice', email: ALICE.username }],
    to: [{ name: 'Bob', email: BOB.username }],
    mailboxIds: [await mailboxByRole(base(), ALICE, 'sent')],
  })
  await loginSuite(page, browserName)
  await searchFor(page, `in:sent subject:"${subject}"`)
  await page.locator('.row:not(.placeholder)').filter({ hasText: subject }).click()
  await page.locator('.reply-bar').getByRole('button', { name: 'Reply', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Compose' }).locator('input[name=to]')).toHaveValue(/bob@suite\.test/)
})

test('WM-RDR-020: a draft inside a conversation has Edit draft and no Reply or Forward', async ({
  page,
  browserName,
}) => {
  const subject = unique('Thread with draft')
  const messageId = `orig-${Math.random().toString(36).slice(2)}@example.net`
  await addMail(base(), ALICE, { subject, messageId, text: 'The question', receivedAt: '2026-12-01T10:00:00Z' })
  await addMail(base(), ALICE, {
    subject: `Re: ${subject}`,
    from: [{ name: 'Alice', email: ALICE.username }],
    to: [{ name: 'Nina Sender', email: 'nina@example.net' }],
    inReplyTo: messageId,
    text: 'My unfinished answer',
    keywords: { $draft: true },
    mailboxIds: [await mailboxByRole(base(), ALICE, 'drafts')],
    receivedAt: '2026-12-01T11:00:00Z',
  })
  await loginSuite(page, browserName)
  await openMail(page, subject)
  const cards = page.locator('.message')
  await expect(cards).toHaveCount(2)
  const draft = cards.nth(1)
  await expect(draft.getByRole('button', { name: 'Edit draft' })).toBeVisible()
  await expect(draft.getByRole('button', { name: 'Reply', exact: true })).toHaveCount(0)
  await draft.getByRole('button', { name: 'Actions' }).click()
  const items = await page.getByRole('menuitem').allTextContents()
  expect(items).not.toContain('Reply')
  expect(items).not.toContain('Reply all')
  expect(items).not.toContain('Forward')
  expect(items).not.toContain('Add to contacts')
  await page.keyboard.press('Escape')
  await draft.getByRole('button', { name: 'Edit draft' }).click()
  const compose = page.getByRole('region', { name: 'Compose' })
  await expect(compose.getByLabel('Message')).toHaveValue(/My unfinished answer/)
  await expect(compose.locator('input[name=subject]')).toHaveValue(`Re: ${subject}`)
})

test('WM-IMG-015: an image host the proxy cannot reach gives a failed image and no error toast', async ({
  page,
  browserName,
  watch,
}) => {
  watch.allow(/status of 502/)
  const subject = unique('Unreachable images')
  await addMail(base(), ALICE, {
    subject,
    html: '<p>Pictures</p><img id="far" alt="far" src="https://images.unreachable.invalid/p.gif">',
  })
  await loginSuite(page, browserName)
  await openMail(page, subject)
  const proxied = page.waitForResponse((r) => r.url().includes('/webmail/image/'))
  await page.locator('.remote-bar').getByRole('button', { name: 'Load images' }).click()
  expect((await proxied).status()).toBe(502)
  const img = page.frameLocator('.html-body iframe').locator('#far')
  await expect(img).toHaveAttribute('src', /^\/webmail\/image\//)
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBe(0)
  await expect(page.locator('.toast.error')).toHaveCount(0)
})
