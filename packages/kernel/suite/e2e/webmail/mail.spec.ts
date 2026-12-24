import { expect, type Page, test } from '@playwright/test'
import { SIGN_IN_HINT } from '../../src/auth/web/sign-in-hint.ts'
import { answerConfirm, answerText } from './dialog.ts'
import { login, reset, rows, serverState, watchErrors } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

const iconHref = (page: Page): Promise<string> =>
  page.evaluate(() => document.querySelector<HTMLLinkElement>('link[rel=icon]')?.getAttribute('href') ?? '')

/** The tab icon drawn at 64 px: the badge's red, the site icon's blue, and the white pixels of the count on the badge. */
const iconColours = (page: Page): Promise<{ badge: number[]; site: number[]; digits: number }> =>
  page.evaluate(async () => {
    const img = new Image()
    img.src = document.querySelector<HTMLLinkElement>('link[rel=icon]')?.href ?? ''
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 64
    const ctx = canvas.getContext('2d')
    if (ctx === null) throw new Error('no 2D context')
    ctx.drawImage(img, 0, 0, 64, 64)
    const at = (x: number, y: number): number[] => [...ctx.getImageData(x, y, 1, 1).data].slice(0, 3)
    let digits = 0
    const badge = ctx.getImageData(34, 34, 18, 18).data
    for (let i = 0; i < badge.length; i += 4) {
      const [r = 0, g = 0, b = 0] = badge.subarray(i, i + 3)
      if (r > 240 && g > 240 && b > 240) digits += 1
    }
    return { badge: at(44, 31), site: at(8, 8), digits }
  })

test('sign-in: a wrong password is refused, the right one shows the inbox with unread counts', async ({ page }) => {
  const errors = watchErrors(page)
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill('alice@example.com')
  await page.getByLabel('Password').fill('nope')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('alert')).toHaveText(`Wrong username or password. ${SIGN_IN_HINT}`)
  await page.getByLabel('Password').fill('alice-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(rows(page).first()).toBeVisible()
  await expect(page.locator('[data-role=inbox] .count')).toHaveText(/\d+/)
  expect(await page.evaluate(() => Object.keys(localStorage).length + Object.keys(sessionStorage).length)).toBe(0)
  expect(await page.evaluate(() => document.cookie)).toBe('')
  // Sign-in survives a reload (HttpOnly cookie), and sign-out ends it.
  await page.reload()
  await expect(rows(page).first()).toBeVisible()
  await page.getByRole('button', { name: /^Account alice@example\.com/ }).click()
  await page.getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
  expect(errors).toEqual([])
})

test('an account with a second factor asks for the code', async ({ page }) => {
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill('carol@example.org')
  await page.getByLabel('Password').fill('carol-password')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('alert')).toHaveText('Enter the code from your authenticator app')
  await page.getByLabel('Authentication code').fill('000000')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByRole('alert')).toHaveText(`Wrong password or code. ${SIGN_IN_HINT}`)
  await page.getByLabel('Authentication code').fill('123456')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
})

