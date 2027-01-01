import net from 'node:net'
import { expect, type Page, test } from '@playwright/test'

const ALICE = { username: 'alice@suite.test', password: 'alice-dev-password' }

test.describe.configure({ mode: 'serial' })

async function login(page: Page): Promise<void> {
  await page.goto('/webmail/')
  await page.getByLabel('Email address').fill(ALICE.username)
  await page.getByLabel('Password').fill(ALICE.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.app[data-status=ready]')).toBeAttached()
}

/** One message to alice over SMTP, as a remote sender would send it. */
async function smtp(subject: string): Promise<void> {
  const socket = net.connect(Number(process.env.FILTERS_SMTP_PORT), '127.0.0.1')
  socket.setEncoding('utf8')
  let buf = ''
  const reply = () =>
    new Promise<string>((resolve) => {
      const check = () => {
        const m = /^(?:\d{3}-[^\n]*\n)*\d{3} [^\n]*\n/.exec(buf)
        if (!m) return
        buf = buf.slice(m[0].length)
        socket.off('data', on)
        resolve(m[0])
      }
      const on = (d: string) => {
        buf += d
        check()
      }
      socket.on('data', on)
      check()
    })
  const send = async (line: string) => {
    socket.write(`${line}\r\n`)
    return reply()
  }
  await reply()
  await send('EHLO sender.example')
  await send('MAIL FROM:<carol@example.org>')
  expect(await send('RCPT TO:<alice@suite.test>')).toMatch(/^250 /)
  await send('DATA')
  expect(
    await send(
      `From: Carol <carol@example.org>\r\nTo: alice@suite.test\r\nSubject: ${subject}\r\nX-Haraka-Karma: trusted\r\n\r\nPlease pay.\r\n.`,
    ),
  ).toMatch(/^250 /)
  await send('QUIT')
  socket.destroy()
}

test('a rule made in the filter editor files the next message', async ({ page }) => {
  await login(page)
  await page.goto('/webmail/#/settings/filters')
  const rules = page.getByRole('form', { name: 'Filter rules' })
  await expect(rules.getByText('No rules yet.')).toBeVisible()
  await rules.getByRole('button', { name: 'Add rule' }).click()
  const rule = rules.getByRole('group', { name: 'Rule 1' })
  await rule.getByLabel('Rule name', { exact: true }).fill('Invoices')
  await rule.getByLabel('Condition', { exact: true }).selectOption('subject')
  await rule.getByLabel('Value', { exact: true }).fill('invoice')
  await rule.getByRole('button', { name: 'Add condition' }).click()
  await rule.getByLabel('Condition', { exact: true }).nth(1).selectOption('custom')
  const header = rule.getByLabel('Header name', { exact: true })
  await header.fill('X:invalid')
  expect(await header.evaluate((input: HTMLInputElement) => input.validity.valid)).toBe(false)
  await header.fill('X-Haraka-Karma')
  await rule.getByLabel('Value', { exact: true }).nth(1).fill('trusted')
  await rule.getByLabel('Folder', { exact: true }).selectOption('Archive')
  await rule.getByRole('button', { name: 'Add action' }).click()
  await rule.getByLabel('Action', { exact: true }).nth(1).selectOption('read')
  await rules.getByRole('button', { name: 'Save and turn on' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Saving: done' })).toBeVisible()
  await expect(page.getByRole('table', { name: 'Filter scripts' })).toContainText('webmail-filters')
  await expect(page.getByRole('table', { name: 'Filter scripts' })).toContainText('Active')
  await page.reload()
  await expect(page.getByLabel('Header name', { exact: true })).toHaveValue('X-Haraka-Karma')
  await expect(page.getByLabel('Value', { exact: true }).nth(1)).toHaveValue('trusted')

  await smtp('Invoice 42 for November')
  await page.goto('/webmail/#/')
  await page.locator('[data-role=archive] .folder-link').click()
  await expect(page.locator('.row:not(.placeholder)').filter({ hasText: 'Invoice 42 for November' })).toHaveCount(1, {
    timeout: 20_000,
  })
})

test('every condition and action the builder offers becomes Sieve', async ({ page }) => {
  await login(page)
  await page.goto('/webmail/#/settings/filters')
  const rules = page.getByRole('form', { name: 'Filter rules' })
  await rules.getByRole('button', { name: 'Add rule' }).click()
  const rule = rules.getByRole('group', { name: 'Rule 2' })
  await rule.getByLabel('Match', { exact: true }).selectOption('any')
  await rule.getByLabel('Condition', { exact: true }).selectOption('size')
  await rule.getByLabel('Size in KB', { exact: true }).fill('100')
  await rule.getByRole('button', { name: 'Add condition' }).click()
  await rule.getByLabel('Condition', { exact: true }).nth(1).selectOption('attachment')
  await rule.getByRole('button', { name: 'Add condition' }).click()
  await rule.getByLabel('Condition', { exact: true }).nth(2).selectOption('to')
  await rule.getByLabel('Comparison', { exact: true }).nth(1).selectOption('is')
  await rule.getByLabel('Value', { exact: true }).fill('list@example.org')
  await rule.getByLabel('Action', { exact: true }).selectOption('flag')
  await rule.getByRole('button', { name: 'Add action' }).click()
  await rule.getByLabel('Action', { exact: true }).nth(1).selectOption('redirect')
  await rule.getByLabel('Forward address', { exact: true }).fill('backup@example.net')
  await rule.getByRole('button', { name: 'Add action' }).click()
  await rule.getByLabel('Action', { exact: true }).nth(2).selectOption('discard')
  await rule.getByLabel('Stop here when this rule matches', { exact: true }).uncheck()
  await rule.getByRole('button', { name: 'Move up' }).click()
  await rules.getByRole('button', { name: 'Save and turn on' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Saving: done' })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('group', { name: 'Rule 2' }).getByLabel('Rule name')).toHaveValue('Invoices')
  await page.getByRole('button', { name: 'Edit as Sieve' }).click()
  const source = page.getByRole('form', { name: 'Sieve script' }).getByLabel('Sieve source')
  await expect(source).toHaveValue(
    /if anyof \(size :over 100K, body :raw :contains "Content-Disposition: attachment", address :is \["to", "cc"\] "list@example\.org"\) \{\n {2}addflag "\\\\Flagged";\n {2}redirect :copy "backup@example\.net";\n {2}discard;\n\}/,
  )
})

test('a rule that applies a label labels the next message, and the delete dialog names the rule', async ({ page }) => {
  await login(page)
  await page.goto('/webmail/#/settings/labels')
  const labelForm = page.getByRole('form', { name: 'Add label' })
  await labelForm.getByLabel('Name').fill('Reçus')
  await labelForm.getByRole('radio', { name: 'Teal' }).check()
  await labelForm.getByRole('button', { name: 'Add label' }).click()
  await expect(page.getByText('$label.recus')).toBeVisible()

  await page.goto('/webmail/#/settings/filters')
  const rules = page.getByRole('form', { name: 'Filter rules' })
  await rules.getByRole('button', { name: 'Add rule' }).click()
  const rule = rules.getByRole('group', { name: 'Rule 3' })
  await rule.getByLabel('Rule name', { exact: true }).fill('Receipts')
  await rule.getByLabel('Condition', { exact: true }).selectOption('subject')
  await rule.getByLabel('Value', { exact: true }).fill('receipt')
  await rule.getByLabel('Action', { exact: true }).selectOption('label')
  await rule.getByLabel('Label', { exact: true }).selectOption('recus')
  await rules.getByRole('button', { name: 'Save and turn on' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Saving: done' })).toBeVisible()

  await smtp('Your receipt 7')
  await page.goto('/webmail/#/')
  const row = page.locator('.row:not(.placeholder)').filter({ hasText: 'Your receipt 7' })
  await expect(row).toHaveCount(1, { timeout: 20_000 })
  await expect(row.locator('.label-chip')).toHaveText('Reçus')
  await page.getByRole('navigation', { name: 'Folders' }).getByRole('button', { name: 'Reçus' }).click()
  await expect(page.locator('.row:not(.placeholder)')).toHaveCount(1)

  await page.goto('/webmail/#/settings/labels')
  await page.getByRole('button', { name: 'Delete Reçus' }).click()
  const dialog = page.getByRole('dialog', { name: 'Delete the label Reçus?' })
  await expect(dialog).toContainText('The label comes off 1 message.')
  await expect(dialog).toContainText('These filter rules add the label: Receipts.')
  await dialog.getByRole('button', { name: 'Delete label' }).click()
  await expect(page.locator('.label-row', { hasText: 'Reçus' })).toHaveCount(0)
  await page.goto('/webmail/#/')
  await expect(row.locator('.label-chip')).toHaveCount(0)
  await page.goto('/webmail/#/settings/filters')
  await expect(page.getByLabel('Label', { exact: true })).toHaveValue('recus')
  await expect(page.getByLabel('Label', { exact: true }).locator('option:checked')).toHaveText('Deleted label (recus)')
})

test('the saved rules open again in the editor; edits to the Sieve open the raw editor', async ({ page }) => {
  await login(page)
  await page.goto('/webmail/#/settings/filters')
  const rule = page.getByRole('group', { name: 'Rule 2' })
  await expect(rule.getByLabel('Rule name', { exact: true })).toHaveValue('Invoices')
  await expect(rule.getByLabel('Value', { exact: true }).first()).toHaveValue('invoice')
  await page.getByRole('button', { name: 'Edit as Sieve' }).click()
  const raw = page.getByRole('form', { name: 'Sieve script' })
  await expect(raw.getByLabel('Sieve source')).toHaveValue(/fileinto :create :flags "\\\\Seen" "Archive";/)
  await raw
    .getByLabel('Sieve source')
    .fill('require "fileinto";\nif header :contains "subject" "invoice" { fileinto "Archive"\n')
  await raw.getByRole('button', { name: 'Check' }).click()
  await expect(raw).toContainText('line')
  await raw
    .getByLabel('Sieve source')
    .fill('require "fileinto";\nif header :contains "subject" "receipt" { fileinto "Archive"; }\n')
  await raw.getByRole('button', { name: 'Save and turn on' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Saving: done' })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('form', { name: 'Sieve script' })).toBeVisible()
  await expect(page.getByLabel('Sieve source')).toHaveValue(/"receipt"/)
  await page.locator('.filters').getByRole('button', { name: 'Vacation response' }).click()
  await expect(page).toHaveURL(/#\/settings\/vacation$/)
})

test('a script that files into the Snoozed folder is refused, with the reason', async ({ page }) => {
  await login(page)
  await smtp('Snooze before filing')
  const row = page.locator('.row:not(.placeholder)').filter({ hasText: 'Snooze before filing' })
  await expect(row).toHaveCount(1, { timeout: 20_000 })
  await row.hover()
  await row.getByRole('button', { name: 'Snooze' }).click()
  await page.getByRole('dialog', { name: 'Snooze until' }).getByRole('menuitem').first().click()
  await expect(
    page.getByRole('navigation', { name: 'Folders' }).getByRole('button', { name: /^Snoozed/ }),
  ).toBeVisible()
  await page.goto('/webmail/#/settings/filters')
  // the script saved by the test before is hand-written, so the raw editor opens
  const raw = page.getByRole('form', { name: 'Sieve script' })
  await raw.getByLabel('Sieve source').fill('require "fileinto";\nfileinto "Snoozed";\n')
  await raw.getByRole('button', { name: 'Check' }).click()
  await expect(raw).toContainText('files mail into the Snoozed mailbox, which only snoozing fills')
  await raw.getByRole('button', { name: 'Save and turn on' }).click()
  await expect(page.locator('.filters').getByRole('status')).toContainText('files mail into the Snoozed mailbox')
})
