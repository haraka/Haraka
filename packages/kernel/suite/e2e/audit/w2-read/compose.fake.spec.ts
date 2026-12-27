import { fakeTest as test, knownBug, evidence, expect } from './fixtures.ts'
import { login, reset, rows, serverState } from '../../webmail/support.ts'
import type { Page } from '@playwright/test'

test.beforeEach(async ({ request }) => reset(request))

const pane = (page: Page) => page.getByRole('region', { name: 'Compose' })
const drafts = async (request: import('@playwright/test').APIRequestContext) =>
  (await serverState(request)).emails.filter((e) => e.mailboxes.includes('Drafts'))

test('WM-CMP-001: c opens Compose with the empty To focused and every label named', async ({ page }) => {
  await login(page)
  await page.getByRole('button', { name: 'Compose' }).click()
  const compose = pane(page)
  await expect(compose.getByRole('heading', { level: 2 })).toHaveText('New message')
  await expect(compose.getByRole('combobox', { name: 'To' })).toBeFocused()
  await expect(compose.getByRole('combobox', { name: 'To' })).toHaveValue('')
  await expect(compose.getByLabel('Subject')).toBeVisible()
  await expect(compose.getByLabel('Message')).toBeVisible()
  for (const name of ['Send', 'Attach', 'Rich text', 'Discard', 'Cc/Bcc', 'Close'])
    await expect(compose.getByRole('button', { name, exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(compose).toHaveCount(0)
  // a reply puts the cursor in the body, above the quote (WM-CMP-007)
  await rows(page).first().click()
  await page.keyboard.press('r')
  const message = compose.getByLabel('Message')
  await expect(message).toBeFocused()
  expect(await message.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, 0])
})

test('WM-CMP-004: To, Cc and Bcc take names, quoted commas and semicolons; the sent mail reaches all of them', async ({
  page,
  request,
}) => {
  await login(page)
  await page.keyboard.press('c')
  const compose = pane(page)
  const to = compose.getByRole('combobox', { name: 'To' })
  await to.fill('Ann <ann@example.net>, "Last, First" <first@example.net>; plain@example.net')
  await compose.getByRole('button', { name: 'Cc/Bcc' }).click()
  await expect(compose.getByRole('button', { name: 'Cc/Bcc' })).toHaveCount(0)
  await compose.getByRole('combobox', { name: 'Cc', exact: true }).fill('copy@example.net')
  await compose.getByRole('combobox', { name: 'Bcc', exact: true }).fill('blind@example.net')
  await compose.getByLabel('Subject').fill('Forms of addresses')
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('Message sent', { timeout: 20_000 })
  const sent = (await serverState(request)).outbox.find((o) => o.subject === 'Forms of addresses')
  expect(sent?.rcpt.sort()).toEqual(
    ['ann@example.net', 'blind@example.net', 'copy@example.net', 'first@example.net', 'plain@example.net'].sort(),
  )
})

test('WM-CMP-004: half-typed text survives the autosave; a draft with Cc and Bcc reopens with them shown', async ({
  page,
  request,
}) => {
  await login(page)
  await page.keyboard.press('c')
  const compose = pane(page)
  await compose.getByRole('button', { name: 'Cc/Bcc' }).click()
  await compose.getByRole('combobox', { name: 'Cc', exact: true }).fill('copy@example.net')
  await compose.getByRole('combobox', { name: 'Bcc', exact: true }).fill('blind@example.net')
  const to = compose.getByRole('combobox', { name: 'To' })
  await to.fill('ann@example.net, half')
  await compose.getByLabel('Subject').fill('Half typed')
  await expect(compose.locator('.save-state')).toHaveText('Draft saved', { timeout: 10_000 })
  await expect(to).toHaveValue('ann@example.net, half')
  await page.keyboard.press('Escape')
  await expect(compose).toHaveCount(0)
  expect((await drafts(request)).map((d) => d.subject)).toEqual(['Half typed'])
  await page.keyboard.press('g')
  await page.keyboard.press('d')
  await rows(page).first().click()
  await expect(compose.getByRole('combobox', { name: 'Cc', exact: true })).toHaveValue('copy@example.net')
  await expect(compose.getByRole('combobox', { name: 'Bcc', exact: true })).toHaveValue('blind@example.net')
  await expect(compose.getByRole('button', { name: 'Cc/Bcc' })).toHaveCount(0)
})

test('WM-CMP-006: the pane heading follows the subject', async ({ page }) => {
  await login(page)
  await page.keyboard.press('c')
  const heading = pane(page).getByRole('heading', { level: 2 })
  await expect(heading).toHaveText('New message')
  await pane(page).getByLabel('Subject').fill('Quarterly plan')
  await expect(heading).toHaveText('Quarterly plan')
  await pane(page).getByLabel('Subject').fill('')
  await expect(heading).toHaveText('New message')
})

test('WM-CMP-008: while a file uploads the list says Uploading 1…; then the row shows icon, name, size and Remove', async ({
  page,
}) => {
  await login(page)
  await page.keyboard.press('c')
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/jmap/upload/**', async (route) => {
    await gate
    return route.fallback()
  })
  const compose = pane(page)
  await compose
    .locator('input[type=file]')
    .setInputFiles({ name: 'slow.txt', mimeType: 'text/plain', buffer: Buffer.alloc(2048, 'a') })
  await expect(compose.getByText('Uploading 1…')).toBeVisible()
  await expect(compose.locator('.att-name')).toHaveCount(0)
  release()
  await expect(compose.locator('.att-name')).toHaveText('slow.txt')
  await expect(compose.getByText('Uploading 1…')).toHaveCount(0)
  const row = compose.locator('li.attachment')
  await expect(row.locator('svg').first()).toBeVisible()
  await expect(row).toContainText('2.0 KB')
  await expect(row.getByRole('button', { name: 'Remove slow.txt' })).toBeVisible()
})

test('WM-CMP-010: a file the server refuses gives the reason and no row', async ({ page, watch }) => {
  watch.allow(/status of 413/)
  await login(page)
  await page.keyboard.press('c')
  const compose = pane(page)
  await page.route('**/jmap/upload/**', (route) =>
    route.fulfill({ status: 413, contentType: 'text/plain', body: 'over the quota' }),
  )
  await compose
    .locator('input[type=file]')
    .setInputFiles({ name: 'huge.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(1024) })
  await expect(compose.getByRole('alert')).toContainText('Could not attach huge.bin: ')
  await expect(compose.getByRole('alert')).toContainText('over the quota')
  await expect(compose.locator('li.attachment')).toHaveCount(0)
})

test('WM-CMP-012: Plain and Rich swap the editor, keep the text, and the choice is remembered for the next message', async ({
  page,
}) => {
  await login(page)
  await page.keyboard.press('c')
  const compose = pane(page)
  await compose.getByLabel('Message').fill('first line\n> a quoted line\nlast line')
  await compose.getByRole('button', { name: 'Rich text' }).click()
  const editor = compose.getByRole('textbox', { name: 'Message' })
  await expect(editor).toContainText('first line')
  await expect(editor).toContainText('a quoted line')
  await expect(compose.getByRole('toolbar', { name: 'Formatting' })).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('webmail.compose'))).toBe('rich')
  await compose.getByRole('button', { name: 'Plain text' }).click()
  await expect(compose.getByLabel('Message')).toHaveValue(/first line[\s\S]*a quoted line[\s\S]*last line/)
  expect(await page.evaluate(() => localStorage.getItem('webmail.compose'))).toBe('plain')
  await compose.getByRole('button', { name: 'Rich text' }).click()
  await page.keyboard.press('Escape')
  await expect(pane(page)).toHaveCount(0)
  await page.keyboard.press('c')
  await expect(pane(page).getByRole('toolbar', { name: 'Formatting' })).toBeVisible()
  await expect(pane(page).getByRole('button', { name: 'Plain text' })).toBeVisible()
})

test('WM-CMP-013: each autosave replaces the last: one draft in Drafts, Saving… then Draft saved', async ({
  page,
  request,
}) => {
  await login(page)
  await page.keyboard.press('c')
  const compose = pane(page)
  await compose.getByLabel('Subject').fill('Autosaved')
  await expect(compose.locator('.save-state')).toHaveText('Draft saved', { timeout: 10_000 })
  for (const text of ['one', 'one two', 'one two three']) {
    await compose.getByLabel('Message').fill(text)
    await expect(compose.locator('.save-state')).toHaveText('Draft saved', { timeout: 10_000 })
  }
  const saved = await drafts(request)
  expect(saved).toHaveLength(1)
  expect(saved[0]?.text).toContain('one two three')
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-role=drafts] .count')).toHaveText('1')
})

test('WM-CMP-014: Escape keeps a draft with content and saves nothing for an empty one', async ({ page, request }) => {
  await login(page)
  await page.keyboard.press('c')
  await page.keyboard.press('Escape')
  await expect(pane(page)).toHaveCount(0)
  expect(await drafts(request)).toHaveLength(0)
  await page.keyboard.press('c')
  await pane(page).getByLabel('Message').fill('something')
  await pane(page).getByRole('button', { name: 'Close' }).click()
  await expect(pane(page)).toHaveCount(0)
  await expect.poll(async () => (await drafts(request)).length).toBe(1)
})

test('WM-CMP-017: a second compose closes the first and keeps it as a draft; a reply does the same', async ({
  page,
  request,
}) => {
  await login(page)
  await page.keyboard.press('c')
  await pane(page).getByLabel('Subject').fill('First one')
  await pane(page).getByLabel('Message').fill('first body')
  // focus leaves the fields, as it does when the person clicks the list
  await page
    .locator('.list, body')
    .first()
    .click({ position: { x: 5, y: 5 } })
  await page.getByRole('button', { name: 'Compose' }).click()
  await expect(pane(page)).toHaveCount(1)
  await expect(pane(page).getByLabel('Subject')).toHaveValue('')
  await expect.poll(async () => (await drafts(request)).map((d) => d.subject)).toEqual(['First one'])
  await pane(page).getByLabel('Subject').fill('Second one')
  await pane(page).getByLabel('Message').fill('second body')
  await page.keyboard.press('Escape')
  await rows(page).first().click()
  await page.keyboard.press('r')
  await expect(pane(page).getByLabel('Subject')).toHaveValue(/^Re: /)
  await expect(pane(page)).toHaveCount(1)
  await expect
    .poll(async () => (await drafts(request)).map((d) => d.subject).sort())
    .toEqual(['First one', 'Second one'])
  // while composing, the list keys type into the message
  await pane(page).getByLabel('Message').focus()
  await page.keyboard.type('jk')
  await expect(pane(page).getByLabel('Message')).toHaveValue(/jk/)
})

test('WM-CMP-019: Send says what is missing: no recipient, a bad address, uploads still running, no identity', async ({
  page,
  request,
}) => {
  await login(page)
  await page.keyboard.press('c')
  const compose = pane(page)
  const send = compose.getByRole('button', { name: 'Send', exact: true })
  await send.click()
  await expect(compose.getByRole('alert')).toHaveText('Add at least one recipient')
  await compose.getByRole('combobox', { name: 'To' }).fill('good@example.net, nope, also bad')
  await send.click()
  await expect(compose.getByRole('alert')).toHaveText(/^Not an email address: nope.*also bad/)
  await compose.getByRole('combobox', { name: 'To' }).fill('good@example.net')
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/jmap/upload/**', async (route) => {
    await gate
    return route.fallback()
  })
  await compose
    .locator('input[type=file]')
    .setInputFiles({ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') })
  await expect(compose.getByText('Uploading 1…')).toBeVisible()
  await send.click()
  await expect(compose.getByRole('alert')).toHaveText('Wait for the attachments to upload')
  release()
  await expect(compose.locator('.att-name')).toHaveText('a.txt')
  expect((await serverState(request)).outbox).toHaveLength(0)
})

test('WM-CMP-019: without an identity Send says so and nothing is sent', async ({ page, request }) => {
  await page.route('**/jmap/api', async (route) => {
    const response = await route.fetch()
    const body = (await response.json()) as { methodResponses?: [string, Record<string, unknown>, string][] }
    for (const r of body.methodResponses ?? []) if (r[0] === 'Identity/get') r[1].list = []
    return route.fulfill({ response, json: body })
  })
  await login(page)
  await page.keyboard.press('c')
  const compose = pane(page)
  await compose.getByRole('combobox', { name: 'To' }).fill('good@example.net')
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(compose.getByRole('alert')).toHaveText('No identity to send from')
  expect((await serverState(request)).outbox).toHaveLength(0)
})

