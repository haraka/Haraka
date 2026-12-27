import { reset } from '../../webmail/support.ts'
import { useFake } from './fake.ts'
import { deliver, listActions, messageIdOf, rowOf, signIn, stored, subjects, toast } from './helpers.ts'
import { evidence, expect, fakeLogin, listRows, test } from './kit.ts'

useFake()

test.use({ timezoneId: 'UTC', locale: 'en-US' })
test.beforeEach(({ request }) => reset(request))

const NOW = '2026-11-28T12:30:00Z'

test('WM-LST-001: a row shows the sender, thread count, time or date, subject, preview and unread state of its conversation', async ({
  page,
  request,
}) => {
  await reset(request, 0)
  const root = await deliver(request, {
    subject: 'Thread root',
    from: 'Zed Zebra',
    fromEmail: 'zed@zoo.example',
    text: 'The first words of the root',
    at: '2026-11-28T11:50:00Z',
  })
  await deliver(request, {
    subject: 'Re: Thread root',
    from: 'Zed Zebra',
    fromEmail: 'zed@zoo.example',
    text: 'A reply preview',
    at: '2026-11-28T11:55:00Z',
    inReplyTo: await messageIdOf(request, root),
  })
  await deliver(request, {
    subject: '',
    from: 'Yan Yak',
    fromEmail: 'yan@zoo.example',
    at: '2026-11-27T09:00:00Z',
    read: true,
    text: 'No subject here',
  })
  await deliver(request, {
    subject: 'Old news',
    from: 'Xi Xerus',
    fromEmail: 'xi@zoo.example',
    at: '2025-03-04T09:00:00Z',
    read: true,
    text: 'From last year',
  })
  await page.clock.setFixedTime(NOW)
  await signIn(page)
  await expect(listRows(page)).toHaveCount(3)

  const [latest, noSubject, old] = [listRows(page).nth(0), listRows(page).nth(1), listRows(page).nth(2)]
  await expect(latest.locator('.from')).toHaveText('Zed Zebra')
  await expect(latest.locator('.avatar')).toHaveText('ZZ')
  await expect(latest.locator('.thread-count')).toHaveText('2')
  await expect(latest.locator('.subject')).toHaveText('Re: Thread root')
  await expect(latest.locator('.preview')).toContainText('A reply preview')
  await expect(latest.locator('time')).toHaveText('11:55 AM')
  await expect(latest).toHaveClass(/unread/)
  await expect(latest.locator('.thread-count')).toBeVisible()

  await expect(noSubject.locator('.subject')).toHaveText('(no subject)')
  await expect(noSubject.locator('.thread-count')).toHaveCount(0)
  await expect(noSubject.locator('time')).toHaveText('Nov 27')
  await expect(noSubject).not.toHaveClass(/unread/)
  await expect(old.locator('time')).toHaveText('Mar 4, 2025')
  await expect(old.locator('.avatar')).toHaveText('XX')

  // the avatar colour follows the sender: the same address in two rows is the same colour, another address another
  const colour = (row: typeof latest) => row.locator('.avatar').evaluate((el) => getComputedStyle(el).backgroundColor)
  expect(await colour(latest)).not.toBe(await colour(noSubject))
  await reset(request, 0)
})

test('WM-LST-001: the attachment icon and the flag mark show on the rows whose conversation has them', async ({
  page,
  request,
}) => {
  await fakeLogin(page)
  const withAttachment = await listRows(page)
    .filter({ has: page.getByRole('img', { name: 'Has attachment' }) })
    .locator('.subject')
    .allTextContents()
  expect(withAttachment.length).toBeGreaterThan(0)
  const state = await stored(request)
  for (const subject of withAttachment)
    expect(state.some((e) => e.subject === subject && e.attachments.length > 0)).toBe(true)
  await listRows(page).first().locator('.row-act[aria-label=Flag]').click({ force: true })
  await expect(listRows(page).first().locator('.flag')).toHaveText('⚑')
  await expect(listRows(page).first().locator('.flag')).toHaveAttribute('title', 'Flagged')
})

