import {
  delivered,
  expect,
  makeRules,
  openFilters,
  putScript,
  resetFilters,
  rulesForm,
  scriptTable,
  scripts,
  scriptText,
  smtp,
  status,
  tag,
  test,
  jmap,
} from './flt-support.ts'

test.beforeEach(resetFilters)
test.afterEach(resetFilters)

const SIEVE = ['urn:ietf:params:jmap:sieve']
const FILE = 'require "fileinto";\nif header :contains "subject" "hand-token" { fileinto "Archive"; }\n'
const rowOf = (page: import('@playwright/test').Page, name: string) =>
  scriptTable(page)
    .getByRole('row')
    .filter({ has: page.getByRole('cell', { name, exact: true }) })
const raw = (page: import('@playwright/test').Page) => page.getByRole('form', { name: 'Sieve script' })

test('WM-FLT-034: the table lists each script with Active on one, Edit, Turn off or Turn on, and Delete', async ({
  page,
  browserName,
}) => {
  await putScript('alpha', FILE, true)
  await putScript('beta', FILE, false)
  await openFilters(page, browserName)
  await expect(scriptTable(page).getByRole('row')).toHaveCount(2)
  const alpha = rowOf(page, 'alpha')
  const beta = rowOf(page, 'beta')
  await expect(alpha.getByRole('strong')).toHaveText('Active')
  await expect(beta.getByRole('strong')).toHaveCount(0)
  for (const row of [alpha, beta]) await expect(row.getByRole('button', { name: 'Edit' })).toBeVisible()
  await expect(alpha.getByRole('button', { name: 'Turn off' })).toBeVisible()
  await expect(alpha.getByRole('button', { name: 'Turn on' })).toHaveCount(0)
  await expect(beta.getByRole('button', { name: 'Turn on' })).toBeVisible()
  await expect(beta.getByRole('button', { name: 'Turn off' })).toHaveCount(0)
})

test('WM-FLT-035: Edit opens a builder script in the rule editor and any other script in the raw editor', async ({
  page,
  browserName,
}) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    { name: 'Mine', conditions: [{ kind: 'subject', value: 'x' }], actions: [{ kind: 'move', folder: 'Archive' }] },
  ])
  await putScript('handmade', FILE, false)
  await page.reload()
  await expect(rowOf(page, 'handmade')).toBeVisible()
  await rowOf(page, 'handmade').getByRole('button', { name: 'Edit' }).click()
  await expect(status(page)).toHaveText('Opening: done')
  await expect(raw(page).getByRole('heading')).toHaveText('Sieve script “handmade”')
  await expect(raw(page).getByLabel('Sieve source')).toHaveValue(FILE)
  await expect(rulesForm(page)).toHaveCount(0)
  await rowOf(page, 'webmail-filters').getByRole('button', { name: 'Edit' }).click()
  await expect(rulesForm(page)).toBeVisible()
  await expect(page.getByRole('group', { name: 'Rule 1' }).getByLabel('Rule name', { exact: true })).toHaveValue('Mine')
  await expect(raw(page)).toHaveCount(0)
})

test('WM-FLT-036: Turn off clears Active and mail is no longer filtered; WM-FLT-037: Turn on activates one and turns the other off', async ({
  page,
  browserName,
}) => {
  await putScript('alpha', FILE, true)
  await putScript(
    'beta',
    'require "fileinto";\nif header :contains "subject" "beta-token" { fileinto "Junk"; }\n',
    false,
  )
  await openFilters(page, browserName)
  const before = tag('hand-token before')
  await smtp({ subject: before })
  expect((await delivered(before)).folders).toEqual(['Archive'])

  await rowOf(page, 'alpha').getByRole('button', { name: 'Turn off' }).click()
  await expect(status(page)).toHaveText('Turning off: done')
  await expect(scriptTable(page).getByRole('strong')).toHaveCount(0)
  expect((await scripts()).filter((s) => s.isActive)).toEqual([])
  const off = tag('hand-token off')
  await smtp({ subject: off })
  expect((await delivered(off)).folders).toEqual(['INBOX'])

  await rowOf(page, 'beta').getByRole('button', { name: 'Turn on' }).click()
  await expect(status(page)).toHaveText('Turning on: done')
  await expect(rowOf(page, 'beta').getByRole('strong')).toHaveText('Active')
  await expect(scriptTable(page).getByRole('strong')).toHaveCount(1)
  const on = tag('beta-token')
  await smtp({ subject: on })
  expect((await delivered(on)).folders).toEqual(['Junk'])

  await rowOf(page, 'alpha').getByRole('button', { name: 'Turn on' }).click()
  await expect(status(page)).toHaveText('Turning on: done')
  await expect(rowOf(page, 'alpha').getByRole('strong')).toHaveText('Active')
  await expect(rowOf(page, 'beta').getByRole('strong')).toHaveCount(0)
  expect((await scripts()).filter((s) => s.isActive).map((s) => s.name)).toEqual(['alpha'])
})

