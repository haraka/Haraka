import { expect, type Page } from '@playwright/test'
import { enqueue, messagesOf, newAccount, openView, serverTest, submit, toClass, unique } from './support/ops.ts'

const { test, suite } = serverTest({})

const table = (page: Page) => page.getByRole('table', { name: 'Queue items' })
const filterForm = (page: Page) => page.getByRole('search', { name: 'Queue filter' })

async function filterBy(
  page: Page,
  f: { from?: string; state?: string; cls?: string; rcpt?: string; domain?: string; older?: string },
) {
  const form = filterForm(page)
  await form.getByLabel('Sender').fill(f.from ?? '')
  await form.getByLabel('State').selectOption(f.state ?? '')
  await form.getByLabel('Class').selectOption(f.cls ?? '')
  await form.getByLabel('Recipient', { exact: true }).fill(f.rcpt ?? '')
  await form.getByLabel('Recipient domain').fill(f.domain ?? '')
  await form.getByLabel('Older than (minutes)').fill(f.older ?? '')
  await form.getByRole('button', { name: 'Filter' }).click()
}

/** Reads the queue again until `rows` items match the sender (outbound tries each once and defers it). */
async function expectRows(page: Page, from: string, state: string, rows: number): Promise<void> {
  await expect(async () => {
    await filterBy(page, { from, state })
    await expect(table(page).locator('tbody tr')).toHaveCount(rows, { timeout: 1000 })
  }).toPass({ timeout: 20_000 })
}

test('AD-Q-001: the queue table shows from, to, destination, state, attempts, next attempt, last error and Delete', async ({
  page,
}) => {
  const sender = await newAccount(suite().url, 'q1')
  const domain = `${unique('q1')}.defer.test`
  await submit(suite(), sender, [`one@${domain}`, `two@${domain}`])
  await openView(page, suite(), 'queue')
  await expectRows(page, sender.name, 'deferred', 1)
  await expect(table(page).getByRole('columnheader')).toHaveText([
    'From',
    'To',
    'Destination',
    'State',
    'Attempts',
    'Next attempt',
    'Last error',
    'Actions',
  ])
  const row = table(page).locator('tbody tr')
  await expect(row.getByRole('link', { name: sender.name })).toBeVisible()
  await expect(row.locator('td').nth(0)).toContainText(`one@${domain}, two@${domain}`)
  await expect(row.locator('td').nth(1)).toHaveText(`remote → ${domain}`)
  await expect(row.locator('td').nth(2)).toHaveText('deferred')
  await expect(row.locator('td').nth(3)).toHaveText('1')
  await expect(row.locator('td').nth(4)).toHaveText(/^in \d+ min/)
  await expect(row.locator('td').nth(5)).toContainText('451 4.4.3')
  await expect(row.getByRole('button', { name: 'Delete' })).toBeVisible()

  await filterBy(page, { from: `nobody-${unique('x')}@admin.test` })
  await expect(page.getByText('The queue has no matching items.')).toBeVisible()
})

test('AD-Q-002: every filter field narrows the list on the server', async ({ page }) => {
  const from = `${unique('q2')}@filter.example`
  const d = (n: string) => `${unique(n)}.defer.test`
  const [remote, dsn, report, held, old] = [d('r'), d('d'), d('p'), d('h'), d('o')]
  await enqueue(suite().url, { from, rcpts: [`a@${remote}`] })
  await enqueue(suite().url, { from, rcpts: [toClass(`a@${dsn}`, 'dsn')] })
  await enqueue(suite().url, { from, rcpts: [toClass(`a@${report}`, 'report')] })
  await enqueue(suite().url, { from, rcpts: [`a@${held}`], quarantine: 'held by rule x' })
  await enqueue(suite().url, { from, rcpts: [`z-old@${old}`], ageMs: 3 * 60 * 60_000 })
  await openView(page, suite(), 'queue')
  const only = async (f: Parameters<typeof filterBy>[1], expected: string[]) => {
    await expect(async () => {
      await filterBy(page, { from, ...f })
      await expect
        .poll(async () => (await table(page).locator('tbody tr td:nth-child(3)').allTextContents()).sort(), {
          timeout: 1000,
        })
        .toEqual([...expected].sort())
    }).toPass({ timeout: 20_000 })
  }
  // the state filter
  await only({ state: 'quarantined' }, [`remote → ${held}`])
  await only({ state: 'deferred' }, [`remote → ${remote}`, `dsn → ${dsn}`, `report → ${report}`, `remote → ${old}`])
  // the class filter
  await only({ cls: 'dsn' }, [`dsn → ${dsn}`])
  await only({ cls: 'report' }, [`report → ${report}`])
  await only({ cls: 'local' }, [])
  // recipient domain, recipient and age
  await only({ domain: remote }, [`remote → ${remote}`])
  await only({ rcpt: `z-old@${old}` }, [`remote → ${old}`])
  await only({ older: '120' }, [`remote → ${old}`])
  await only({ older: '600' }, [])
  await expect(page.getByText('The queue has no matching items.')).toBeVisible()
})

