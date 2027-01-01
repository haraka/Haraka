import { expect, type Page, test } from '@playwright/test'
import { login, reset, rows, serverState } from './support.ts'

test.beforeEach(async ({ request }) => {
  await reset(request)
  await request.post('/__test/deliver', {
    data: { subject: SINGLE, from: 'Resend Hiring Team', fromEmail: 'hiring@resend.example' },
  })
})

const SINGLE = 'Thanks for your application'

const LONG_HTML = `<html><body>${Array.from({ length: 30 }, (_, i) => `<p>Paragraph ${i + 1}: thank you for applying, we have received your application.</p>`).join('')}</body></html>`

const reader = (page: Page) => page.locator('article.reader')
const bar = (page: Page) => reader(page).getByRole('toolbar', { name: 'Conversation actions' })

async function openConversation(page: Page, subject: string): Promise<void> {
  await login(page)
  await openRow(page, subject)
}

async function openRow(page: Page, subject: string): Promise<void> {
  await rows(page).filter({ hasText: subject }).first().tap()
  await expect(page.locator('.thread-subject')).toBeVisible()
  await expect(page.locator('.message.expanded').first()).toBeVisible()
}

test('one top bar: Back, Archive, Delete, previous and next with the position, and More actions, in one row', async ({
  page,
}) => {
  await openConversation(page, SINGLE)
  await expect(reader(page).getByRole('toolbar')).toHaveCount(1)
  const names = ['Back', 'Archive', 'Delete', 'Previous conversation', 'Next conversation', 'More actions']
  const boxes = []
  for (const name of names) {
    const button = bar(page).getByRole('button', { name })
    await expect(button).toBeVisible()
    const box = await button.boundingBox()
    expect(Math.min(box?.width ?? 0, box?.height ?? 0), `${name} is too small to tap`).toBeGreaterThanOrEqual(44)
    boxes.push(box)
  }
  const centres = boxes.map((b) => (b?.y ?? 0) + (b?.height ?? 0) / 2)
  expect(Math.max(...centres) - Math.min(...centres)).toBeLessThan(2)
  await expect(bar(page).getByText(/^\d+ of [\d,]+$/)).toBeVisible()
  for (const name of ['Spam', 'Flag', 'Mark unread', 'Move to'])
    await expect(bar(page).getByRole('button', { name })).toHaveCount(0)
  const { height } = (await bar(page).boundingBox()) ?? { height: 0 }
  expect(height).toBeLessThan(64)
})