test('keyboard: j/k, o, u, s, e with undo, ?, /, g-prefix', async ({ page, request }) => {
  await login(page)
  await page.keyboard.press('j')
  await expect(rows(page).nth(0)).toHaveClass(/cursor/)
  await page.keyboard.press('j')
  await expect(rows(page).nth(1)).toHaveClass(/cursor/)
  await page.keyboard.press('k')
  await expect(rows(page).nth(0)).toHaveClass(/cursor/)
  const subject = (await rows(page).nth(0).locator('.subject').textContent()) as string
  await page.keyboard.press('o')
  await expect(page.locator('.thread-subject')).toHaveText(subject)
  await expect(page).toHaveURL(/#\/mailbox\/.+\/thread\//)
  await page.keyboard.press('j')
  const second = (await rows(page).nth(1).locator('.subject').textContent()) as string
  await expect(page.locator('.thread-subject')).toHaveText(second)
  await page.keyboard.press('u')
  await expect(page.locator('.thread-subject')).toHaveCount(0)
  await expect(page.locator('.list')).toBeVisible()
  await page.keyboard.press('s')
  await expect(rows(page).nth(1).locator('.flag')).toBeVisible()
  await expect(page.getByRole('status')).toContainText('Flagged')
  const before = await rows(page).count()
  await page.keyboard.press('e')
  await expect(page.getByRole('status')).toContainText('Archived 1 conversation')
  await expect(page.locator('.row .subject', { hasText: second })).toHaveCount(0)
  await page.keyboard.press('z')
  await expect(page.locator('.row .subject', { hasText: second })).toHaveCount(1)
  expect(await rows(page).count()).toBe(before)
  await page.keyboard.press('?')
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.keyboard.press('/')
  await expect(page.getByLabel('Search mail')).toBeFocused()
  await page.keyboard.press('Escape')
  await page.keyboard.press('g')
  await page.keyboard.press('a')
  await expect(page.locator('[data-role=archive] .folder-link')).toHaveAttribute('aria-current', 'page')
  const state = await serverState(request)
  expect(state.emails.some((e) => e.keywords.$flagged)).toBe(true)
})

test('u right after j: going back is not undone by the address catching up with j', async ({ page }) => {
  // Frames that never come: effects then run on Preact's 100 ms fallback timer, as on a busy machine, after the next
  // key press.
  await page.addInitScript(() => {
    window.requestAnimationFrame = () => 0
  })
  await login(page)
  await page.keyboard.press('j')
  await page.keyboard.press('o')
  await expect(page.locator('.thread-subject')).toHaveText(
    (await rows(page).nth(0).locator('.subject').textContent()) as string,
  )
  await page.keyboard.press('j')
  await expect(page.locator('.thread-subject')).toHaveText(
    (await rows(page).nth(1).locator('.subject').textContent()) as string,
  )
  await page.keyboard.press('u')
  await expect(page.locator('.thread-subject')).toHaveCount(0)
  await expect(page).not.toHaveURL(/\/thread\//)
})

test('search as you type with operators', async ({ page }) => {
  await login(page)
  const search = page.getByLabel('Search mail')
  await search.fill('from:carol')
  await expect(page).toHaveURL(/#\/search\/from%3Acarol/)
  await expect(rows(page).first()).toBeVisible()
  for (const name of await rows(page).locator('.from').allTextContents()) expect(name).toBe('Carol Danvers')
  await search.fill('has:attachment')
  await expect(page).toHaveURL(/has%3Aattachment/)
  await expect(rows(page).first().locator('.row-icons svg')).toBeVisible()
  await search.fill('in:archive')
  await expect(page).toHaveURL(/in%3Aarchive/)
  await expect(rows(page).first()).toBeVisible()
  await search.fill('in:nowhere')
  await expect(page.locator('.search-errors')).toHaveText('no folder "nowhere"')
  await expect(rows(page)).toHaveCount(0)
  await search.fill('subject:"Invoice" -from:dave')
  await expect(rows(page).first().locator('.subject')).toContainText('Invoice')
  for (const s of await rows(page).locator('.subject').allTextContents()) expect(s).toContain('Invoice')
  await expect(rows(page).first().locator('.subject mark')).toHaveText('Invoice')
  await search.fill('zzzz-no-such-thing')
  await expect(page.locator('.empty')).toHaveText('No messages match your search')
  await search.fill('')
  await expect(page).toHaveURL(/#\/mailbox\//)
})

test('multi-select and bulk archive; drag a conversation to a folder', async ({ page, request }) => {
  await login(page)
  for (const i of [0, 1, 2]) await rows(page).nth(i).getByRole('button', { name: 'Select' }).click()
  await expect(page.locator('.sel-count')).toHaveText('3 selected')
  const picked = await page.locator('.row.selected .subject').allTextContents()
  await page.getByRole('toolbar').getByRole('button', { name: 'Archive' }).click()
  await expect(page.getByRole('status')).toContainText('Archived 3 conversations')
  for (const s of picked) await expect(page.locator('.row .subject', { hasText: s })).toHaveCount(0)
  const dragged = (await rows(page).nth(0).locator('.subject').textContent()) as string
  await rows(page).nth(0).dragTo(page.locator('[data-role=junk]'))
  await expect(page.getByRole('status')).toContainText('to Junk')
  await expect(page.locator('.row .subject', { hasText: dragged })).toHaveCount(0)
  const state = await serverState(request)
  expect(state.emails.find((e) => e.subject === dragged)?.mailboxes).toEqual(['Junk'])
  // Shift-click selects a range.
  await rows(page)
    .nth(0)
    .click({ modifiers: ['Meta'] })
  await rows(page)
    .nth(3)
    .click({ modifiers: ['Shift'] })
  await expect(page.locator('.sel-count')).toHaveText('4 selected')
})

test('ranges: Shift-click from the anchor and again moves the end, Cmd/Ctrl-click toggles, Shift+Down extends; Archive takes them all; Escape clears', async ({
  page,
}) => {
  await login(page)
  const count = page.locator('.sel-count')
  const picked = () => page.locator('.row.selected .subject').allTextContents()
  const subjects = await rows(page).locator('.subject').allTextContents()
  await rows(page).nth(1).click()
  await expect(page.locator('.thread-subject')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('.thread-subject')).toBeHidden()

  await rows(page)
    .nth(4)
    .click({ modifiers: ['Shift'] })
  await expect(count).toHaveText('4 selected')
  await rows(page)
    .nth(2)
    .click({ modifiers: ['Shift'] })
  await expect(count).toHaveText('2 selected')
  expect(await picked()).toEqual(subjects.slice(1, 3))
  await rows(page)
    .nth(6)
    .click({ modifiers: ['ControlOrMeta'] })
  await rows(page)
    .nth(1)
    .click({ modifiers: ['ControlOrMeta'] })
  await rows(page)
    .nth(1)
    .click({ modifiers: ['ControlOrMeta'] })
  await expect(count).toHaveText('3 selected')
  // the anchor is row 1 again: the range runs upwards to row 0
  await rows(page)
    .nth(0)
    .click({ modifiers: ['Shift'] })
  expect(await picked()).toEqual([...subjects.slice(0, 3), subjects[6]])
  await rows(page).nth(6).getByRole('button', { name: 'Deselect' }).click()
  await rows(page)
    .nth(8)
    .getByRole('button', { name: 'Select' })
    .click({ modifiers: ['Shift'] })
  expect(await picked()).toEqual([...subjects.slice(0, 3), ...subjects.slice(6, 9)])
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Shift+ArrowUp')
  await expect(count).toHaveText('7 selected')
  expect(await picked()).toEqual([...subjects.slice(0, 3), ...subjects.slice(6, 10)])

  await page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'Archive' }).click()
  await expect(page.getByRole('status')).toContainText('Archived 7 conversations')
  await expect(rows(page).first().locator('.subject')).toHaveText(subjects[3] as string)
  await rows(page)
    .nth(0)
    .click({ modifiers: ['ControlOrMeta'] })
  await rows(page)
    .nth(2)
    .click({ modifiers: ['Shift'] })
  await expect(count).toHaveText('3 selected')
  await page.keyboard.press('Escape')
  await expect(count).toBeHidden()
  await expect(page.locator('.row.selected')).toHaveCount(0)
})

test('folders: create, move mail into it, rename, delete', async ({ page }) => {
  await login(page)
  await page.getByRole('button', { name: 'New folder' }).click()
  await answerText(page, 'Projects', 'Create')
  const folder = page.locator('[data-mailbox=Projects]')
  await expect(folder).toBeVisible()
  await page.keyboard.press('j')
  await page.keyboard.press('m')
  await page.getByRole('searchbox', { name: 'Folder' }).fill('proj')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('status')).toContainText('to Projects')
  await folder.locator('.folder-link').click()
  await expect(rows(page)).toHaveCount(1)
  await folder.locator('.folder-link').dblclick()
  await page.getByLabel('Folder name').fill('Clients')
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-mailbox=Clients]')).toBeVisible()
  await page.locator('[data-mailbox=Clients]').hover()
  await page.getByRole('button', { name: 'Delete Clients' }).click()
  await answerConfirm(page, 'Delete')
  await expect(page.getByRole('status')).toHaveText(/not empty/)
})

