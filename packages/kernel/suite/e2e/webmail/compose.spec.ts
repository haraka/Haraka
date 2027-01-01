import assert from 'node:assert/strict'
import { expect, type Locator, type Page, test } from '@playwright/test'
import { assertWcagContrast, login, reset, rows, serverState } from './support.ts'

test.beforeEach(async ({ request }) => reset(request))

test('compose, send, undo send, send again; it arrives in Sent and at the recipient', async ({ page, request }) => {
  await login(page)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await expect(compose).toBeVisible()
  await compose.locator('input[name=to]').fill('Bob <bob@example.net>')
  await compose.locator('input[name=subject]').fill('Lunch plans')
  await compose.getByLabel('Message').fill('Shall we meet at noon?')
  await page.keyboard.press('Control+Enter')
  await expect(compose).toHaveCount(0)
  await expect(pendingSend(page)).toContainText(/Sending in \d+s/)
  await pendingSend(page).getByRole('button', { name: 'Undo' }).click()
  await expect(compose.locator('input[name=subject]')).toHaveValue('Lunch plans')
  expect((await serverState(request)).outbox).toHaveLength(0)
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByRole('status')).toHaveText(/Message sent/, { timeout: 15_000 })
  const state = await serverState(request)
  expect(state.outbox.map((o) => [o.subject, o.rcpt])).toEqual([['Lunch plans', ['bob@example.net']]])
  expect(state.emails.find((e) => e.subject === 'Lunch plans')?.mailboxes).toEqual(['Sent'])
  await page.keyboard.press('g')
  await page.keyboard.press('s')
  await expect(rows(page).first().locator('.subject')).toHaveText('Lunch plans')
})

const pendingSend = (page: Page) => page.locator('.pending-send')

async function compose(page: Page, subject: string, body = 'Hello.'): Promise<Locator> {
  await page.keyboard.press('c')
  const pane = page.getByRole('region', { name: 'Compose' })
  await pane.locator('input[name=to]').fill('Bob <bob@example.net>')
  await pane.locator('input[name=subject]').fill(subject)
  await pane.getByLabel('Message').fill(body)
  return pane
}

async function send(page: Page, subject: string): Promise<void> {
  const pane = await compose(page, subject)
  await pane.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(pane).toHaveCount(0)
}

test('send closes the compose pane at once: the list works while the toast counts down, then it reads sent', async ({
  page,
  request,
}) => {
  await login(page)
  await send(page, 'Budget')
  const toast = pendingSend(page)
  await expect(toast).toContainText('To Bob · Budget')
  await expect(toast).toHaveAttribute('role', 'status')
  await expect(toast).toHaveAttribute('aria-live', 'polite')
  // the live region says it once; the ticking countdown is outside it
  await expect(toast.locator('.vh')).toHaveText('Sending message, undo available')
  await expect(toast.locator('.pending-state')).toHaveAttribute('aria-hidden', 'true')
  const count = toast.locator('.pending-state')
  await expect(count).toHaveText(/Sending in \d+s/)
  const first = (await count.textContent()) as string
  await expect(count).not.toHaveText(first)
  // not blocking: a click on the list goes through at once, with no dialog or focus trap
  await rows(page).first().click()
  await expect(page.locator('.thread-subject')).toBeVisible()
  await expect(page.locator('dialog[open]')).toHaveCount(0)
  await expect(toast).toContainText('Message sent', { timeout: 15_000 })
  expect((await serverState(request)).outbox.map((o) => o.subject)).toEqual(['Budget'])
  await expect(toast).toHaveCount(0, { timeout: 8000 })
})