test('WM-FLT-038: Delete removes a turned-off script and the editor falls back; WM-FLT-039: Delete is disabled on the active one', async ({
  page,
  browserName,
}) => {
  await putScript('alpha', FILE, true)
  await putScript('beta', FILE, false)
  await openFilters(page, browserName)
  await expect(rowOf(page, 'alpha').getByRole('button', { name: 'Delete' })).toBeDisabled()
  await expect(rowOf(page, 'beta').getByRole('button', { name: 'Delete' })).toBeEnabled()
  await rowOf(page, 'beta').getByRole('button', { name: 'Edit' }).click()
  await expect(raw(page).getByRole('heading')).toHaveText('Sieve script “beta”')
  await rowOf(page, 'beta').getByRole('button', { name: 'Delete' }).click()
  await expect(status(page)).toHaveText('Deleting: done')
  await expect(rowOf(page, 'beta')).toHaveCount(0)
  await expect(raw(page).getByRole('heading')).toHaveText('Sieve script “alpha”')
  expect((await scripts()).map((s) => s.name)).toEqual(['alpha'])
  await rowOf(page, 'alpha').getByRole('button', { name: 'Turn off' }).click()
  await expect(status(page)).toHaveText('Turning off: done')
  await rowOf(page, 'alpha').getByRole('button', { name: 'Delete' }).click()
  await expect(status(page)).toHaveText('Deleting: done')
  await expect(scriptTable(page).getByRole('row')).toHaveCount(0)
  await expect(rulesForm(page).getByText('No rules yet.')).toBeVisible()
})

test('WM-FLT-040: several scripts made outside the page are all listed, open, and activate one at a time (made through JMAP: the ManageSieve port is not started in this server)', async ({
  page,
  browserName,
}) => {
  await putScript('one', FILE, true)
  await putScript('two', FILE.replace('hand-token', 'two-token'), false)
  await putScript('three', FILE.replace('hand-token', 'three-token'), false)
  await openFilters(page, browserName)
  await expect(scriptTable(page).getByRole('row')).toHaveCount(3)
  for (const name of ['one', 'two', 'three']) {
    await rowOf(page, name).getByRole('button', { name: 'Edit' }).click()
    await expect(raw(page).getByRole('heading')).toHaveText(`Sieve script “${name}”`)
  }
  await expect(raw(page).getByLabel('Sieve source')).toHaveValue(/three-token/)
  for (const name of ['two', 'three', 'one']) {
    await rowOf(page, name).getByRole('button', { name: 'Turn on' }).click()
    await expect(rowOf(page, name).getByRole('strong')).toHaveText('Active')
    await expect(scriptTable(page).getByRole('strong')).toHaveCount(1)
    expect((await scripts()).filter((s) => s.isActive).map((s) => s.name)).toEqual([name])
  }
})

test('WM-FLT-041: Edit as Sieve shows the generated script with its marker and the note', async ({
  page,
  browserName,
}) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    { name: 'Mine', conditions: [{ kind: 'subject', value: 'x' }], actions: [{ kind: 'move', folder: 'Archive' }] },
  ])
  await rulesForm(page).getByRole('button', { name: 'Edit as Sieve' }).click()
  await expect(raw(page).getByRole('heading')).toHaveText('Sieve script “webmail-filters”')
  await expect(raw(page)).toContainText(
    'This script was not made by the rule editor, so it is shown as Sieve (RFC 5228).',
  )
  await expect(raw(page).getByLabel('Sieve source')).toHaveValue(/^# Haraka webmail filters v1\n/)
  await expect(rulesForm(page)).toHaveCount(0)
})