test('a pushed message appears without a reload', async ({ page, request }) => {
  await login(page)
  await expect.poll(async () => (await serverState(request)).pushStreams).toBeGreaterThan(0)
  await request.post('/__test/deliver', { data: { subject: 'Pushed while open', from: 'Nina Push' } })
  await expect(rows(page).first().locator('.subject')).toHaveText('Pushed while open')
  await expect(rows(page).first()).toHaveClass(/unread/)
})

test('the tab shows the unread Inbox count while another folder is open, and clears when the Inbox opens', async ({
  page,
  request,
}) => {
  const errors = watchErrors(page)
  await login(page)
  const unread = Number(await page.locator('[data-role=inbox] .count').textContent())
  await expect(page).toHaveTitle('Haraka Webmail')
  await page.locator('[data-role=archive] .folder-link').click()
  await expect(page).toHaveTitle(`Inbox (${unread}) – Haraka Webmail`)
  await expect.poll(() => iconHref(page)).toMatch(/^data:image\/png/)
  const colours = await iconColours(page)
  expect(colours.badge, 'the badge over the icon').toEqual([220, 38, 38])
  expect(colours.site, 'the site icon under it').toEqual([37, 99, 235])
  expect(colours.digits, 'the count on the badge').toBeGreaterThan(40)
  // a message arriving while another folder is open
  await expect.poll(async () => (await serverState(request)).pushStreams).toBeGreaterThan(0)
  await request.post('/__test/deliver', { data: { subject: 'Pushed into the badge' } })
  await expect(page).toHaveTitle(`Inbox (${unread + 1}) – Haraka Webmail`)
  await page.locator('[data-role=inbox] .folder-link').click()
  await expect(page).toHaveTitle('Haraka Webmail')
  expect(await iconHref(page)).toBe('./favicon.svg')
  // the messages are still unread: leaving the Inbox shows the badge again
  await page.locator('[data-role=archive] .folder-link').click()
  await expect(page).toHaveTitle(`Inbox (${unread + 1}) – Haraka Webmail`)
  await expect.poll(() => iconHref(page)).toMatch(/^data:image\/png/)
  expect(errors).toEqual([])
})