test('undo reopens the compose pane with the draft as it was: fields, attachment, cursor and scroll', async ({
  page,
}) => {
  await login(page)
  const body = Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n')
  const pane = await compose(page, 'Exactly this', body)
  await pane.getByRole('button', { name: 'Cc/Bcc' }).click()
  await pane.getByRole('combobox', { name: 'Cc', exact: true }).fill('ann@example.net')
  await pane.getByRole('combobox', { name: 'Bcc', exact: true }).fill('dee@example.net')
  await pane
    .locator('input[type=file]')
    .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello notes') })
  await expect(pane.locator('.att-name')).toHaveText('notes.txt')
  const message = pane.getByLabel('Message')
  await message.evaluate((el: HTMLTextAreaElement) => {
    el.focus()
    el.setSelectionRange(100, 112)
    el.scrollTop = 300
  })
  const before = await message.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd, el.scrollTop])
  expect(before[2]).toBeGreaterThan(0)
  await pane.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(pane).toHaveCount(0)
  await pendingSend(page).getByRole('button', { name: 'Undo' }).click()
  await expect(pane.locator('input[name=subject]')).toHaveValue('Exactly this')
  await expect(pane.getByRole('combobox', { name: 'To' })).toHaveValue('Bob <bob@example.net>')
  await expect(pane.getByRole('combobox', { name: 'Cc', exact: true })).toHaveValue('ann@example.net')
  await expect(pane.getByRole('combobox', { name: 'Bcc', exact: true })).toHaveValue('dee@example.net')
  await expect(pane.locator('.att-name')).toHaveText('notes.txt')
  await expect(message).toHaveValue(body)
  await expect(message).toBeFocused()
  expect(
    await message.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd, el.scrollTop]),
  ).toEqual(before)
})

test('undo of a rich text draft reopens it with the formatting and the selection', async ({ page }) => {
  await login(page)
  const pane = await compose(page, 'Rich again', '')
  await pane.getByRole('button', { name: 'Rich text' }).click()
  const editor = pane.getByRole('textbox', { name: 'Message' })
  await editor.click()
  await page.keyboard.type('plain ')
  await pane.getByRole('button', { name: 'Bold (Ctrl+B)' }).click()
  await page.keyboard.type('strong words')
  for (let i = 0; i < 5; i++) await page.keyboard.press('Shift+ArrowLeft')
  await pane.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(pane).toHaveCount(0)
  await pendingSend(page).getByRole('button', { name: 'Undo' }).click()
  await expect(editor.locator('b')).toHaveText('strong words')
  await expect(editor).toBeFocused()
  expect(await page.evaluate(() => getSelection()?.toString())).toBe('words')
})

test('several sends at once: each has a toast, newest at the bottom, and a new message does not cancel the earlier ones', async ({
  page,
  request,
}) => {
  await login(page)
  await send(page, 'First')
  const pane = await compose(page, 'Second')
  await expect(pendingSend(page)).toHaveCount(1)
  // nothing of the pane is under the toast
  const [toast, paneBox] = await Promise.all([pendingSend(page).boundingBox(), pane.boundingBox()])
  assert(toast && paneBox)
  expect(paneBox.y + paneBox.height).toBeLessThanOrEqual(toast.y)
  await pane.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(pane).toHaveCount(0)
  await expect(pendingSend(page)).toHaveCount(2)
  await expect(pendingSend(page).nth(0)).toContainText('First')
  await expect(pendingSend(page).nth(1)).toContainText('Second')
  const [a, b] = await Promise.all([pendingSend(page).nth(0).boundingBox(), pendingSend(page).nth(1).boundingBox()])
  assert(a && b)
  expect(b.y).toBeGreaterThan(a.y)
  await expect(pendingSend(page).getByText('Message sent')).toHaveCount(2, { timeout: 20_000 })
  expect((await serverState(request)).outbox.map((o) => o.subject).sort()).toEqual(['First', 'Second'])
})

test('a fourth send folds the oldest into "+1 sending"; all four still go out', async ({ page, request }) => {
  await login(page)
  for (const subject of ['One', 'Two', 'Three', 'Four']) await send(page, subject)
  await expect(pendingSend(page)).toHaveCount(3)
  await expect(pendingSend(page).nth(0)).toContainText('Two')
  await expect(pendingSend(page).nth(2)).toContainText('Four')
  await expect(page.locator('.pending-more')).toHaveText('+1 sending')
  await expect.poll(async () => (await serverState(request)).outbox.length, { timeout: 25_000 }).toBe(4)
})

test('a send the server refuses says why and offers the draft back', async ({ page, request }) => {
  await login(page)
  await page.route('**/jmap**', async (route) => {
    if (route.request().postData()?.includes('EmailSubmission/set')) return route.fulfill({ status: 500, body: 'boom' })
    return route.fallback()
  })
  await send(page, 'Refused')
  const toast = pendingSend(page)
  await expect(toast).toContainText("Couldn't send:", { timeout: 20_000 })
  await expect(toast).toHaveAttribute('role', 'alert')
  await page.waitForTimeout(3500)
  await expect(toast).toBeVisible()
  await toast.getByRole('button', { name: 'Open draft' }).click()
  const pane = page.getByRole('region', { name: 'Compose' })
  await expect(pane.locator('input[name=subject]')).toHaveValue('Refused')
  await expect(pane.getByRole('alert')).toBeVisible()
  await expect(toast).toHaveCount(0)
  expect((await serverState(request)).outbox).toHaveLength(0)
  await page.unroute('**/jmap**')
  await pane.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('Message sent', { timeout: 20_000 })
})

