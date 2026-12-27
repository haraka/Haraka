import { reset, serverState } from '../../webmail/support.ts'
import { useFake } from './fake.ts'
import { expect, fakeLogin, listRows, test } from './kit.ts'

useFake()

test.beforeEach(({ request, problems }) => {
  // the seeded HTML messages carry a script that the sandboxed message frame refuses to run
  problems.allow.push(/Blocked script execution in 'about:srcdoc'/)
  return reset(request)
})

const cursorRow = (page: import('@playwright/test').Page) => page.locator('.row.cursor')
const compose = (page: import('@playwright/test').Page) => page.getByRole('region', { name: 'Compose' })

async function subjectAt(page: import('@playwright/test').Page, i: number): Promise<string> {
  return (await listRows(page).nth(i).locator('.subject').textContent()) as string
}

test('WM-KBD-001: j, k and the arrow keys move the cursor and keep its row in view', async ({ page }) => {
  await fakeLogin(page)
  await page.keyboard.press('ArrowDown')
  await expect(listRows(page).nth(0)).toHaveClass(/cursor/)
  await page.keyboard.press('ArrowDown')
  await expect(listRows(page).nth(1)).toHaveClass(/cursor/)
  await page.keyboard.press('ArrowUp')
  await expect(listRows(page).nth(0)).toHaveClass(/cursor/)
  await page.keyboard.press('j')
  await page.keyboard.press('k')
  await expect(listRows(page).nth(0)).toHaveClass(/cursor/)
  await expect(page.locator('.thread-subject')).toHaveCount(0)
  for (let i = 0; i < 24; i++) await page.keyboard.press('j')
  await expect(cursorRow(page)).toHaveCount(1)
  const list = (await page.locator('.list').boundingBox()) as { y: number; height: number }
  await expect
    .poll(async () => {
      const row = await cursorRow(page).boundingBox()
      return row !== null && row.y >= list.y - 1 && row.y + row.height <= list.y + list.height + 1
    })
    .toBe(true)
  for (let i = 0; i < 24; i++) await page.keyboard.press('ArrowUp')
  await expect(listRows(page).nth(0)).toHaveClass(/cursor/)
})

test('WM-KBD-002: Enter opens the conversation under the cursor, like o', async ({ page }) => {
  await fakeLogin(page)
  await page.keyboard.press('j')
  await page.keyboard.press('j')
  const subject = await subjectAt(page, 1)
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/#\/mailbox\/.+\/thread\//)
  await expect(page.locator('.thread-subject')).toHaveText(subject)
})

