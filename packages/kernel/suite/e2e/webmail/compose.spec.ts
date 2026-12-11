import assert from 'node:assert/strict'
import { expect, test } from '@playwright/test'
import { login, reset, rows, serverState } from './support.ts'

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
  await expect(page.locator('.send-status')).toHaveText(/Sending in \d+s/)
  await page.getByRole('button', { name: 'Undo send' }).click()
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