test('keyboard: Undo is reached with Tab and pressed with Enter; z undoes the newest send', async ({ page }) => {
  await login(page)
  await send(page, 'By keys')
  const undo = pendingSend(page).getByRole('button', { name: 'Undo' })
  let reached = false
  for (let i = 0; i < 120 && !reached; i++) {
    await page.keyboard.press('Tab')
    reached = await undo.evaluate((el) => el === document.activeElement)
  }
  expect(reached).toBe(true)
  await expect(undo).toHaveCSS('outline-style', 'solid')
  await page.keyboard.press('Enter')
  const pane = page.getByRole('region', { name: 'Compose' })
  await expect(pane.locator('input[name=subject]')).toHaveValue('By keys')
  await page.keyboard.press('Escape')
  await expect(pane).toHaveCount(0)

  await send(page, 'Older')
  await send(page, 'Newer')
  await expect(pendingSend(page)).toHaveCount(2)
  await expect(pendingSend(page).getByText(/Sending in/)).toHaveCount(2)
  await page.keyboard.press('z')
  await expect(pane.locator('input[name=subject]')).toHaveValue('Newer')
  await expect(pendingSend(page)).toHaveCount(1)
  await expect(pendingSend(page)).toContainText('Older')
})

test('reduced motion: the toast does not animate in', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await login(page)
  await send(page, 'Calm')
  await expect(pendingSend(page)).toHaveCSS('animation-name', 'none')
})

test('the toast is readable in the light and the dark theme', async ({ page }) => {
  await login(page)
  await send(page, 'Contrast')
  await expect(pendingSend(page)).toBeVisible()
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await assertWcagContrast(page, `pending send, ${scheme}`)
  }
})

test('keys typed before the new message is painted are kept', async ({ page }) => {
  await login(page)
  await page.evaluate(() => {
    const typed = new Promise<string>((resolve) => {
      new MutationObserver((_, observer) => {
        const to = document.querySelector<HTMLInputElement>('input[name=to]')
        if (to === null) return
        observer.disconnect()
        to.focus()
        document.execCommand('insertText', false, 'c')
        setTimeout(() => {
          document.execCommand('insertText', false, 'a')
          setTimeout(() => resolve(to.value), 500)
        }, 0)
      }).observe(document.body, { childList: true, subtree: true })
    })
    Object.assign(window, { typed })
  })
  await page.keyboard.press('c')
  expect(await page.evaluate(() => (window as unknown as { typed: Promise<string> }).typed)).toBe('ca')
})

test('address suggestions from known correspondents', async ({ page }) => {
  await login(page)
  await page.keyboard.press('c')
  const to = page.getByRole('combobox', { name: 'To' })
  await to.pressSequentially('car')
  await expect(page.locator('#to-suggestions').getByRole('option', { name: /Carol Danvers/ })).toBeVisible()
  await to.press('Enter')
  await expect(to).toHaveValue('Carol Danvers <carol@example.org>, ')
  await to.pressSequentially('zo')
  await expect(page.locator('#to-suggestions').getByRole('option', { name: /Zoe Card/ })).toBeVisible()
  await to.press('Enter')
  await expect(to).toHaveValue('Carol Danvers <carol@example.org>, Zoe Card <zoe@cards.example>, ')
  await to.pressSequentially('nore')
  await expect(page.locator('#to-suggestions')).toBeVisible()
  // Escape closes the suggestions, not the compose window.
  await to.press('Escape')
  await expect(page.locator('#to-suggestions')).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Compose' })).toBeVisible()
})

test('rich text: formatting goes out as text/html beside the text form; the choice is remembered', async ({
  page,
  request,
}) => {
  await login(page)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.locator('input[name=to]').fill('bob@example.net')
  await compose.locator('input[name=subject]').fill('Formatted')
  await compose.getByRole('button', { name: 'Rich text' }).click()
  const editor = compose.getByRole('textbox', { name: 'Message' })
  await editor.click()
  await page.keyboard.type('plain ')
  await compose.getByRole('button', { name: 'Bold (Ctrl+B)' }).click()
  await page.keyboard.type('strong')
  await expect(editor.locator('b')).toHaveText('strong')
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('Message sent', { timeout: 20_000 })
  const sent = (await serverState(request)).emails.find((e) => e.subject === 'Formatted')
  expect(sent?.html).toMatch(/plain(\s|&nbsp;)*<b>strong<\/b>/)
  expect(sent?.text).toMatch(/plain\s+strong/)
  await page.keyboard.press('c')
  const next = page.getByRole('region', { name: 'Compose' })
  await expect(next.getByRole('button', { name: 'Plain text' })).toBeVisible()
  await next.getByRole('button', { name: 'Plain text' }).click()
  await expect(next.getByLabel('Message')).toHaveValue('')
})