test('WM-RCH-001: the formatting toolbar acts on the selection and shows what is on', async ({ page }) => {
  await login(page)
  await page.keyboard.press('c')
  const compose = pane(page)
  await compose.getByRole('button', { name: 'Rich text' }).click()
  const bar = compose.getByRole('toolbar', { name: 'Formatting' })
  expect(await bar.getByRole('button').evaluateAll((bs) => bs.map((b) => b.getAttribute('title')))).toEqual([
    'Bold (Ctrl+B)',
    'Italic (Ctrl+I)',
    'Underline (Ctrl+U)',
    'Bulleted list',
    'Numbered list',
    'Quote',
    'Link',
    'Clear formatting',
  ])
  const editor = compose.getByRole('textbox', { name: 'Message' })
  const select = async (): Promise<void> => {
    await editor.click()
    await page.keyboard.press('ControlOrMeta+A')
  }
  await editor.click()
  await page.keyboard.type('word')
  for (const [name, tag] of [
    ['Italic (Ctrl+I)', 'i, em'],
    ['Underline (Ctrl+U)', 'u'],
    ['Bold (Ctrl+B)', 'b, strong'],
  ] as const) {
    await select()
    await bar.getByRole('button', { name }).click()
    await expect(editor.locator(tag)).toHaveText('word')
    await expect(bar.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true')
  }
  await select()
  await bar.getByRole('button', { name: 'Clear formatting' }).click()
  await expect(editor.locator('b, strong, i, em, u')).toHaveCount(0)
  await expect(editor).toHaveText('word')
  await select()
  await bar.getByRole('button', { name: 'Bulleted list' }).click()
  await expect(editor.locator('ul > li')).toHaveText('word')
  await expect(bar.getByRole('button', { name: 'Bulleted list' })).toHaveAttribute('aria-pressed', 'true')
  await select()
  await bar.getByRole('button', { name: 'Bulleted list' }).click()
  await expect(editor.locator('ul')).toHaveCount(0)
  await select()
  await bar.getByRole('button', { name: 'Numbered list' }).click()
  await expect(editor.locator('ol > li')).toHaveText('word')
  await select()
  await bar.getByRole('button', { name: 'Numbered list' }).click()
  await select()
  await bar.getByRole('button', { name: 'Quote' }).click()
  await expect(editor.locator('blockquote')).toHaveText('word')
})

test('WM-RCH-001: the toolbar buttons work from the keyboard', async ({ page }) => {
  knownBug('BUG w2-read-03: the rich-text toolbar buttons only react to the mouse (onMouseDown), not to Enter or Space')
  await login(page)
  await page.keyboard.press('c')
  const compose = pane(page)
  await compose.getByRole('button', { name: 'Rich text' }).click()
  const editor = compose.getByRole('textbox', { name: 'Message' })
  await editor.click()
  await page.keyboard.type('word')
  await page.keyboard.press('ControlOrMeta+A')
  await compose.getByRole('button', { name: 'Bold (Ctrl+B)' }).focus()
  await page.keyboard.press('Enter')
  try {
    await expect(editor.locator('b, strong')).toHaveText('word', { timeout: 2000 })
  } finally {
    await evidence(page, 'w2-read-03')
  }
})

test('WM-RCH-002: Link asks for an address in the app dialog; only http(s) and mailto are accepted', async ({
  page,
}) => {
  await login(page)
  await page.keyboard.press('c')
  const compose = pane(page)
  await compose.getByRole('button', { name: 'Rich text' }).click()
  const editor = compose.getByRole('textbox', { name: 'Message' })
  const link = compose.getByRole('toolbar', { name: 'Formatting' }).getByRole('button', { name: 'Link' })
  const ask = async (text: string) => {
    await editor.click()
    await page.keyboard.press('ControlOrMeta+A')
    await link.click()
    const dialog = page.getByRole('dialog', { name: 'Link' })
    await dialog.getByRole('textbox', { name: 'Link address' }).fill(text)
    await dialog.getByRole('button', { name: 'Add link' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
  }
  await editor.click()
  await page.keyboard.type('docs')
  await ask('https://example.org/docs')
  await expect(editor.locator('a')).toHaveAttribute('href', 'https://example.org/docs')
  await expect(editor.locator('a')).toHaveText('docs')
  await ask('mailto:docs@example.org')
  await expect(editor.locator('a')).toHaveAttribute('href', 'mailto:docs@example.org')
  await ask('javascript:alert(1)')
  await ask('ftp://files.example.org/x')
  await expect(editor.locator('a')).toHaveCount(1)
  await expect(editor.locator('a')).toHaveAttribute('href', 'mailto:docs@example.org')
})

test('WM-RCH-003: a formatted message goes out as text/html and text/plain; script and handlers are stripped', async ({
  page,
  request,
  watch,
}) => {
  // the injected image is not there to load, and its handler is not there to run
  watch.allow(/status of 404|inline event handler/)
  await login(page)
  await page.keyboard.press('c')
  const compose = pane(page)
  await compose.getByRole('combobox', { name: 'To' }).fill('bob@example.net')
  await compose.getByLabel('Subject').fill('Sanitised')
  await compose.getByRole('button', { name: 'Rich text' }).click()
  const editor = compose.getByRole('textbox', { name: 'Message' })
  await editor.click()
  await page.keyboard.type('safe words')
  await editor.evaluate((el) => {
    el.insertAdjacentHTML(
      'beforeend',
      '<img src=x onerror="window.pwned=1"><script>window.pwned=2</script><b onclick="x()">bold</b>',
    )
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('Message sent', { timeout: 20_000 })
  const sent = (await serverState(request)).emails.find((e) => e.subject === 'Sanitised')
  expect(sent?.html).toContain('safe words')
  expect(sent?.html).toContain('bold')
  expect(sent?.html).not.toMatch(/<script|onerror|onclick/i)
  expect(sent?.text).toContain('safe words')
  expect(sent?.text).not.toMatch(/<[a-z]/)
})

test('WM-RCH-005: the editor is a labelled multi-line textbox in the tab order', async ({ page }) => {
  await login(page)
  await page.keyboard.press('c')
  const compose = pane(page)
  await compose.getByRole('button', { name: 'Rich text' }).click()
  const editor = compose.getByRole('textbox', { name: 'Message' })
  await expect(editor).toHaveAttribute('role', 'textbox')
  await expect(editor).toHaveAttribute('aria-multiline', 'true')
  await expect(editor).toHaveAttribute('aria-label', 'Message')
  await expect(editor).toHaveAttribute('contenteditable', 'true')
  await compose.getByLabel('Subject').focus()
  let reached = false
  for (let i = 0; i < 12 && !reached; i++) {
    await page.keyboard.press('Tab')
    reached = await editor.evaluate((el) => el === document.activeElement)
  }
  expect(reached).toBe(true)
})