test('each action is in one place: flag only in More actions, Reply only in the bottom bar, no pop-out', async ({
  page,
}) => {
  await openConversation(page, SINGLE)
  await expect(page.getByRole('button', { name: /flag/i })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Reply', exact: true })).toHaveCount(1)
  await expect(page.getByRole('button', { name: 'Actions', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Open in a new tab' })).toHaveCount(0)
  await bar(page).getByRole('button', { name: 'More actions' }).tap()
  const menu = page.getByRole('menu', { name: 'More actions' })
  for (const name of ['Move to', 'Mark unread', 'Flag', 'Spam'])
    await expect(menu.getByRole('menuitem', { name })).toBeVisible()
  await menu.getByRole('menuitem', { name: 'Flag' }).tap()
  await expect(
    page
      .locator('.toast, [role=status]')
      .filter({ hasText: /flagged/i })
      .first(),
  ).toBeVisible()
})

test('More actions: Mark unread marks the conversation unread', async ({ page, request }) => {
  await openConversation(page, SINGLE)
  await bar(page).getByRole('button', { name: 'More actions' }).tap()
  await page.getByRole('menuitem', { name: 'Mark unread' }).tap()
  await expect
    .poll(async () => (await serverState(request)).emails.find((e) => e.subject === SINGLE)?.keywords.$seen)
    .toBeUndefined()
})

test('More actions: Move to opens the folder picker and moves the conversation', async ({ page, request }) => {
  await openConversation(page, SINGLE)
  await bar(page).getByRole('button', { name: 'More actions' }).tap()
  await page.getByRole('menuitem', { name: 'Move to' }).tap()
  await page.getByRole('dialog').getByRole('button', { name: 'Archive' }).tap()
  await expect
    .poll(async () => (await serverState(request)).emails.find((e) => e.subject === SINGLE)?.mailboxes)
    .toEqual(['Archive'])
})

test('the header is collapsed to the sender and the date; Details shows who, the folder and the full header', async ({
  page,
}) => {
  await openConversation(page, SINGLE)
  const message = page.locator('.message.expanded').first()
  await expect(message.locator('.sender')).toBeVisible()
  await expect(message.locator('.addr')).toBeHidden()
  await expect(message.locator('.age')).toBeHidden()
  await expect(message.locator('.chip')).toHaveCount(0)
  await expect(message.locator('.details')).toHaveCount(0)
  await expect(message.getByText('alice@example.com')).toHaveCount(0)
  const toggle = message.getByRole('button', { name: 'Details' })
  expect((await toggle.boundingBox())?.height).toBeGreaterThanOrEqual(44)
  await toggle.tap()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(message.locator('.chip')).toBeVisible()
  await expect(message.locator('.details')).toBeVisible()
  await message.getByRole('button', { name: 'Hide details' }).tap()
  await expect(message.locator('.details')).toHaveCount(0)
})

test('Reply, Reply all and Forward stay at the thumb at the bottom of the screen while a long mail scrolls', async ({
  page,
  request,
}) => {
  await request.post('/__test/deliver', { data: { subject: 'A long one', html: LONG_HTML } })
  await openConversation(page, 'A long one')
  const height = page.viewportSize()?.height ?? 0
  const actions = page.locator('.reply-bar')
  for (const name of ['Reply', 'Reply all', 'Forward'])
    await expect(actions.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 })
  const box = await actions.boundingBox()
  expect((box?.y ?? 0) + (box?.height ?? 0)).toBeGreaterThan(height - 40)
  await actions.getByRole('button', { name: 'Reply', exact: true }).tap()
  await expect(page.getByRole('region', { name: 'Compose' })).toBeVisible()
})

test('a short plain-text mail keeps the reply bar at the bottom of the screen', async ({ page, request }) => {
  await request.post('/__test/deliver', { data: { subject: 'Short one', text: 'Hi.' } })
  await openConversation(page, 'Short one')
  const height = page.viewportSize()?.height ?? 0
  const box = await page.locator('.reply-bar').boundingBox()
  expect((box?.y ?? 0) + (box?.height ?? 0)).toBeGreaterThan(height - 40)
  expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(height)
})

test('the body has the whole width: an HTML frame edge to edge, plain text inset like the header', async ({
  page,
  request,
}) => {
  await request.post('/__test/deliver', { data: { subject: 'Html one', html: LONG_HTML } })
  await request.post('/__test/deliver', { data: { subject: 'Plain one', text: 'Hello there' } })
  const width = page.viewportSize()?.width ?? 0
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    if (scheme === 'light') await openConversation(page, 'Html one')
    else await openRow(page, 'Html one')
    const frame = await page.locator('iframe[title="Message body"]').boundingBox()
    expect(frame?.x).toBeLessThanOrEqual(1)
    expect(frame?.width).toBeGreaterThanOrEqual(width - 2)
    // half the first screen is the body, not bars and boxes
    expect(frame?.y).toBeLessThan(200)
    await expect(page.locator('.message')).toHaveCSS('border-radius', '0px')
    await bar(page).getByRole('button', { name: 'Back' }).tap()
    await rows(page).filter({ hasText: 'Plain one' }).first().tap()
    const text = await page.locator('.plain-body').boundingBox()
    expect(text?.x).toBeLessThanOrEqual(1)
    expect(text?.width).toBeGreaterThanOrEqual(width - 2)
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'the page scrolls sideways',
    ).toBe(true)
    await page.goto('/webmail/')
  }
})

test('in a thread each message has its own menu with its own flag; the bar and bottom bar stay single', async ({
  page,
  request,
}) => {
  const subject = 'Plan for the week'
  await request.post('/__test/deliver', {
    data: { subject, from: 'Ann', fromEmail: 'ann@example.net', text: 'One.', at: '2026-12-30T09:00:00Z', read: true },
  })
  const first = (await serverState(request)).emails.find((e) => e.subject === subject)
  await request.post('/__test/deliver', {
    data: {
      subject: `Re: ${subject}`,
      from: 'Carl',
      fromEmail: 'carl@example.net',
      text: 'Two.',
      at: '2026-12-30T10:00:00Z',
      inReplyTo: first?.messageId,
    },
  })
  const second = (await serverState(request)).emails.find((e) => e.text === 'Two.')
  await request.post('/__test/deliver', {
    data: {
      subject: `Re: ${subject}`,
      from: 'Ann',
      fromEmail: 'ann@example.net',
      text: 'Three.',
      at: '2026-12-30T11:00:00Z',
      inReplyTo: second?.messageId,
    },
  })
  await openConversation(page, subject)
  await expect(page.locator('.message')).toHaveCount(3)
  await expect(reader(page).getByRole('toolbar')).toHaveCount(1)
  await expect(page.locator('.reply-bar')).toHaveCount(1)
  const last = page.locator('.message.expanded').last()
  await last.getByRole('button', { name: 'Message actions' }).tap()
  const menu = page.getByRole('menu', { name: 'Message actions' })
  await expect(menu.getByRole('menuitem', { name: 'Flag' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'Show source' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'Reply', exact: true })).toHaveCount(0)
  await menu.getByRole('menuitem', { name: 'Flag' }).tap()
  await expect
    .poll(async () => (await serverState(request)).emails.find((e) => e.text === 'Three.')?.keywords.$flagged)
    .toBe(true)
  // an earlier message is beyond the bottom bar, which answers the last one
  await page.locator('.message').first().getByRole('button').first().tap()
  await page.locator('.message.expanded').first().getByRole('button', { name: 'Message actions' }).tap()
  await expect(page.getByRole('menuitem', { name: 'Reply', exact: true })).toBeVisible()
})

test('a single message has no per-message Flag: the top bar holds it', async ({ page }) => {
  await openConversation(page, SINGLE)
  await page.locator('.message.expanded').first().getByRole('button', { name: 'Message actions' }).tap()
  const menu = page.getByRole('menu', { name: 'Message actions' })
  await expect(menu.getByRole('menuitem', { name: 'Show source' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: /flag/i })).toHaveCount(0)
  await expect(menu.getByRole('menuitem', { name: /mark (un)?read/i })).toHaveCount(0)
})

test('with the reading pane on, the conversation still has its actions on a phone', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('webmail.pane', 'right'))
  await openConversation(page, SINGLE)
  await expect(bar(page).getByRole('button', { name: 'Archive' })).toBeVisible()
  await expect(bar(page).getByRole('button', { name: 'More actions' })).toBeVisible()
})