test('WM-LST-002: rows not loaded yet are empty placeholders hidden from assistive technology, and fill in when the page arrives', async ({
  page,
  request,
}) => {
  await reset(request, 400)
  await fakeLogin(page)
  await expect(listRows(page).first()).toBeVisible()
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/jmap/api', async (route) => {
    if (route.request().postData()?.includes('"position":150')) await held
    await route.continue()
  })
  await page.locator('.list').evaluate((el) => {
    el.scrollTop = 160 * 64
  })
  const placeholders = page.locator('.row.placeholder')
  await expect(placeholders.first()).toBeVisible()
  await expect(placeholders.first()).toHaveAttribute('aria-hidden', 'true')
  await expect(placeholders.first().locator('.subject')).toHaveCount(0)
  release()
  await expect(placeholders).toHaveCount(0)
  await expect(listRows(page).first().locator('.subject')).not.toHaveText('')
  // only the rows in view and the overscan exist, not the 400 of the list
  expect(await page.locator('.list .row').count()).toBeLessThan(40)
  const total = Number(((await page.locator('.count-pill').textContent()) as string).split(' of ')[1])
  expect(total).toBeGreaterThan(160)
  await expect(page.locator('.spacer')).toHaveCSS('height', `${total * 64}px`)
})

test('WM-LST-003: the position pill follows the scroll', async ({ page, request }) => {
  await reset(request, 200)
  await fakeLogin(page)
  const pill = page.locator('.count-pill')
  const visible = await page.locator('.list').evaluate((el) => Math.ceil(el.clientHeight / 64))
  const total = Number(((await pill.textContent()) as string).split(' of ')[1])
  expect(total).toBeGreaterThan(110)
  await expect(pill).toHaveText(`1–${visible} of ${total}`)
  await page.locator('.list').evaluate((el) => {
    el.scrollTop = 64 * 100
  })
  await expect(pill).toHaveText(`101–${100 + visible} of ${total}`)
  await page.locator('.list').evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await expect(pill).toHaveText(`${total - visible + 1}–${total} of ${total}`)
})

test('WM-LST-004: each empty list says what is missing and shows the key hints', async ({ page, request }) => {
  await reset(request, 0)
  await signIn(page)
  const empty = page.locator('.empty')
  await expect(empty).toHaveText('No messages')
  await expect(empty.locator('svg')).toBeVisible()
  const hints = page.locator('.empty-hints')
  await expect(hints).toHaveText(/c\s*Compose\s*·\s*\/\s*Search\s*·\s*\?\s*Shortcuts/)
  await page.getByRole('tab', { name: 'Unread' }).click()
  await expect(empty).toHaveText('No unread messages')
  await page.getByRole('tab', { name: 'Flagged' }).click()
  await expect(empty).toHaveText('No flagged messages')
  await page.getByRole('tab', { name: 'VIPs' }).click()
  await expect(empty).toHaveText('No messages from your VIPs. Mark a contact as a VIP from its menu.')
  await expect(hints).toBeVisible()
  await page.getByRole('tab', { name: 'All' }).click()
  await page.getByLabel('Search mail').fill('nothing-like-this')
  await expect(empty).toHaveText('No messages match your search')
  await expect(hints).toBeVisible()
  await page.getByLabel('Search mail').fill('')
  await page.locator('[data-role=drafts] .folder-link').click()
  await expect(empty).toHaveText('No messages')
})