/** The tab in the background: Playwright's browser keeps every page visible, so the page is told its state. */
async function setVisibility(page: Page, state: 'hidden' | 'visible'): Promise<void> {
  await page.evaluate((state) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    document.dispatchEvent(new Event('visibilitychange'))
  }, state)
}

test('a hidden tab shows the unread Inbox count with the Inbox open, follows a push, and clears when shown again', async ({
  page,
  request,
}) => {
  const errors = watchErrors(page)
  // No frames come to a hidden tab: the title and icon are written from the timer Preact keeps for that, as in a real one.
  await page.addInitScript(() => {
    window.requestAnimationFrame = () => 0
  })
  await login(page)
  const unread = Number(await page.locator('[data-role=inbox] .count').textContent())
  await expect(page).toHaveTitle('Haraka Webmail')
  await setVisibility(page, 'hidden')
  await expect(page).toHaveTitle(`Inbox (${unread}) – Haraka Webmail`)
  await expect.poll(() => iconHref(page)).toMatch(/^data:image\/png/)
  // a message arriving while the tab is hidden
  await expect.poll(async () => (await serverState(request)).pushStreams).toBeGreaterThan(0)
  await request.post('/__test/deliver', { data: { subject: 'Pushed into a hidden tab' } })
  await expect(page).toHaveTitle(`Inbox (${unread + 1}) – Haraka Webmail`)
  // back on screen the Inbox shows its own unread counts
  await setVisibility(page, 'visible')
  await expect(page).toHaveTitle('Haraka Webmail')
  expect(await iconHref(page)).toBe('./favicon.svg')
  expect(errors).toEqual([])
})