test('WM-KBD-003: Escape and u close compose first, then the conversation, then the selection, then the search box', async ({
  page,
}) => {
  await fakeLogin(page)
  await page.keyboard.press('j')
  await page.keyboard.press('o')
  await expect(page.locator('.thread-subject')).toBeVisible()
  await page.keyboard.press('c')
  await expect(compose(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(compose(page)).toHaveCount(0)
  await expect(page.locator('.thread-subject')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('.thread-subject')).toHaveCount(0)
  await expect(page).not.toHaveURL(/\/thread\//)
  await page.keyboard.press('x')
  await expect(page.locator('.sel-count')).toHaveText('1 selected')
  await page.keyboard.press('u')
  await expect(page.locator('.sel-count')).toHaveCount(0)
  await page.keyboard.press('/')
  const search = page.getByLabel('Search mail')
  await expect(search).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(search).not.toBeFocused()
  // u is a letter in a text field: it does nothing there
  await page.keyboard.press('/')
  await page.keyboard.press('u')
  await expect(search).toHaveValue('u')
})

test('WM-KBD-007: y archives like e, and the toast offers Undo', async ({ page, request }) => {
  await fakeLogin(page)
  await page.keyboard.press('j')
  const subject = await subjectAt(page, 0)
  await page.keyboard.press('y')
  await expect(page.getByRole('status')).toContainText('Archived 1 conversation')
  await expect(page.locator('.row .subject', { hasText: subject })).toHaveCount(0)
  expect((await serverState(request)).emails.find((e) => e.subject === subject)?.mailboxes).toEqual(['Archive'])
  await page.getByRole('status').getByRole('button', { name: 'Undo' }).click()
  await expect(page.locator('.row .subject', { hasText: subject })).toHaveCount(1)
  await expect
    .poll(async () => (await serverState(request)).emails.find((e) => e.subject === subject)?.mailboxes)
    .toEqual(['Inbox'])
})

test('WM-KBD-013: x selects the cursor row, * then a selects all loaded, Shift+arrows extend', async ({ page }) => {
  await fakeLogin(page)
  await page.keyboard.press('j')
  await page.keyboard.press('x')
  await expect(listRows(page).nth(0)).toHaveClass(/selected/)
  await expect(page.locator('.sel-count')).toHaveText('1 selected')
  await page.keyboard.press('x')
  await expect(page.locator('.sel-count')).toHaveCount(0)
  await page.keyboard.press('j')
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Shift+ArrowDown')
  await expect(page.locator('.sel-count')).toHaveText('3 selected')
  await page.keyboard.press('Shift+ArrowUp')
  await expect(page.locator('.sel-count')).toHaveText('2 selected')
  await page.keyboard.press('Escape')
  await expect(page.locator('.sel-count')).toHaveCount(0)
  await page.keyboard.press('*')
  await page.keyboard.press('a')
  const all = await page.locator('.sel-count').textContent()
  const n = Number(/^(\d+) selected$/.exec(all ?? '')?.[1])
  expect(n).toBeGreaterThan(20)
  await expect(page.locator('.select-all')).toBeChecked()
})

test('WM-KBD-018: Ctrl+Enter and Cmd+Enter both start the send', async ({ page, request }) => {
  await fakeLogin(page)
  for (const [i, chord] of ['Control+Enter', 'Meta+Enter'].entries()) {
    await page.keyboard.press('c')
    await compose(page).locator('input[name=to]').fill('Bob <bob@example.net>')
    await compose(page).locator('input[name=subject]').fill(`Chord ${i}`)
    await compose(page).getByLabel('Message').fill('text')
    await page.keyboard.press(chord)
    await expect(compose(page)).toHaveCount(0)
    await expect(page.getByRole('status').filter({ hasText: `Chord ${i}` })).toBeVisible()
  }
  await expect
    .poll(async () => (await serverState(request)).outbox.map((o) => o.subject).sort(), { timeout: 20_000 })
    .toEqual(['Chord 0', 'Chord 1'])
})

test('WM-KBD-019: g then i, d, s, a, t go to the role folders', async ({ page }) => {
  await fakeLogin(page)
  for (const [key, role] of [
    ['s', 'sent'],
    ['t', 'trash'],
    ['d', 'drafts'],
    ['a', 'archive'],
    ['i', 'inbox'],
  ] as const) {
    await page.keyboard.press('g')
    await page.keyboard.press(key)
    await expect(page.locator(`[data-role=${role}] .folder-link`)).toHaveAttribute('aria-current', 'page')
    await expect(page).toHaveURL(/#\/mailbox\//)
  }
})

test('WM-KBD-022: after g or * only the next key is a chord; any other key ends it and later keys are single keys', async ({
  page,
}) => {
  await fakeLogin(page)
  await page.keyboard.press('j')
  await expect(listRows(page).nth(0)).toHaveClass(/cursor/)
  await page.keyboard.press('g')
  await page.keyboard.press('j')
  await expect(listRows(page).nth(0)).toHaveClass(/cursor/)
  await page.keyboard.press('j')
  await expect(listRows(page).nth(1)).toHaveClass(/cursor/)
  await page.keyboard.press('*')
  await page.keyboard.press('x')
  await expect(page.locator('.sel-count')).toHaveCount(0)
  await page.keyboard.press('x')
  await expect(page.locator('.sel-count')).toHaveText('1 selected')
  await page.keyboard.press('Escape')
  await page.keyboard.press('g')
  await page.keyboard.press('g')
  await page.keyboard.press('j')
  await expect(listRows(page).nth(2)).toHaveClass(/cursor/)
  await expect(page.locator('[data-role=archive] .folder-link')).not.toHaveAttribute('aria-current', 'page')
  await page.keyboard.press('g')
  await page.keyboard.press('a')
  await expect(page.locator('[data-role=archive] .folder-link')).toHaveAttribute('aria-current', 'page')
})

test('WM-KBD-023: keys are ignored in text fields and with Ctrl, Alt or Meta held', async ({ page, request }) => {
  await fakeLogin(page)
  const stored = async () => (await serverState(request)).emails.filter((e) => !e.mailboxes.includes('Drafts'))
  const before = await stored()
  await page.keyboard.press('/')
  await page.keyboard.type('jjke#')
  await expect(page.getByLabel('Search mail')).toHaveValue('jjke#')
  await page.getByLabel('Search mail').fill('')
  await page.keyboard.press('Escape')
  await expect(page.locator('.row.cursor')).toHaveCount(0)
  await page.keyboard.press('c')
  await compose(page).getByLabel('Message').click()
  await page.keyboard.type('jek!#')
  await expect(compose(page).getByLabel('Message')).toHaveValue('jek!#')
  await page.keyboard.press('Escape')
  await expect(compose(page)).toHaveCount(0)

  await page.keyboard.press('j')
  await expect(listRows(page).nth(0)).toHaveClass(/cursor/)
  for (const chord of ['Control+j', 'Alt+j', 'Meta+j', 'Control+e', 'Alt+e', 'Meta+e', 'Control+s', 'Alt+#']) {
    await page.keyboard.press(chord)
    await expect(listRows(page).nth(0)).toHaveClass(/cursor/)
  }
  await expect(page.getByRole('status')).toHaveCount(0)
  expect(await stored()).toEqual(before)
})

test('WM-KBD-025: Enter and Space on a focused button press it and do not open the cursor row', async ({ page }) => {
  await fakeLogin(page)
  await page.keyboard.press('j')
  const flagged = page.getByRole('tab', { name: 'Flagged' })
  await flagged.focus()
  await page.keyboard.press('Enter')
  await expect(flagged).toHaveAttribute('aria-selected', 'true')
  await expect(page).not.toHaveURL(/\/thread\//)
  const all = page.getByRole('tab', { name: 'All' })
  await all.focus()
  await page.keyboard.press('Space')
  await expect(all).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.thread-subject')).toHaveCount(0)
  const pane = page.getByRole('button', { name: /reading pane/ })
  const label = await pane.getAttribute('aria-label')
  await pane.focus()
  await page.keyboard.press('Enter')
  await expect(pane).not.toHaveAttribute('aria-label', label as string)
  await expect(page.locator('.thread-subject')).toHaveCount(0)
})

test('WM-KBD-026: while composing, j and e do nothing; z undoes the last action and u closes compose', async ({
  page,
}) => {
  await fakeLogin(page)
  await page.keyboard.press('j')
  const subject = await subjectAt(page, 0)
  await page.keyboard.press('e')
  await expect(page.getByRole('status')).toContainText('Archived 1 conversation')
  await expect(page.locator('.row .subject', { hasText: subject })).toHaveCount(0)
  await page.keyboard.press('c')
  await expect(compose(page)).toBeVisible()
  // focus on the page itself, as after a click on the compose header, not in a field
  await compose(page).locator('header').first().click()
  await expect(compose(page).locator('input:focus, textarea:focus')).toHaveCount(0)
  const first = await subjectAt(page, 0)
  const cursor = await cursorRow(page).locator('.subject').textContent()
  await page.keyboard.press('j')
  await page.keyboard.press('j')
  await page.keyboard.press('e')
  await expect(cursorRow(page).locator('.subject')).toHaveText(cursor as string)
  await expect(listRows(page).first().locator('.subject')).toHaveText(first)
  await expect(page.getByRole('status')).toContainText('Archived 1 conversation')
  await page.keyboard.press('z')
  await expect(page.locator('.row .subject', { hasText: subject })).toHaveCount(1)
  await expect(compose(page)).toBeVisible()
  await page.keyboard.press('u')
  await expect(compose(page)).toHaveCount(0)
})

test('WM-KBD-022: a g left alone for an hour is still waiting for its letter', async ({ page }) => {
  await fakeLogin(page)
  await page.keyboard.press('g')
  await page.clock.install()
  await page.clock.fastForward('01:00:00')
  await page.keyboard.press('a')
  await expect(page.locator('[data-role=archive] .folder-link')).toHaveAttribute('aria-current', 'page')
})

test('WM-KBD-024: nothing acts behind a dialog or a menu; Escape closes the dialog or menu first', async ({
  page,
  request,
}) => {
  await fakeLogin(page)
  const stored = async () => (await serverState(request)).emails
  const before = await stored()
  await page.keyboard.press('j')
  await page.keyboard.press('?')
  const help = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
  await expect(help).toBeVisible()
  for (const key of ['j', 'e', '#', 's', 'c', 'x']) await page.keyboard.press(key)
  await expect(help).toBeVisible()
  await expect(compose(page)).toHaveCount(0)
  await expect(page.locator('.sel-count')).toHaveCount(0)
  await expect(listRows(page).nth(0)).toHaveClass(/cursor/)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await page.keyboard.press('m')
  const move = page.getByRole('dialog', { name: 'Move to folder' })
  await expect(move).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(move).toHaveCount(0)

  await page.keyboard.press('Shift+F10')
  await expect(page.getByRole('menu')).toBeVisible()
  for (const key of ['e', '#', 's', 'c']) await page.keyboard.press(key)
  await expect(compose(page)).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(page.getByRole('status')).toHaveCount(0)
  expect(await stored()).toEqual(before)
})