test('WM-LST-005: the tabs filter the list: Unread, Flagged and VIPs; the choice shows in aria-selected', async ({
  page,
  request,
}) => {
  await reset(request, 0)
  await deliver(request, {
    subject: 'Read one',
    from: 'Ann A',
    fromEmail: 'ann@zoo.example',
    read: true,
    at: '2026-11-28T10:00:00Z',
  })
  await deliver(request, {
    subject: 'Unread one',
    from: 'Bo B',
    fromEmail: 'bo@zoo.example',
    at: '2026-11-28T10:05:00Z',
  })
  await signIn(page)
  await expect(listRows(page)).toHaveCount(2)
  const tab = (name: string) => page.getByRole('tab', { name, exact: true })
  await expect(page.getByRole('tablist', { name: 'Show' })).toBeVisible()
  await tab('Unread').click()
  await expect(tab('Unread')).toHaveAttribute('aria-selected', 'true')
  await expect(tab('All')).toHaveAttribute('aria-selected', 'false')
  await expect.poll(() => subjects(page)).toEqual(['Unread one'])
  await tab('All').click()
  await rowOf(page, 'Read one').locator('.row-act[aria-label=Flag]').click({ force: true })
  await expect(toast(page)).toContainText('Flagged 1 conversation')
  await tab('Flagged').click()
  await expect.poll(() => subjects(page)).toEqual(['Read one'])
  await expect(listRows(page).first().locator('.flag')).toBeVisible()
  await tab('VIPs').click()
  await expect(tab('VIPs')).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.empty')).toHaveText('No messages from your VIPs. Mark a contact as a VIP from its menu.')
})

test('WM-LST-006: the Actions menu offers sort, grouping, undo, select all and the reading pane, with their state', async ({
  page,
}) => {
  await fakeLogin(page)
  await listActions(page).click()
  const items = page.getByRole('menuitem')
  await expect(items.filter({ hasText: 'Sort' })).toHaveAttribute('aria-haspopup', 'menu')
  await expect(page.getByRole('menuitemcheckbox', { name: 'Group into conversations' })).toHaveAttribute(
    'aria-checked',
    'true',
  )
  await expect(page.getByRole('menuitem', { name: 'Undo' })).toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByRole('menuitem', { name: 'Undo' })).toContainText('z')
  await expect(page.getByRole('menuitem', { name: 'Select all' })).toContainText('* a')
  await expect(page.getByRole('menuitemcheckbox', { name: 'Reading pane' })).toHaveAttribute('aria-checked', 'false')
  await page.getByRole('menuitem', { name: 'Sort' }).click()
  const sort = page.getByRole('menu', { name: 'Sort' })
  for (const name of ['Newest first', 'Oldest first', 'Sender', 'Subject', 'Largest first'])
    await expect(sort.getByRole('menuitemcheckbox', { name })).toBeVisible()
  await expect(sort.getByRole('menuitemcheckbox', { name: 'Newest first' })).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')

  await listActions(page).click()
  await page.getByRole('menuitem', { name: 'Select all' }).click()
  const total = ((await page.locator('.count-pill').textContent()) as string).split(' of ')[1]
  await expect(page.locator('.sel-count')).toHaveText(`${total} selected`)
  await listActions(page).click()
  await page.getByRole('menuitemcheckbox', { name: 'Reading pane' }).click()
  await expect(page.getByRole('button', { name: 'Hide the reading pane' })).toBeVisible()
  await listActions(page).click()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Reading pane' })).toHaveAttribute('aria-checked', 'true')
})

test('WM-LST-008: grouping off lists one row per message, calls the list Messages and changes the total', async ({
  page,
  request,
}) => {
  await reset(request, 0)
  const root = await deliver(request, {
    subject: 'Topic',
    from: 'Ann A',
    fromEmail: 'ann@zoo.example',
    at: '2026-11-28T10:00:00Z',
  })
  await deliver(request, {
    subject: 'Re: Topic',
    from: 'Bo B',
    fromEmail: 'bo@zoo.example',
    at: '2026-11-28T10:05:00Z',
    inReplyTo: await messageIdOf(request, root),
  })
  await deliver(request, { subject: 'Other', from: 'Cy C', fromEmail: 'cy@zoo.example', at: '2026-11-28T09:00:00Z' })
  await signIn(page)
  await expect(page.getByRole('region', { name: 'Conversations' })).toBeVisible()
  await expect(listRows(page)).toHaveCount(2)
  await expect(page.locator('.count-pill')).toHaveText('1–2 of 2')
  await expect(page.locator('.thread-count')).toHaveText('2')
  await listActions(page).click()
  await page.getByRole('menuitemcheckbox', { name: 'Group into conversations' }).click()
  await expect(page.getByRole('region', { name: 'Messages' })).toBeVisible()
  await expect(listRows(page)).toHaveCount(3)
  await expect(page.locator('.count-pill')).toHaveText('1–3 of 3')
  await expect(page.locator('.thread-count')).toHaveCount(0)
  await expect.poll(() => subjects(page)).toEqual(['Re: Topic', 'Topic', 'Other'])
})