test('invalid recipients are refused with a reason', async ({ page }) => {
  await login(page)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose.locator('input[name=to]').fill('not-an-address')
  await compose.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(compose.getByRole('alert')).toHaveText('Not an email address: not-an-address')
})

test('a new message holds the focus before it is painted: typing into Subject at once stays there', async ({
  page,
}) => {
  await login(page)
  await page.evaluate(() => {
    const typed = new Promise<{ to: string; subject: string }>((resolve) => {
      new MutationObserver((_, observer) => {
        const to = document.querySelector<HTMLInputElement>('input[name=to]')
        const subject = document.querySelector<HTMLInputElement>('input[name=subject]')
        if (to === null || subject === null) return
        observer.disconnect()
        subject.focus()
        setTimeout(() => {
          document.execCommand('insertText', false, 'Older')
          resolve({ to: to.value, subject: subject.value })
        }, 500)
      }).observe(document.body, { childList: true, subtree: true })
    })
    Object.assign(window, { typed })
  })
  await page.keyboard.press('c')
  expect(await page.evaluate(() => (window as unknown as { typed: Promise<object> }).typed)).toEqual({
    to: '',
    subject: 'Older',
  })
})

test('reply quotes and threads; the draft autosaves; Escape closes and keeps it', async ({ page, request }) => {
  await login(page)
  await rows(page).first().click()
  const subject = (await page.locator('.thread-subject').textContent()) as string
  await page.keyboard.press('r')
  const compose = page.getByRole('region', { name: 'Compose' })
  await expect(compose.locator('input[name=subject]')).toHaveValue(/^Re: /)
  await expect(compose.getByLabel('Message')).toHaveValue(/wrote:\n> /)
  await compose.getByLabel('Message').press('Home')
  await compose.getByLabel('Message').pressSequentially('Thanks!')
  await expect(compose.locator('.save-state')).toHaveText('Draft saved', { timeout: 10_000 })
  const drafts = (await serverState(request)).emails.filter((e) => e.mailboxes.includes('Drafts'))
  expect(drafts).toHaveLength(1)
  expect(drafts[0]?.subject).toBe(subject.startsWith('Re:') ? subject : `Re: ${subject}`)
  await page.keyboard.press('Escape')
  await expect(compose).toHaveCount(0)
  await expect(page.locator('[data-role=drafts] .count')).toHaveText('1')
  // A draft opens straight into compose, with what was typed.
  await page.keyboard.press('g')
  await page.keyboard.press('d')
  await rows(page).first().click()
  await expect(compose.getByLabel('Message')).toHaveValue(/^Thanks!/)
  await page.keyboard.press('Escape')
  await expect(compose).toHaveCount(0)
  await page.keyboard.press('g')
  await page.keyboard.press('i')
  // Forward carries the original's attachments.
  await page.getByLabel('Search mail').fill('has:attachment')
  await expect(page).toHaveURL(/has%3Aattachment/)
  for (const icons of await rows(page).locator('.row-icons').all()) await expect(icons.locator('svg')).toBeVisible()
  await rows(page).first().click()
  await expect(page.locator('.thread-subject')).toBeVisible()
  await page.keyboard.press('f')
  await expect(compose.locator('input[name=subject]')).toHaveValue(/^Fwd: /)
  await expect(compose.locator('.att-name')).toHaveText(/report-\d+\.txt/)
})

