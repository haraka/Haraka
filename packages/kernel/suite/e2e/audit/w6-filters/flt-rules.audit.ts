import type { Page } from '@playwright/test'
import {
  evidence,
  expect,
  fillValues,
  login,
  openFilters,
  putScript,
  resetFilters,
  rulesForm,
  ruleCard,
  save,
  scriptTable,
  scripts,
  scriptText,
  status,
  test,
  watch,
} from './flt-support.ts'

test.beforeEach(resetFilters)
test.afterEach(resetFilters)

/** Answers the JMAP request that holds `method` with one method response of the same call id; other requests go on. */
async function answerJmap(page: Page, method: string, name: string, body: object): Promise<void> {
  await page.route('**/jmap/api', async (route) => {
    const post = route.request().postData() ?? ''
    if (!post.includes(method)) return route.fallback()
    const callId = (JSON.parse(post) as { methodCalls: [string, object, string][] }).methodCalls[0]?.[2]
    await route.fulfill({ json: { methodResponses: [[name, body, callId]], sessionState: 'x' } })
  })
}

test('WM-FLT-001: Filters opens from the Settings tab with its intro, script table and editor; "Vacation response" is a link', async ({
  page,
}) => {
  const seen = watch(page)
  await login(page)
  await page.goto('/webmail/#/settings')
  await page.getByRole('button', { name: 'Filters' }).click()
  await expect(page).toHaveURL(/#\/settings\/filters$/)
  const card = page.locator('.filters')
  await expect(card.getByRole('heading', { name: 'Filters', level: 2 })).toBeVisible()
  await expect(card).toContainText(
    'Rules run on every message delivered to you. For automatic replies, use the Vacation response.',
  )
  await expect(scriptTable(page)).toBeAttached()
  await expect(rulesForm(page)).toBeVisible()
  await card.getByRole('button', { name: 'Vacation response' }).click()
  await expect(page).toHaveURL(/#\/settings\/vacation$/)
  expect(seen.errors).toEqual([])
  expect(seen.failed).toEqual([])
})

test('WM-FLT-002: a server without JMAP Sieve says so', async ({ page, browserName }) => {
  await page.route('**/.well-known/jmap', async (route) => {
    const res = await route.fetch()
    const session = (await res.json()) as { capabilities: Record<string, unknown> }
    delete session.capabilities['urn:ietf:params:jmap:sieve']
    await route.fulfill({ response: res, json: session })
  })
  await openFilters(page, browserName)
  await expect(page.locator('.card')).toContainText(
    'Filters need JMAP Sieve (RFC 9661), which this server does not offer.',
  )
  await expect(rulesForm(page)).toHaveCount(0)
})

test('WM-FLT-003: Loading… shows while the scripts load; a failed load shows the error', async ({
  page,
  browserName,
}) => {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await login(page, browserName)
  await page.route('**/jmap/api', async (route) => {
    const post = route.request().postData() ?? ''
    if (!post.includes('SieveScript/get')) return route.fallback()
    await gate
    const callId = (JSON.parse(post) as { methodCalls: [string, object, string][] }).methodCalls[0]?.[2]
    await route.fulfill({
      json: {
        methodResponses: [['error', { type: 'serverFail', description: 'The script store is down' }, callId]],
        sessionState: 'x',
      },
    })
  })
  await page.goto('/webmail/#/settings/filters')
  await expect(page.getByText('Loading…')).toBeVisible()
  release()
  await expect(page.getByText('The script store is down')).toBeVisible()
  await expect(rulesForm(page)).toHaveCount(0)
})

test('WM-FLT-004: a first visit shows no scripts and the empty rule editor', async ({ page, browserName }) => {
  await openFilters(page, browserName)
  await expect(rulesForm(page).getByRole('heading', { name: 'Rules' })).toBeVisible()
  await expect(rulesForm(page).getByText('No rules yet.')).toBeVisible()
  await expect(
    rulesForm(page).getByText('Add a rule to sort, flag, or file incoming mail automatically.'),
  ).toBeVisible()
  await expect(scriptTable(page).getByRole('row')).toHaveCount(0)
  expect(await scripts()).toEqual([])
})

test('WM-FLT-005: Add rule starts "Rule 1" with the defaults', async ({ page, browserName }) => {
  await openFilters(page, browserName)
  await rulesForm(page).getByRole('button', { name: 'Add rule' }).click()
  const rule = ruleCard(page, 1)
  await expect(rule.getByLabel('Rule name', { exact: true })).toHaveValue('Rule 1')
  await expect(rule.getByRole('checkbox', { name: 'On' })).toBeChecked()
  await expect(rule.getByLabel('Match', { exact: true })).toHaveValue('all')
  await expect(rule.getByLabel('Match', { exact: true }).locator('option:checked')).toHaveText('all of these are true')
  await expect(rule.getByLabel('Condition', { exact: true })).toHaveCount(1)
  await expect(rule.getByLabel('Condition', { exact: true })).toHaveValue('from')
  await expect(rule.getByLabel('Comparison', { exact: true })).toHaveValue('contains')
  await expect(rule.getByLabel('Value', { exact: true })).toHaveValue('')
  await expect(rule.getByLabel('Action', { exact: true })).toHaveCount(1)
  await expect(rule.getByLabel('Action', { exact: true })).toHaveValue('move')
  await expect(rule.getByLabel('Folder', { exact: true }).locator('option:checked')).toHaveText('Inbox')
  await expect(rule.getByRole('checkbox', { name: 'Stop here when this rule matches' })).toBeChecked()
  await rulesForm(page).getByRole('button', { name: 'Add rule' }).click()
  await expect(ruleCard(page, 2).getByLabel('Rule name', { exact: true })).toHaveValue('Rule 2')
})

test('WM-FLT-006: the rule name is stored in the script and comes back after a reload', async ({
  page,
  browserName,
}) => {
  await openFilters(page, browserName)
  await rulesForm(page).getByRole('button', { name: 'Add rule' }).click()
  await fillValues(page)
  const name = 'Café "Bills" \\ 100% → Ünïcode'
  await ruleCard(page, 1).getByLabel('Rule name', { exact: true }).fill(name)
  await save(page)
  const [script] = await scripts()
  expect(await scriptText(script as never)).toContain(JSON.stringify(name).slice(1, -1))
  await page.reload()
  await expect(ruleCard(page, 1).getByLabel('Rule name', { exact: true })).toHaveValue(name)
})

test('WM-FLT-016: Add condition adds a Subject / contains / empty row; WM-FLT-017: × removes it, and a rule with none matches everything', async ({
  page,
  browserName,
}) => {
  await openFilters(page, browserName)
  await rulesForm(page).getByRole('button', { name: 'Add rule' }).click()
  const rule = ruleCard(page, 1)
  await rule.getByRole('button', { name: 'Add condition' }).click()
  await expect(rule.getByLabel('Condition', { exact: true })).toHaveCount(2)
  await expect(rule.getByLabel('Condition', { exact: true }).nth(1)).toHaveValue('subject')
  await expect(rule.getByLabel('Comparison', { exact: true }).nth(1)).toHaveValue('contains')
  await expect(rule.getByLabel('Value', { exact: true }).nth(1)).toHaveValue('')
  await rule.getByRole('button', { name: 'Remove condition' }).first().click()
  await expect(rule.getByLabel('Condition', { exact: true })).toHaveCount(1)
  await expect(rule.getByLabel('Condition', { exact: true })).toHaveValue('subject')
  await rule.getByRole('button', { name: 'Remove condition' }).click()
  await expect(rule.getByLabel('Condition', { exact: true })).toHaveCount(0)
  await rule.getByLabel('Folder', { exact: true }).selectOption('Archive')
  await save(page)
  const [script] = await scripts()
  expect(await scriptText(script as never)).toMatch(/if true \{\n {2}fileinto :create "Archive";/)
})

test('WM-FLT-026: Add action adds Flag; × removes an action', async ({ page, browserName }) => {
  await openFilters(page, browserName)
  await rulesForm(page).getByRole('button', { name: 'Add rule' }).click()
  const rule = ruleCard(page, 1)
  await rule.getByRole('button', { name: 'Add action' }).click()
  await expect(rule.getByLabel('Action', { exact: true })).toHaveCount(2)
  await expect(rule.getByLabel('Action', { exact: true }).nth(1)).toHaveValue('flag')
  await rule.getByRole('button', { name: 'Remove action' }).first().click()
  await expect(rule.getByLabel('Action', { exact: true })).toHaveCount(1)
  await expect(rule.getByLabel('Action', { exact: true })).toHaveValue('flag')
  await rule.getByRole('button', { name: 'Remove action' }).click()
  await expect(rule.getByLabel('Action', { exact: true })).toHaveCount(0)
})

test('WM-FLT-028: Move up / WM-FLT-029: Move down reorder the rules; the end buttons are disabled; the order survives a save', async ({
  page,
  browserName,
}) => {
  await openFilters(page, browserName)
  const add = rulesForm(page).getByRole('button', { name: 'Add rule' })
  await add.click()
  await add.click()
  await add.click()
  const names = async () =>
    rulesForm(page)
      .getByLabel('Rule name', { exact: true })
      .evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value))
  await expect(ruleCard(page, 1).getByRole('button', { name: 'Move up' })).toBeDisabled()
  await expect(ruleCard(page, 3).getByRole('button', { name: 'Move down' })).toBeDisabled()
  await ruleCard(page, 2).getByRole('button', { name: 'Move up' }).click()
  expect(await names()).toEqual(['Rule 2', 'Rule 1', 'Rule 3'])
  await ruleCard(page, 1).getByRole('button', { name: 'Move down' }).click()
  expect(await names()).toEqual(['Rule 1', 'Rule 2', 'Rule 3'])
  await ruleCard(page, 1).getByRole('button', { name: 'Move down' }).click()
  await ruleCard(page, 2).getByRole('button', { name: 'Move down' }).click()
  expect(await names()).toEqual(['Rule 2', 'Rule 3', 'Rule 1'])
  await fillValues(page)
  await save(page)
  await page.reload()
  await expect(ruleCard(page, 3).getByLabel('Rule name', { exact: true })).toHaveValue('Rule 1')
  expect(await names()).toEqual(['Rule 2', 'Rule 3', 'Rule 1'])
})

test('WM-FLT-030: Remove rule removes one; saving writes the rest; the last one leaves "No rules yet."', async ({
  page,
  browserName,
}) => {
  await openFilters(page, browserName)
  const add = rulesForm(page).getByRole('button', { name: 'Add rule' })
  await add.click()
  await add.click()
  await ruleCard(page, 1).getByRole('button', { name: 'Remove rule' }).click()
  await expect(rulesForm(page).getByRole('group')).toHaveCount(1)
  await expect(ruleCard(page, 1).getByLabel('Rule name', { exact: true })).toHaveValue('Rule 2')
  await fillValues(page)
  await save(page)
  expect(await scriptText((await scripts())[0] as never)).toContain('"name":"Rule 2"')
  await page.reload()
  await ruleCard(page, 1).getByRole('button', { name: 'Remove rule' }).click()
  await expect(rulesForm(page).getByText('No rules yet.')).toBeVisible()
  await save(page)
  const text = await scriptText((await scripts())[0] as never)
  expect(text).not.toContain('# rule')
  await page.reload()
  await expect(rulesForm(page).getByText('No rules yet.')).toBeVisible()
})

test('WM-FLT-031: Save and turn on says Saving, then done; the script is webmail-filters and Active; reload shows every rule', async ({
  page,
  browserName,
}) => {
  await openFilters(page, browserName)
  const add = rulesForm(page).getByRole('button', { name: 'Add rule' })
  await add.click()
  await add.click()
  await ruleCard(page, 1).getByLabel('Rule name', { exact: true }).fill('First')
  await ruleCard(page, 2).getByLabel('Rule name', { exact: true }).fill('Second')
  await ruleCard(page, 1).getByLabel('Value', { exact: true }).fill('def')
  await ruleCard(page, 2).getByLabel('Value', { exact: true }).fill('abc')
  await save(page)
  await expect(scriptTable(page)).toContainText('webmail-filters')
  await expect(scriptTable(page).getByRole('strong')).toHaveText('Active')
  const list = await scripts()
  expect(list.map((s) => [s.name, s.isActive])).toEqual([['webmail-filters', true]])
  await page.reload()
  await expect(ruleCard(page, 1).getByLabel('Rule name', { exact: true })).toHaveValue('First')
  await expect(ruleCard(page, 2).getByLabel('Rule name', { exact: true })).toHaveValue('Second')
  await expect(ruleCard(page, 2).getByLabel('Value', { exact: true })).toHaveValue('abc')
})

test('WM-FLT-024: Forward to with an empty or a bad address is stopped by the browser and nothing is saved', async ({
  page,
  browserName,
}) => {
  await openFilters(page, browserName)
  await rulesForm(page).getByRole('button', { name: 'Add rule' }).click()
  await fillValues(page)
  const rule = ruleCard(page, 1)
  await rule.getByLabel('Action', { exact: true }).selectOption('redirect')
  await rulesForm(page).getByRole('button', { name: 'Save and turn on' }).click()
  await expect(rule.getByLabel('Forward address', { exact: true })).toBeFocused()
  await expect(page.getByRole('status').filter({ hasText: 'Saving' })).toHaveCount(0)
  expect(await scripts()).toEqual([])
  await rule.getByLabel('Forward address', { exact: true }).fill('not-an-address')
  expect(
    await rule.getByLabel('Forward address', { exact: true }).evaluate((i: HTMLInputElement) => i.validity.valid),
  ).toBe(false)
  await rulesForm(page).getByRole('button', { name: 'Save and turn on' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Saving: done' })).toHaveCount(0)
  expect(await scripts()).toEqual([])
})

async function refusal(page: Page, browserName: string, type: string, description: string): Promise<string> {
  await openFilters(page, browserName)
  await rulesForm(page).getByRole('button', { name: 'Add rule' }).click()
  await fillValues(page)
  await answerJmap(page, 'SieveScript/set', 'SieveScript/set', {
    accountId: 'x',
    notCreated: { s: { type, description } },
  })
  await rulesForm(page).getByRole('button', { name: 'Save and turn on' }).click()
  await expect(status(page)).not.toHaveText(/^(Saving…)?$/)
  await expect(rulesForm(page)).toBeVisible()
  expect(await scripts()).toEqual([])
  return (await status(page).textContent()) ?? ''
}

test('WM-FLT-032: a name already taken is refused with the server message and the editor stays', async ({
  page,
  browserName,
}) => {
  expect(await refusal(page, browserName, 'alreadyExists', 'A script with that name exists')).toBe(
    'A script with that name exists',
  )
  await page.unroute('**/jmap/api')
  await rulesForm(page).getByRole('button', { name: 'Save and turn on' }).click()
  await expect(status(page)).toHaveText('Saving: done')
})

test('WM-FLT-032: a script over the size limit is refused by the real server with a sentence about size', async ({
  page,
  browserName,
}) => {
  await openFilters(page, browserName)
  await rulesForm(page).getByRole('button', { name: 'Add rule' }).click()
  await ruleCard(page, 1).getByLabel('Value', { exact: true }).fill('x'.repeat(300_000))
  await rulesForm(page).getByRole('button', { name: 'Save and turn on' }).click()
  await expect(status(page)).toHaveText(/too large/i)
  expect(await scripts()).toEqual([])
})

test('WM-FLT-032: with the most scripts the server allows, a save says why', async ({ page, browserName }) => {
  for (let i = 0; i < 64; i++) await putScript(`s${i}`, 'keep;\n', false)
  await openFilters(page, browserName)
  await rulesForm(page).getByRole('button', { name: 'Add rule' }).click()
  await fillValues(page)
  await rulesForm(page).getByRole('button', { name: 'Save and turn on' }).click()
  await expect(status(page)).not.toHaveText(/^(Saving…)?$/)
  await evidence(page, 'w6-filters-01')
  expect(await scripts()).toHaveLength(64)
  await expect(status(page)).toContainText('at most 64 scripts')
})