test('WM-LST-009: the select-all checkbox selects every loaded row, and clears them; it is checked only when all are selected', async ({
  page,
}) => {
  await fakeLogin(page)
  const all = page.getByRole('checkbox', { name: 'Select all' })
  await expect(all).not.toBeChecked()
  await all.check()
  // every conversation of the 60 messages is loaded (one page)
  const loaded = Number(((await page.locator('.count-pill').textContent()) as string).split(' of ')[1])
  expect(loaded).toBeGreaterThan(20)
  await expect(page.locator('.sel-count')).toHaveText(`${loaded} selected`)
  await expect(page.locator('.row.selected')).toHaveCount(await listRows(page).count())
  await expect(all).toBeChecked()
  // one row less: no longer every row, so unchecked
  await listRows(page).nth(2).getByRole('button', { name: 'Deselect' }).click()
  await expect(page.locator('.sel-count')).toHaveText(`${loaded - 1} selected`)
  await expect(all).not.toBeChecked()
  await all.check()
  await expect(all).toBeChecked()
  await all.uncheck()
  await expect(page.locator('.row.selected')).toHaveCount(0)
  await expect(page.locator('.sel-count')).toHaveCount(0)
})

test('WM-LST-010: the avatar button selects a row and Shift+click on it selects a range; the toolbar counts them and Clear empties', async ({
  page,
}) => {
  await fakeLogin(page)
  const avatar = (i: number) => listRows(page).nth(i).locator('.avatar')
  await expect(avatar(1)).toHaveAttribute('aria-label', 'Select')
  await avatar(1).click()
  await expect(avatar(1)).toHaveAttribute('aria-label', 'Deselect')
  await expect(avatar(1)).toHaveText('✓')
  await expect(page.locator('.sel-count')).toHaveText('1 selected')
  await avatar(4).click({ modifiers: ['Shift'] })
  await expect(page.locator('.sel-count')).toHaveText('4 selected')
  await expect(page.locator('.row.selected')).toHaveCount(4)
  await expect(page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'Clear' })).toBeVisible()
  await page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'Clear' }).click()
  await expect(page.locator('.row.selected')).toHaveCount(0)
  await expect(avatar(1)).toHaveAttribute('aria-label', 'Select')
})

