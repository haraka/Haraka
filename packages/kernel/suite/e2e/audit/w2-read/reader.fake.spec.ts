import { fakeTest as test, expect } from './fixtures.ts'
import { login, reset, rows, serverState } from '../../webmail/support.ts'

test.beforeEach(async ({ request }) => reset(request))

const deliver = async (
  request: import('@playwright/test').APIRequestContext,
  data: Record<string, unknown>,
): Promise<void> => {
  const r = await request.post('/__test/deliver', { data })
  expect(r.ok()).toBe(true)
}

test('WM-RDR-004: the external-link icon opens the same conversation in a new tab', async ({ page, context }) => {
  await login(page)
  await rows(page).nth(2).click()
  const subject = (await page.locator('.thread-subject').textContent()) as string
  const hash = new URL(page.url()).hash
  expect(hash).toMatch(/^#\/mailbox\/.+\/thread\//)
  const opened = context.waitForEvent('page')
  await page.getByRole('button', { name: 'Open in a new tab' }).click()
  const tab = await opened
  await expect(tab.locator('.thread-subject')).toHaveText(subject)
  expect(new URL(tab.url()).hash).toBe(hash)
  // the first tab is where it was
  await expect(page.locator('.thread-subject')).toHaveText(subject)
})

test('WM-RDR-005: a collapsed card shows sender, one-line preview and the dated time; a click expands it', async ({
  page,
  request,
}) => {
  await deliver(request, {
    subject: 'Cards',
    at: '2026-11-29T09:00:00Z',
    from: 'Early Bird',
    fromEmail: 'early@example.net',
    text: 'First body line',
    read: true,
  })
  const first = (await (await request.get('/__test/state')).json()) as {
    emails: { messageId: string; subject: string }[]
  }
  const id = first.emails.find((e) => e.subject === 'Cards')?.messageId as string
  await deliver(request, {
    subject: 'Re: Cards',
    at: '2026-11-29T10:00:00Z',
    from: 'Late Owl',
    fromEmail: 'late@example.net',
    text: 'Second body line',
    inReplyTo: id,
    read: true,
  })
  await login(page)
  await rows(page).filter({ hasText: 'Cards' }).first().click()
  const cards = page.locator('.message')
  await expect(cards).toHaveCount(2)
  const early = cards.nth(0)
  const head = early.getByRole('button', { name: /Early Bird/ })
  await expect(head).toHaveAttribute('aria-expanded', 'false')
  await expect(early.locator('.sender')).toHaveText('Early Bird')
  await expect(early.locator('.preview')).toHaveText('First body line')
  const time = early.locator('time')
  await expect(time).toHaveAttribute('title', /2026/)
  await expect(time.locator('.age')).toHaveText(/^\(.+\)$/)
  await expect(early.locator('.plain-body')).toHaveCount(0)
  await head.click()
  await expect(head).toHaveAttribute('aria-expanded', 'true')
  await expect(early.locator('.plain-body')).toContainText('First body line')
  await expect(early.locator('.preview')).toHaveCount(0)
  await head.click()
  await expect(head).toHaveAttribute('aria-expanded', 'false')
  // the last card cannot be told apart by position alone: it is open from the start
  await expect(cards.nth(1).getByRole('button', { name: /Late Owl/ })).toHaveAttribute('aria-expanded', 'true')
})

test('WM-RDR-006: the card flag star flags that one message; Reply quotes it', async ({ page, request }) => {
  await deliver(request, {
    subject: 'Stars',
    at: '2026-11-29T09:00:00Z',
    text: 'one',
    fromEmail: 'a@example.net',
    read: false,
  })
  const state = (await (await request.get('/__test/state')).json()) as {
    emails: { messageId: string; subject: string }[]
  }
  const id = state.emails.find((e) => e.subject === 'Stars')?.messageId as string
  await deliver(request, {
    subject: 'Re: Stars',
    at: '2026-11-29T10:00:00Z',
    text: 'two',
    fromEmail: 'b@example.net',
    inReplyTo: id,
  })
  await login(page)
  await rows(page).filter({ hasText: 'Stars' }).first().click()
  const cards = page.locator('.message')
  await expect(cards).toHaveCount(2)
  const [a, b] = [cards.nth(0), cards.nth(1)]
  await expect(a.locator('.plain-body')).toBeVisible()
  const star = a.getByTitle('Flag this message')
  await expect(star).toHaveAttribute('aria-pressed', 'false')
  await star.click()
  await expect(a.getByTitle('Unflag this message')).toHaveAttribute('aria-pressed', 'true')
  await expect(b.getByTitle('Flag this message')).toHaveAttribute('aria-pressed', 'false')
  await expect
    .poll(async () =>
      (await serverState(request)).emails
        .filter((e) => e.keywords.$flagged && e.subject.includes('Stars'))
        .map((e) => e.subject),
    )
    .toEqual(['Stars'])
  await a.getByTitle('Unflag this message').click()
  await expect(a.getByTitle('Flag this message')).toHaveAttribute('aria-pressed', 'false')
  await expect
    .poll(
      async () =>
        (await serverState(request)).emails.filter((e) => e.keywords.$flagged && e.subject.includes('Stars')).length,
    )
    .toBe(0)
  // Reply from the card quotes that message, not the last one
  await a.getByRole('button', { name: 'Reply', exact: true }).click()
  const compose = page.getByRole('region', { name: 'Compose' })
  await expect(compose.getByLabel('Message')).toHaveValue(/wrote:\n> one/)
  await expect(compose.locator('input[name=to]')).toHaveValue(/a@example\.net/)
})

test('WM-RDR-007: the card Actions menu: Reply all, Forward, Mark unread, Flag, Add to contacts, Show source, Download', async ({
  page,
  request,
}) => {
  await login(page)
  await rows(page).first().click()
  const card = page.locator('.message.expanded').last()
  const menu = () => card.getByRole('button', { name: 'Actions' })
  await menu().click()
  const names = await page.getByRole('menuitem').allTextContents()
  expect(names.map((n) => n.trim())).toEqual([
    'Reply',
    'Reply all',
    'Forward',
    'Mark unread',
    'Flag',
    'Add to contacts',
    'Show source',
    'Download as .eml file',
  ])
  await page.getByRole('menuitem', { name: 'Forward' }).click()
  const compose = page.getByRole('region', { name: 'Compose' })
  await expect(compose.locator('input[name=subject]')).toHaveValue(/^Fwd: /)
  await page.keyboard.press('Escape')
  await expect(compose).toHaveCount(0)
  await menu().click()
  await page.getByRole('menuitem', { name: 'Reply all' }).click()
  await expect(compose.locator('input[name=subject]')).toHaveValue(/^Re: /)
  await page.keyboard.press('Escape')
  const subject = (await page.locator('.thread-subject').textContent()) as string
  await menu().click()
  await page.getByRole('menuitem', { name: 'Flag', exact: true }).click()
  await expect
    .poll(async () => (await serverState(request)).emails.some((e) => e.subject === subject && e.keywords.$flagged))
    .toBe(true)
  await menu().click()
  await expect(page.getByRole('menuitem', { name: 'Unflag' })).toBeVisible()
  await page.keyboard.press('Escape')
  await menu().click()
  await page.getByRole('menuitem', { name: 'Mark unread' }).click()
  await expect
    .poll(async () => (await serverState(request)).emails.find((e) => e.subject === subject)?.keywords.$seen)
    .toBeUndefined()
})

test('WM-RDR-009: Details lists From, To, Date and Size; Hide details closes it', async ({ page }) => {
  await login(page)
  await rows(page).first().click()
  const card = page.locator('.message.expanded').last()
  await expect(card.locator('dl.details')).toHaveCount(0)
  await card.getByRole('button', { name: 'Details' }).click()
  const labels = await card.locator('dl.details dt').allTextContents()
  expect(labels.slice(0, 2)).toEqual(['From', 'To'])
  expect(labels.slice(-2)).toEqual(['Date', 'Size'])
  await expect(card.locator('dl.details dd').last()).toHaveText(/\d/)
  await card.getByRole('button', { name: 'Hide details' }).click()
  await expect(card.locator('dl.details')).toHaveCount(0)
})

test('WM-RDR-014: the HTML body is a sandboxed frame without scripts; its height fits the content and follows it', async ({
  page,
  request,
}) => {
  const tall = '<p>top</p>' + '<div style="height:900px">tall</div>' + '<p id="end">end</p>'
  await deliver(request, { subject: 'Tall HTML', html: tall, fromEmail: 'h@example.net', read: true })
  await login(page)
  await rows(page).filter({ hasText: 'Tall HTML' }).first().click()
  const frame = page.locator('.html-body iframe')
  await expect(frame).toHaveAttribute('title', 'Message body')
  const sandbox = (await frame.getAttribute('sandbox')) ?? ''
  expect(sandbox).not.toContain('allow-scripts')
  expect(await frame.getAttribute('srcdoc')).toContain('tall')
  await expect.poll(async () => (await frame.boundingBox())?.height ?? 0).toBeGreaterThan(900)
  const body = page.frameLocator('.html-body iframe')
  await expect(body.locator('#end')).toBeVisible()
  // the frame follows its content
  await frame.evaluate((f: HTMLIFrameElement) => {
    const d = f.contentDocument as Document
    d.body.insertAdjacentHTML('beforeend', '<div style="height:600px">more</div>')
  })
  await expect.poll(async () => (await frame.boundingBox())?.height ?? 0).toBeGreaterThan(1500)
})

test('WM-RDR-015: a mailto link in an HTML message opens compose to that address, with its subject and cc', async ({
  page,
  request,
}) => {
  await deliver(request, {
    subject: 'Mailto link',
    html: '<p><a href="mailto:Help%20Desk@example.org?subject=Hello%20there&amp;cc=x@example.org">write us</a></p>',
    fromEmail: 'm@example.net',
    read: true,
  })
  await login(page)
  await rows(page).filter({ hasText: 'Mailto link' }).first().click()
  await page.frameLocator('.html-body iframe').getByRole('link', { name: 'write us' }).click()
  const compose = page.getByRole('region', { name: 'Compose' })
  await expect(compose).toBeVisible()
  await expect(compose.locator('input[name=to]')).toHaveValue('Help Desk@example.org')
  await expect(compose.locator('input[name=subject]')).toHaveValue('Hello there')
  await expect(compose.locator('input[name=cc]')).toHaveValue('x@example.org')
})

test('WM-RDR-018: with the reading pane on and nothing open the reader shows the hint', async ({ page }) => {
  await login(page)
  await page.getByRole('button', { name: 'Show the reading pane' }).click()
  const empty = page.locator('.empty-reader')
  await expect(empty).toBeVisible()
  await expect(empty.getByText('Select a conversation to read it')).toBeVisible()
  await expect(empty.locator('kbd')).toHaveText(['c', '/', '?'])
  await expect(empty).toContainText(/Compose.*Search.*Shortcuts/)
})

test('WM-RDR-021: a conversation that is slow to load says Loading… above its cards', async ({ page }) => {
  await login(page)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/jmap/api', async (route) => {
    if (
      route.request().postData()?.includes('fetchHTMLBodyValues') ||
      route.request().postData()?.includes('bodyValues')
    ) {
      await gate
    }
    return route.fallback()
  })
  await rows(page).first().click()
  await expect(page.locator('.reader .loading, article.reader .loading')).toHaveText('Loading…')
  release()
  await expect(page.locator('.loading')).toHaveCount(0)
  await expect(page.locator('.message.expanded').first()).toBeVisible()
})