test('WM-FLT-042: Check reports the server error with a line number for invalid Sieve and "The script is valid" for valid', async ({
  page,
  browserName,
}) => {
  await putScript('hand', FILE, true)
  await openFilters(page, browserName)
  const source = raw(page).getByLabel('Sieve source')
  await source.fill('require "fileinto";\nif header :contains "subject" "x" { fileinto "Archive"\n')
  await raw(page).getByRole('button', { name: 'Check' }).click()
  await expect(raw(page)).toContainText(/line \d+/)
  await expect(raw(page)).not.toContainText('The script is valid')
  await source.fill(FILE)
  await raw(page).getByRole('button', { name: 'Check' }).click()
  await expect(raw(page)).toContainText('The script is valid')
  expect(await scriptText((await scripts())[0] as never)).toBe(FILE)
})

test('WM-FLT-043: Save and turn on stores and activates the edit; a reload shows the raw editor and mail follows it', async ({
  page,
  browserName,
}) => {
  await putScript('hand', FILE, false)
  await openFilters(page, browserName)
  await rowOf(page, 'hand').getByRole('button', { name: 'Edit' }).click()
  const edited = 'require "fileinto";\nif header :contains "subject" "edited-token" { fileinto "Junk"; }\n'
  await raw(page).getByLabel('Sieve source').fill(edited)
  await raw(page).getByRole('button', { name: 'Save and turn on' }).click()
  await expect(status(page)).toHaveText('Saving: done')
  await expect(rowOf(page, 'hand').getByRole('strong')).toHaveText('Active')
  const [script] = await scripts()
  expect(script?.isActive).toBe(true)
  expect(await scriptText(script as never)).toBe(edited)
  await page.reload()
  await expect(raw(page).getByLabel('Sieve source')).toHaveValue(edited)
  const subject = tag('edited-token')
  await smtp({ subject })
  expect((await delivered(subject)).folders).toEqual(['Junk'])
})

test('WM-FLT-044: a builder script changed by one character outside its rule lines opens in the raw editor, and the edit is kept', async ({
  page,
  browserName,
}) => {
  await openFilters(page, browserName)
  await makeRules(page, [
    { name: 'Mine', conditions: [{ kind: 'subject', value: 'x' }], actions: [{ kind: 'move', folder: 'Archive' }] },
  ])
  const [script] = await scripts()
  const text = await scriptText(script as never)
  const changed = text.replace('# Edit these rules', '# Edit these rulez')
  expect(changed).not.toBe(text)
  const base = process.env.FILTERS_SUITE_URL as string
  const basic = `Basic ${Buffer.from('alice@suite.test:alice-dev-password').toString('base64')}`
  const session = (await (await fetch(`${base}/.well-known/jmap`, { headers: { authorization: basic } })).json()) as {
    primaryAccounts: Record<string, string>
  }
  const up = await fetch(`${base}/jmap/upload/${session.primaryAccounts['urn:ietf:params:jmap:mail']}/`, {
    method: 'POST',
    headers: { authorization: basic, 'content-type': 'application/sieve' },
    body: changed,
  })
  const { blobId } = (await up.json()) as { blobId: string }
  await jmap('SieveScript/set', { update: { [(script as { id: string }).id]: { blobId } } }, SIEVE)
  await page.reload()
  await expect(raw(page)).toBeVisible()
  await expect(rulesForm(page)).toHaveCount(0)
  await expect(raw(page).getByLabel('Sieve source')).toHaveValue(changed)
})

test('WM-FLT-045: the raw editor has no way back to the rule editor; deleting the script brings the builder back', async ({
  page,
  browserName,
}) => {
  await putScript('webmail-filters', FILE, true)
  await openFilters(page, browserName)
  await expect(raw(page)).toBeVisible()
  await expect(raw(page).getByRole('button')).toHaveText(['Save and turn on', 'Check'])
  await expect(raw(page).getByRole('link')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /rule editor|builder|rules/i })).toHaveCount(0)
  await page.getByRole('button', { name: 'Turn off' }).click()
  await expect(status(page)).toHaveText('Turning off: done')
  await page.getByRole('button', { name: 'Delete' }).click()
  await expect(status(page)).toHaveText('Deleting: done')
  await expect(rulesForm(page).getByText('No rules yet.')).toBeVisible()
  await expect(raw(page)).toHaveCount(0)
})