test('WM-LST-011: the hover buttons act on their own row: Archive, Delete, Mark read or unread, Flag', async ({
  page,
  request,
}) => {
  await reset(request, 0)
  for (const [i, subject] of ['One', 'Two', 'Three', 'Four'].entries())
    await deliver(request, { subject, from: 'Ann A', fromEmail: 'ann@zoo.example', at: `2026-11-28T1${i}:00:00Z` })
  await signIn(page)
  const buttons = (subject: string) => rowOf(page, subject).locator('.row-actions')
  await rowOf(page, 'Four').hover()
  await expect(buttons('Four')).toBeVisible()
  await expect(buttons('Four').locator('.row-act')).toHaveCount(4)
  for (const name of ['Archive', 'Delete', 'Mark read', 'Flag'])
    await expect(buttons('Four').getByRole('button', { name })).toBeVisible()

  await buttons('Four').getByRole('button', { name: 'Flag' }).click()
  await expect(rowOf(page, 'Four').locator('.flag')).toBeVisible()
  await expect(rowOf(page, 'Three').locator('.flag')).toHaveCount(0)
  await expect(buttons('Four').getByRole('button', { name: 'Unflag' })).toBeVisible()

  await buttons('Four').getByRole('button', { name: 'Mark read' }).click()
  await expect(rowOf(page, 'Four')).not.toHaveClass(/unread/)
  await expect(rowOf(page, 'Three')).toHaveClass(/unread/)
  await expect(buttons('Four').getByRole('button', { name: 'Mark unread' })).toBeVisible()
  await buttons('Four').getByRole('button', { name: 'Mark unread' }).click()
  await expect(rowOf(page, 'Four')).toHaveClass(/unread/)

  await rowOf(page, 'Three').hover()
  await buttons('Three').getByRole('button', { name: 'Archive' }).click()
  await expect(toast(page)).toContainText('Archived 1 conversation')
  await expect(rowOf(page, 'Three')).toHaveCount(0)
  await rowOf(page, 'Two').hover()
  await buttons('Two').getByRole('button', { name: 'Delete' }).click()
  await expect(toast(page)).toContainText('Deleted 1 conversation')
  await expect(rowOf(page, 'Two')).toHaveCount(0)
  await expect.poll(() => subjects(page)).toEqual(['Four', 'One'])
  const state = await stored(request)
  expect(state.find((e) => e.subject === 'Three')?.mailboxes).toEqual(['Archive'])
  expect(state.find((e) => e.subject === 'Two')?.mailboxes).toEqual(['Trash'])
  expect(state.find((e) => e.subject === 'Four')?.keywords).toHaveProperty('$flagged')
  // in the Archive folder the Archive button is not offered
  await page.locator('[data-role=archive] .folder-link').click()
  await rowOf(page, 'Three').hover()
  await expect(buttons('Three').getByRole('button', { name: 'Archive' })).toHaveCount(0)
  await expect(buttons('Three').getByRole('button', { name: 'Delete' })).toBeVisible()
})