test('WM-RDR-022: a failing download shows its error as a toast, for the source and for an attachment', async ({
  page,
  watch,
}) => {
  watch.allow(/status of 500/)
  await login(page)
  await page.getByLabel('Search mail').fill('has:attachment')
  await expect(page).toHaveURL(/has%3Aattachment/)
  await rows(page).first().click()
  const card = page.locator('.message.expanded').last()
  page.on('response', () => {})
  await page.route(
    (url) => url.pathname.includes('/jmap/download/'),
    (route) => route.fulfill({ status: 500, contentType: 'text/plain', body: 'disk on fire' }),
  )
  await card.getByRole('button', { name: 'Actions' }).click()
  await page.getByRole('menuitem', { name: 'Show source' }).click()
  const toast = page.locator('.toast.error')
  await expect(toast.first()).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'Message source' })).toHaveCount(0)
  await expect(toast.first()).toContainText('HTTP 500: disk on fire')
  await page
    .locator('.toast.error')
    .first()
    .getByRole('button', { name: /dismiss|close|✕/i })
    .click()
    .catch(() => {})
  await card.locator('.attachment').first().click()
  await expect(page.locator('.toast.error')).not.toHaveCount(0)
  await expect(page.locator('.toast.error').last()).toContainText('HTTP 500: disk on fire')
})