test('per-message actions: show and download the source, reply to that message; storage use shown', async ({
  page,
}) => {
  await login(page)
  await expect(page.locator('.quota')).toContainText(/of 1\.0 GB used/)
  await rows(page).first().click()
  const message = page.locator('.message.expanded').last()
  await message.getByRole('button', { name: 'Actions' }).click()
  await page.getByRole('menuitem', { name: 'Show source' }).click()
  const source = page.getByRole('dialog', { name: 'Message source' }).locator('.source-view')
  await expect(source).toContainText(/^From:/)
  await expect(source).toContainText('Subject:')
  await page.getByRole('button', { name: 'Close' }).click()
  const download = page.waitForEvent('download')
  await message.getByRole('button', { name: 'Actions' }).click()
  await page.getByRole('menuitem', { name: 'Download as .eml file' }).click()
  expect((await download).suggestedFilename()).toMatch(/\.eml$/)
  await message.getByRole('button', { name: 'Reply', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Compose' }).locator('input[name=subject]')).toHaveValue(/^Re: /)
})

test('closing a loading source dialog ignores a late download result or error', async ({ page }) => {
  await login(page)
  await rows(page).first().click()
  const message = page.locator('.message.expanded').last()
  const matchesSourceDownload = (url: URL) =>
    url.pathname.includes('/jmap/download/') && decodeURIComponent(url.pathname).endsWith('.eml')

  for (const status of [200, 500]) {
    let startDownload!: () => void
    let finishDownload!: () => void
    const started = new Promise<void>((resolve) => {
      startDownload = resolve
    })
    const pending = new Promise<void>((resolve) => {
      finishDownload = resolve
    })
    await page.route(matchesSourceDownload, async (route) => {
      startDownload()
      await pending
      await route.fulfill({ status, contentType: 'message/rfc822', body: 'From: sender@example.test\n\nBody' })
    })

    await message.getByRole('button', { name: 'Actions' }).click()
    await page.getByRole('menuitem', { name: 'Show source' }).click()
    await started
    const dialog = page.getByRole('dialog', { name: 'Message source' })
    await expect(dialog).toContainText('Loading…')
    await page.getByRole('button', { name: 'Close' }).click()
    await expect(dialog).toHaveCount(0)

    const finished = page.waitForEvent('requestfinished', (request) => matchesSourceDownload(new URL(request.url())))
    finishDownload()
    await finished
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
    await expect(dialog).toHaveCount(0)
    if (status !== 200) await expect(page.locator('.toast.error')).toHaveCount(0)
    await page.unroute(matchesSourceDownload)
  }
})

test('the source viewer shows the first MiB of a big message as raw bytes, then offers the .eml', async ({ page }) => {
  await login(page)
  await rows(page).first().click()
  const message = page.locator('.message.expanded').last()
  const head = Buffer.from('From: sender@example.test\nSubject: Caf\xe9\nX-Note: \xc3\xa0 la carte\n\n', 'latin1')
  const body = Buffer.alloc(3 * 1024 * 1024, 'a')
  await page.route(
    (url) => url.pathname.includes('/jmap/download/'),
    (route) => route.fulfill({ contentType: 'message/rfc822', body: Buffer.concat([head, body]) }),
  )
  await message.getByRole('button', { name: 'Actions' }).click()
  await page.getByRole('menuitem', { name: 'Show source' }).click()
  const dialog = page.getByRole('dialog', { name: 'Message source' })
  const source = dialog.locator('.source-view')
  await expect(source).toContainText('Subject: Café\nX-Note: à la carte')
  expect((await source.textContent())?.length).toBe(1024 * 1024 - 1)
  await expect(dialog).toContainText('Truncated at 1 MiB')
  const download = page.waitForEvent('download')
  await dialog.getByRole('button', { name: 'Download .eml' }).click()
  expect((await download).suggestedFilename()).toMatch(/\.eml$/)
})

test('an expired session returns to the sign-in form', async ({ page, request }) => {
  await login(page)
  await reset(request)
  await page.locator('[data-role=archive] .folder-link').click()
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
})

test('a thread link survives a reload', async ({ page }) => {
  await login(page)
  await rows(page).nth(2).click()
  const subject = (await page.locator('.thread-subject').textContent()) as string
  await page.reload()
  await expect(page.locator('.thread-subject')).toHaveText(subject)
})

test('mail layout: the list full width, a conversation in its place with n of N; the reading pane is remembered', async ({
  page,
}) => {
  await login(page)
  await expect(page.locator('.reader-col')).toBeHidden()
  await expect(page.locator('.count-pill')).toHaveText(/^1–\d+ of \d+$/)
  await rows(page).nth(1).click()
  await expect(page.locator('.list')).toBeHidden()
  const bar = page.getByRole('toolbar', { name: 'Conversation actions' })
  await expect(bar).toContainText(/2 of \d+/)
  await bar.getByRole('button', { name: 'Next conversation' }).click()
  await expect(bar).toContainText(/3 of \d+/)
  await bar.getByRole('button', { name: 'Previous conversation' }).click()
  await expect(bar).toContainText(/2 of \d+/)
  // a message card: details, folder chip, its own Actions
  const card = page.locator('.message.expanded').last()
  await card.getByRole('button', { name: 'Details' }).click()
  await expect(card.locator('.details')).toContainText('Date')
  await expect(card.locator('.chip')).toHaveText('Inbox')
  await page.keyboard.press('Escape')
  await expect(page.locator('.list')).toBeVisible()

  await page.getByRole('button', { name: 'Show the reading pane' }).click()
  await rows(page).nth(0).click()
  await expect(page.locator('.list')).toBeVisible()
  await expect(page.locator('.thread-subject')).toBeVisible()
  await page.reload()
  await expect(page.locator('.list')).toBeVisible()
  await expect(page.locator('.thread-subject')).toBeVisible()
  await page.getByRole('button', { name: 'Hide the reading pane' }).click()
  await expect(page.locator('.list')).toBeHidden()
})

test('tabs, sort and grouping; undo from the Actions menu', async ({ page }) => {
  await login(page)
  await page.getByRole('tab', { name: 'Unread' }).click()
  await expect(page.getByRole('tab', { name: 'Unread' })).toHaveAttribute('aria-selected', 'true')
  for (const r of await rows(page).all()) await expect(r).toHaveClass(/unread/)
  await page.getByRole('tab', { name: 'Flagged' }).click()
  await expect(page.locator('.empty')).toHaveText('No flagged messages')
  await page.getByRole('tab', { name: 'All' }).click()
  const newest = (await rows(page).nth(0).locator('.subject').textContent()) as string
  await page.getByRole('button', { name: 'Actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Sort' }).click()
  await page.getByRole('menuitemcheckbox', { name: 'Oldest first' }).click()
  await expect(rows(page).nth(0).locator('.subject')).not.toHaveText(newest)
  await page.getByRole('button', { name: 'Actions', exact: true }).click()
  await expect(page.getByRole('menuitem', { name: 'Undo' })).toHaveAttribute('aria-disabled', 'true')
  await page.keyboard.press('Escape')
  const subject = (await rows(page).nth(0).locator('.subject').textContent()) as string
  await rows(page).nth(0).getByRole('button', { name: 'Select' }).click()
  await page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'Archive' }).click()
  await expect(page.locator('.row .subject', { hasText: subject })).toHaveCount(0)
  await page.getByRole('button', { name: 'Actions', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Undo' }).click()
  await expect(page.locator('.row .subject', { hasText: subject })).toHaveCount(1)
  // one row per message
  const conversations = await page.locator('.count-pill').textContent()
  await page.getByRole('button', { name: 'Actions', exact: true }).click()
  await page.getByRole('menuitemcheckbox', { name: 'Group into conversations' }).click()
  await expect(page.getByRole('listbox')).toBeVisible()
  await expect(page.locator('.count-pill')).not.toHaveText(conversations as string)
  await expect(page.locator('.thread-count')).toHaveCount(0)
})