test('AD-Q-003: Next page and Previous page page through 50 items at a time', async ({ page }) => {
  const from = `${unique('q3')}@paging.example`
  for (let i = 0; i < 52; i += 13)
    await Promise.all(
      Array.from({ length: 13 }, (_, k) =>
        enqueue(suite().url, { from, rcpts: [`r${i + k}@${unique('p')}.defer.test`] }),
      ),
    )
  await openView(page, suite(), 'queue')
  await filterBy(page, { from })
  const rows = table(page).locator('tbody tr')
  const ids = async () =>
    (await rows.evaluateAll((trs) => trs.map((tr) => tr.getAttribute('data-queue-id')))) as string[]
  await expect(rows).toHaveCount(50)
  await expect(page.getByRole('button', { name: 'Previous page' })).toHaveCount(0)
  const first = await ids()
  await page.getByRole('button', { name: 'Next page' }).click()
  await expect(rows).toHaveCount(2)
  await expect(page.getByRole('button', { name: 'Next page' })).toHaveCount(0)
  const second = await ids()
  expect(new Set([...first, ...second]).size).toBe(52)
  await page.getByRole('button', { name: 'Previous page' }).click()
  await expect(rows).toHaveCount(50)
  expect(await ids()).toEqual(first)
  await expect(page.getByRole('button', { name: 'Previous page' })).toHaveCount(0)
})

test('AD-Q-004: Refresh reads the queue again; Retry matching now retries the deferred items', async ({ page }) => {
  const from = `${unique('q4')}@refresh.example`
  await openView(page, suite(), 'queue')
  await filterBy(page, { from })
  await expect(page.getByText('The queue has no matching items.')).toBeVisible()
  const domain = `${unique('r')}.defer.test`
  await enqueue(suite().url, { from, rcpts: [`a@${domain}`] })
  await enqueue(suite().url, { from, rcpts: [`b@${domain}`] })
  await page.getByRole('button', { name: 'Refresh' }).click()
  await expect(table(page).locator('tbody tr')).toHaveCount(2)
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect(table(page).locator('tbody tr td:nth-child(4)')).toHaveText(['deferred', 'deferred'], {
      timeout: 1000,
    })
  }).toPass({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Retry matching now' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Retrying 2 items now' })).toBeVisible()
})

test('AD-Q-005: Delete asks first, removes the item and sends no bounce', async ({ page }) => {
  const sender = await newAccount(suite().url, 'q5')
  const other = await newAccount(suite().url, 'q5b')
  await submit(suite(), sender, [`gone@${unique('d')}.defer.test`])
  await openView(page, suite(), 'queue')
  await expectRows(page, sender.name, 'deferred', 1)
  const row = table(page).locator('tbody tr')
  await row.getByRole('button', { name: 'Delete' }).click()
  await expect(row).toContainText('Delete this message without a bounce?')
  await row.getByRole('button', { name: 'Cancel' }).click()
  await expect(row).toHaveCount(1)
  await row.getByRole('button', { name: 'Delete' }).click()
  await row.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Deleted the queue item' })).toBeVisible()
  await expect(page.getByText('The queue has no matching items.')).toBeVisible()
  // a bounce would be queued to the sender's own mailbox before this mail arrives behind it
  await submit(suite(), other, [sender.name], { subject: 'barrier' })
  await expect.poll(() => messagesOf(suite(), sender.name)).toHaveLength(1)
  expect((await messagesOf(suite(), sender.name))[0]).toContain('Subject: barrier')
})