test('attachments by file picker and by drag and drop; discard deletes the draft', async ({ page, request }) => {
  await login(page)
  await page.keyboard.press('c')
  const compose = page.getByRole('region', { name: 'Compose' })
  await compose
    .locator('input[type=file]')
    .setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello notes') })
  await expect(compose.locator('.att-name')).toHaveText('notes.txt')
  const dt = await page.evaluateHandle(() => {
    const d = new DataTransfer()
    d.items.add(new File(['png-bytes'], 'photo.png', { type: 'image/png' }))
    return d
  })
  await compose.dispatchEvent('dragover', { dataTransfer: dt })
  await compose.dispatchEvent('drop', { dataTransfer: dt })
  await expect(compose.locator('.att-name')).toHaveText(['notes.txt', 'photo.png'])
  await compose.getByRole('button', { name: 'Remove notes.txt' }).click()
  await expect(compose.locator('.att-name')).toHaveText(['photo.png'])
  await compose.locator('input[name=subject]').fill('With a photo')
  await expect(compose.locator('.save-state')).toHaveText('Draft saved', { timeout: 10_000 })
  const saved = (await serverState(request)).emails.find((e) => e.subject === 'With a photo')
  expect(saved?.attachments).toEqual(['photo.png'])
  await compose.getByRole('button', { name: 'Discard' }).click()
  await expect(compose).toHaveCount(0)
  expect((await serverState(request)).emails.some((e) => e.subject === 'With a photo')).toBe(false)
})

for (const width of [1280, 390]) {
  test(`compose recipient row at ${width}px: the To field fills the row, Cc/Bcc sits at the far right, suggestions fit on one line`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 })
    await login(page)
    await page.keyboard.press('c')
    const compose = page.getByRole('region', { name: 'Compose' })
    const row = compose.locator('.field').first()
    const to = compose.getByRole('combobox', { name: 'To' })
    const ccBcc = compose.getByRole('button', { name: 'Cc/Bcc' })
    const [rowBox, toBox, ccBccBox] = await Promise.all([row.boundingBox(), to.boundingBox(), ccBcc.boundingBox()])
    assert(rowBox && toBox && ccBccBox)
    // the input takes the width between the label and the link; the link ends the row
    expect(toBox.width).toBeGreaterThan(180)
    expect(Math.abs(toBox.x + toBox.width + 8 - ccBccBox.x)).toBeLessThan(1.5)
    expect(Math.abs(ccBccBox.x + ccBccBox.width - (rowBox.x + rowBox.width))).toBeLessThan(1.5)

    const popup = page.locator('#to-suggestions')
    const checkOptions = async (typed: string, name: RegExp): Promise<void> => {
      await to.fill('')
      await to.pressSequentially(typed)
      const option = popup.getByRole('option', { name })
      const [popupBox, paneBox, ...optionBoxes] = await Promise.all([
        popup.boundingBox(),
        compose.boundingBox(),
        ...['strong', '.muted'].map((sel) => option.locator(sel).boundingBox()),
      ])
      const [nameBox, emailBox] = optionBoxes
      assert(popupBox && paneBox && nameBox && emailBox)
      // sized to its content, within the compose pane
      expect(popupBox.x).toBeGreaterThanOrEqual(paneBox.x)
      expect(popupBox.x + popupBox.width).toBeLessThanOrEqual(paneBox.x + paneBox.width + 0.5)
      if (typed === 'car' && width === 1280) expect(popupBox.width).toBeLessThan(rowBox.width / 2)
      // name and address on one row, both inside the popup
      const mid = (b: { y: number; height: number }) => b.y + b.height / 2
      expect(Math.abs(mid(nameBox) - mid(emailBox))).toBeLessThan(2)
      expect(emailBox.x).toBeGreaterThanOrEqual(nameBox.x + nameBox.width)
      expect(emailBox.x + emailBox.width).toBeLessThanOrEqual(popupBox.x + popupBox.width)
      // the address is dimmed beside the name
      expect(await option.locator('.muted').evaluate((el) => getComputedStyle(el).color)).not.toBe(
        await option.locator('strong').evaluate((el) => getComputedStyle(el).color),
      )
      await testInfo.attach(`compose-recipients-${typed}-${width}`, {
        body: await page.screenshot(),
        contentType: 'image/png',
      })
    }
    await checkOptions('car', /Carol Danvers/)
    await checkOptions('max', /Maximilian/)

    // with Cc and Bcc shown, every address field fills its row
    await ccBcc.click()
    for (const name of ['To', 'Cc', 'Bcc']) {
      const field = compose.getByRole('combobox', { name, exact: true })
      const [box, fieldRow] = await Promise.all([
        field.boundingBox(),
        field.locator('xpath=ancestor::div[contains(@class,"field")][1]').boundingBox(),
      ])
      assert(box && fieldRow)
      expect(Math.abs(box.x + box.width - (fieldRow.x + fieldRow.width))).toBeLessThan(1.5)
    }
  })
}