test('WM-LST-012: a click opens the conversation at its address; Ctrl or Cmd click toggles without opening; a draft opens in compose', async ({
  page,
}) => {
  await fakeLogin(page)
  const subject = (await listRows(page).nth(2).locator('.subject').textContent()) as string
  await listRows(page).nth(2).click()
  await expect(page).toHaveURL(/#\/mailbox\/[^/]+\/thread\//)
  await expect(page.locator('.thread-subject')).toHaveText(subject)
  await page.keyboard.press('u')
  await expect(page.locator('.thread-subject')).toHaveCount(0)
  await listRows(page)
    .nth(3)
    .click({ modifiers: ['ControlOrMeta'] })
  await expect(page).not.toHaveURL(/thread/)
  await expect(page.locator('.sel-count')).toHaveText('1 selected')
  await listRows(page)
    .nth(3)
    .click({ modifiers: ['ControlOrMeta'] })
  await expect(page.locator('.sel-count')).toHaveCount(0)

  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.locator('input[name=subject]').fill('Half written')
  await compose.getByLabel('Message').fill('Dear nobody')
  await expect(compose.locator('.save-state')).toHaveText('Draft saved', { timeout: 10_000 })
  await page.keyboard.press('Escape')
  await expect(compose).toHaveCount(0)
  await page.locator('[data-role=drafts] .folder-link').click()
  await listRows(page).filter({ hasText: 'Half written' }).click()
  await expect(compose.locator('input[name=subject]')).toHaveValue('Half written')
  await expect(compose.getByLabel('Message')).toHaveValue(/^Dear nobody/)
  await expect(page.locator('.thread-subject')).toHaveCount(0)
})

test('WM-LST-013: Space on a focused row toggles its selection without scrolling the list', async ({ page }) => {
  await fakeLogin(page)
  await listRows(page).nth(1).focus()
  const before = await page.locator('.list').evaluate((el) => el.scrollTop)
  await page.keyboard.press('Space')
  await expect(listRows(page).nth(1)).toHaveClass(/selected/)
  await expect(page.locator('.sel-count')).toHaveText('1 selected')
  await page.keyboard.press('Space')
  await expect(listRows(page).nth(1)).not.toHaveClass(/selected/)
  expect(await page.locator('.list').evaluate((el) => el.scrollTop)).toBe(before)
  await expect(page).not.toHaveURL(/thread/)
})

test('WM-LST-014: a search that cannot be read shows the parser errors in red and the hint that operators are English', async ({
  page,
}) => {
  await fakeLogin(page)
  const search = page.getByLabel('Search mail')
  const errors = page.locator('.search-errors')
  const hint = page.locator('.search-hint')
  await search.fill('in:nowhere')
  await expect(errors).toHaveText('no folder "nowhere"')
  await expect(hint).toHaveText(
    'Search operators are in English: from:, to:, cc:, subject:, in:, has:, is:, before:, after:, larger:, smaller:.',
  )
  await expect(errors).toHaveCSS('color', 'rgb(185, 28, 28)')
  await search.fill('before:xyz')
  await expect(errors).toHaveText('cannot read before:xyz')
  await search.fill('from:bob )')
  await expect(errors).toHaveText('unmatched )')
  await search.fill('(from:bob')
  await expect(errors).toHaveText('missing )')
  await expect(listRows(page)).toHaveCount(0)
  await search.fill('from:bob')
  await expect(errors).toHaveCount(0)
  await expect(hint).toHaveCount(0)
  await expect(listRows(page).first()).toBeVisible()
})

test('WM-LST-015: a message delivered while the list is open appears on top, unread, with updated counts and no reload', async ({
  page,
  request,
}) => {
  await fakeLogin(page)
  const inbox = page.locator('[data-role=inbox] .count')
  const unread = Number(await inbox.textContent())
  const total = Number(((await page.locator('.count-pill').textContent()) as string).split(' of ')[1])
  await expect
    .poll(async () => ((await (await request.get('/__test/state')).json()) as { pushStreams: number }).pushStreams)
    .toBeGreaterThan(0)
  await deliver(request, { subject: 'Fresh from the wire', from: 'Nina Push' })
  await expect(listRows(page).first().locator('.subject')).toHaveText('Fresh from the wire')
  await expect(listRows(page).first()).toHaveClass(/unread/)
  await expect(inbox).toHaveText(String(unread + 1))
  await expect(page.locator('.count-pill')).toContainText(`of ${total + 1}`)
})

test('WM-LST-017: the reading pane button and the Actions menu switch between the full list and list with reader side by side; localStorage keeps it', async ({
  page,
}) => {
  await fakeLogin(page)
  await expect(page.locator('.reader-col')).toBeHidden()
  expect(await page.evaluate(() => localStorage.getItem('webmail.pane'))).toBeNull()
  await page.getByRole('button', { name: 'Show the reading pane' }).click()
  await expect(page.locator('.reader-col')).toBeVisible()
  await expect(page.locator('.list')).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('webmail.pane'))).toBe('right')
  await listRows(page).first().click()
  await expect(page.locator('.list')).toBeVisible()
  await expect(page.locator('.thread-subject')).toBeVisible()
  await page.reload()
  await expect(page.locator('.thread-subject')).toBeVisible()
  await page.keyboard.press('u')
  await expect(page.locator('.thread-subject')).toHaveCount(0)
  await expect(page.locator('.list')).toBeVisible()
  await listActions(page).click()
  await page.getByRole('menuitemcheckbox', { name: 'Reading pane' }).click()
  await expect(page.locator('.reader-col')).toBeHidden()
  expect(await page.evaluate(() => localStorage.getItem('webmail.pane'))).not.toBe('right')
  await page.reload()
  await expect(page.locator('.reader-col')).toBeHidden()
  await evidence(page, 'w1-shell-lst-017')
})