test('AD-Q-006: the item page lists the message and its recipients', async ({ page }) => {
  const sender = await newAccount(suite().url, 'q6')
  const domain = `${unique('i')}.defer.test`
  await submit(suite(), sender, [`one@${domain}`, `two@${domain}`])
  await openView(page, suite(), 'queue')
  await expectRows(page, sender.name, 'deferred', 1)
  await table(page).getByRole('link', { name: sender.name }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Queue item' })).toBeVisible()
  const message = page.getByRole('region', { name: 'Message' })
  const fields = message.locator('dl.fields')
  await expect(fields.locator('dt')).toHaveText([
    'Queue id',
    'Trace id',
    'From',
    'Destination',
    'State',
    'Size',
    'Queued',
    'Attempts',
    'Next attempt',
    'Received from',
  ])
  const value = (label: string) => fields.locator(`dt:text-is("${label}") + dd`)
  await expect(value('Queue id')).toHaveText(/^\S+$/)
  await expect(value('Trace id')).toHaveText(/^[0-9a-f]{32}$/)
  await expect(value('From')).toHaveText(sender.name)
  await expect(value('Destination')).toHaveText(`remote → ${domain} (smtp)`)
  await expect(value('State')).toHaveText('deferred')
  await expect(value('Size')).toHaveText(/\d+ B|\d+(\.\d)? KB/)
  await expect(value('Queued')).toHaveText(/\(.*ago|just now|\d+ s/)
  await expect(value('Attempts')).toHaveText('1')
  await expect(value('Received from')).toHaveText('127.0.0.1')
  const rcpts = page.getByRole('table', { name: 'Recipients' })
  await expect(rcpts.getByRole('columnheader')).toHaveText(['Recipient', 'Status', 'Attempts', 'Last reply'])
  await expect(rcpts.locator('tbody tr')).toHaveCount(2)
  for (const r of ['one', 'two']) {
    const row = rcpts.locator('tbody tr').filter({ hasText: `${r}@${domain}` })
    await expect(row.locator('td').nth(0)).toHaveText('deferred')
    await expect(row.locator('td').nth(1)).toHaveText('1')
    await expect(row.locator('td').nth(2)).toContainText('451 4.4.3')
  }
})

test('AD-Q-007: the item page retries its domain, explains the decisions and deletes', async ({ page }) => {
  const sender = await newAccount(suite().url, 'q7')
  const domain = `${unique('e')}.defer.test`
  await submit(suite(), sender, [`one@${domain}`])
  await openView(page, suite(), 'queue')
  await expectRows(page, sender.name, 'deferred', 1)
  await table(page).getByRole('link', { name: sender.name }).click()
  await page.getByRole('button', { name: `Retry ${domain} now` }).click()
  await expect(page.getByRole('status').filter({ hasText: `Retrying 1 item for ${domain} now` })).toBeVisible()

  await page.getByRole('link', { name: 'Explain' }).click()
  await expect(page).toHaveURL(/#\/queue\/[^/]+\/explain$/)
  const decisions = page.getByRole('table', { name: 'Decisions' })
  await expect(decisions.getByRole('columnheader')).toHaveText(['Hook', 'Plugin', 'Decision', 'Reason', 'Reply'])
  const changes = page.getByRole('table', { name: 'Changes' })
  await expect(changes.getByRole('columnheader')).toHaveText(['Hook', 'Plugin', 'Change', 'Before', 'After'])
  await expect(changes).toContainText('add /message/headers/0')
  await expect(changes).toContainText('Authentication-Results')
  await page.getByRole('link', { name: 'Hide explanation' }).click()
  await expect(page).toHaveURL(/#\/queue\/[^/]+$/)
  await expect(page.getByRole('region', { name: 'Explanation' })).toHaveCount(0)

  await page.getByRole('button', { name: 'Delete' }).click()
  await page.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Deleted the queue item' })).toBeVisible()
  await expect(page.getByRole('heading', { level: 1, name: 'Queue' })).toBeVisible()
})

test('AD-Q-008: a quarantined item shows its reason; the domain-wide retry leaves it, Release returns it to the queue', async ({
  page,
}) => {
  const from = `${unique('q8')}@quarantine.example`
  const domain = `${unique('h')}.defer.test`
  await enqueue(suite().url, { from, rcpts: [`a@${domain}`], quarantine: 'held by rule spam-burst' })
  await openView(page, suite(), 'queue')
  await expectRows(page, from, 'quarantined', 1)
  await expect(table(page).locator('tbody tr td:nth-child(4)')).toHaveText('quarantined')
  await table(page).getByRole('link', { name: from }).click()
  await expect(page.locator('dl.fields dt:text-is("State") + dd')).toHaveText('quarantined held by rule spam-burst')
  const actions = page.getByRole('main').getByRole('button')
  await expect(actions).toHaveText([`Retry ${domain} now`, 'Release', 'Delete'])
  // the domain-wide retry leaves a quarantined item where it is
  await page.getByRole('button', { name: `Retry ${domain} now` }).click()
  await expect(page.getByRole('status').filter({ hasText: `Retrying 0 items for ${domain} now` })).toBeVisible()
  await expect(page.locator('dl.fields dt:text-is("State") + dd')).toHaveText('quarantined held by rule spam-burst')
  await page.getByRole('button', { name: 'Release' }).click()
  await page.getByRole('button', { name: 'Confirm' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Released the item from quarantine' })).toBeVisible()
  await expect(page.locator('dl.fields dt:text-is("State") + dd')).toHaveText(/^(ready|deferred)$/)
  await expect(page.getByRole('button', { name: 'Release' })).toHaveCount(0)
})

test('AD-Q-006: the destination names the transport and the relay of an item', async ({ page }) => {
  const from = `${unique('q6r')}@relay.example`
  const domain = `${unique('v')}.example`
  const rcpt = {
    address: `a@${domain}`,
    destination: { class: 'remote', domain, transport: 'lmtp', relay: { host: 'smarthost.defer.test', port: 2525 } },
  }
  const { ids } = await enqueue(suite().url, { from, rcpts: [rcpt], quarantine: 'kept for the page' })
  await openView(page, suite(), `queue/${ids[0]}`)
  await expect(page.locator('dl.fields dt:text-is("Destination") + dd')).toHaveText(
    `remote → ${domain} (lmtp via smarthost.defer.test:2525)`,
  )
})