test('WM-RDR-003: Back (title with Esc) returns to the same search; Previous and Next change the address and stop at the ends', async ({
  page,
}) => {
  await login(page)
  await page.getByLabel('Search mail').fill('from:carol')
  await expect(page).toHaveURL(/#\/search\/from%3Acarol/)
  await rows(page).first().click()
  const bar = page.getByRole('toolbar', { name: 'Conversation actions' })
  const back = bar.getByRole('button', { name: 'Back' })
  await expect(back).toHaveAttribute('title', 'Back to the list (Esc)')
  await expect(bar).toContainText(/1 of \d+/)
  await expect(bar.getByRole('button', { name: 'Previous conversation' })).toBeDisabled()
  await expect(bar.getByRole('button', { name: 'Previous conversation' })).toHaveAttribute(
    'title',
    'Previous conversation (k)',
  )
  const next = bar.getByRole('button', { name: 'Next conversation' })
  await expect(next).toHaveAttribute('title', 'Next conversation (j)')
  const first = page.url()
  await next.click()
  await expect(bar).toContainText(/2 of \d+/)
  expect(page.url()).not.toBe(first)
  expect(page.url()).toMatch(/#\/search\/from%3Acarol\/thread\//)
  await back.click()
  await expect(page.locator('.list')).toBeVisible()
  await expect(page).toHaveURL(/#\/search\/from%3Acarol$/)
  await expect(page.getByLabel('Search mail')).toHaveValue('from:carol')
})
